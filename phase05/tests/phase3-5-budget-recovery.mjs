import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Meeting } from '../src/meeting.mjs';
import { createServer, createSharedMockServer } from '../src/server.mjs';
import { SqliteStore } from '../src/store.mjs';

process.env.ROUNDTABLE_TEST_SHARED_MOCK = '1';

const usd = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2, peakMultiplier: 1 };
const priceTable = { usd, cny: { ...usd, currency: 'CNY', inputHit: 2, inputMiss: 2, output: 4 } };
const limit = { REQUEST_BUDGET_TOTAL: '0.0009' };
let upstreamUrl;
let requests = [];
let reply;
let directory;
const upstream = http.createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  requests.push(JSON.parse(text).model);
  if (reply === 'hang') return;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"roundtable answer"}}]}\n\n');
  res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  if (reply !== 'missing') res.write('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n');
  res.end('data: [DONE]\n\n');
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

before(async () => {
  upstreamUrl = await listen(upstream);
  const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
  fs.mkdirSync(root, { recursive: true });
  directory = fs.mkdtempSync(path.join(root, 'phase3-5-'));
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
});

function scenario(label, run) {
  test(label, { timeout: 15000 }, async (t) => {
    requests = [];
    reply = 'normal';
    await run(t, path.join(directory, label.split(' ')[0] + '.db'));
  });
}

function participant(id = 'usd', name = 'usd') {
  return {
    id, name: id, model: name, kind: 'mock', providerType: 'mock', baseURL: upstreamUrl, maxTokens: 16,
    billing: { currency: priceTable[name]?.currency ?? 'USD', priceStatus: priceTable[name] ? 'verified' : 'unknown' },
  };
}

async function boot(t, file, { models = [participant()], env = {}, store = new SqliteStore(file), shared = false } = {}) {
  const create = shared ? createSharedMockServer : createServer;
  const service = create({ env, models, priceTable, store });
  const base = await listen(service.server);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await service.close();
  };
  t.after(close);
  return { ...service, base, close };
}

async function api(base, route, method = 'GET', body) {
  const response = await fetch(base + route, {
    method, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  return { status: response.status, data: await response.json() };
}

async function create(base, ids = ['usd']) {
  const result = await api(base, '/api/meetings', 'POST', { topic: 'Budget', participantIds: ids, maxRounds: 1 });
  assert.equal(result.status, 201);
  return '/api/meetings/' + result.data.meetingId;
}

async function until(read) {
  for (let i = 0; i < 200; ++i) {
    const value = await read();
    if (value) return value;
    await delay(15);
  }
  assert.fail('Timed out waiting for production state');
}

async function completed(base, route) {
  return until(async () => {
    const { status, data } = await api(base, route + '/ledger');
    assert.equal(status, 200);
    return ['COMPLETED', 'ERROR'].includes(data.status) && data;
  });
}

function idOf(route) { return route.split('/').at(-1); }

async function recover(t, file, route, opts) {
  const service = await boot(t, file, opts);
  const ledger = await api(service.base, route + '/ledger');
  assert.equal(ledger.status, 200);
  return { service, meeting: service.meetings.get(idOf(route)), ledger: ledger.data };
}

async function run(t, file, opts, ids) {
  const service = await boot(t, file, opts);
  const route = await create(service.base, ids);
  assert.equal((await api(service.base, route + '/start', 'POST')).status, 200);
  const ledger = await completed(service.base, route);
  const meeting = service.meetings.get(idOf(route));
  await service.close();
  return { route, ledger, meeting };
}

function pool(meeting, id = 'usd') {
  return meeting.requestBudgets.forModel(meeting.agents.get(id).model);
}

function closed(meeting, ledger, id = 'usd') {
  const { local, ledger: publicFees } = pool(meeting, id).reconciliation();
  assert.equal(local.recovery, 'blocked');
  for (const field of ['spent', 'reserved', 'remaining', 'unsettled', 'unknownSettlements']) {
    assert.equal(local[field], null, field);
  }
  assert.deepEqual(local.entries, []);
  assert.deepEqual(JSON.parse(JSON.stringify(publicFees)), ledger);
}

function local(meeting, id) { return pool(meeting, id).reconciliation().local; }

async function crashChild(t, file, boundary = 'sent') {
  const child = fork(fileURLToPath(new URL('./fixtures/phase3-5-crash-child.mjs', import.meta.url)),
    [file, upstreamUrl, boundary], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { SystemRoot: process.env.SystemRoot } });
  const messages = [];
  child.on('message', (message) => messages.push(message));
  const exited = once(child, 'exit');
  const crash = async () => {
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  };
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) await crash();
  });
  const get = (kind) => until(() => messages.find((message) => message.kind === kind));
  const { port } = await get('ready');
  return { base: 'http://127.0.0.1:' + port, get, crash };
}

scenario('B1 settled request then reopen', async (t, file) => {
  const before = await run(t, file);
  assert.equal(local(before.meeting).spent, 0.00002);
  assert.equal(local(before.meeting).entries[0].status, 'settled');
  const after = await recover(t, file, before.route);
  closed(after.meeting, after.ledger);
  assert.deepEqual(after.ledger, before.ledger);
  assert.equal(requests.length, 1);
});

scenario('B2 two restarts do not charge twice', async (t, file) => {
  const { route, ledger } = await run(t, file);
  for (let bootCount = 0; bootCount < 2; ++bootCount) {
    const after = await recover(t, file, route);
    closed(after.meeting, after.ledger);
    assert.deepEqual(after.ledger.calls, { usd: 1 });
    assert.deepEqual(after.ledger.byCurrency, ledger.byCurrency);
    await after.service.close();
  }
  assert.equal(requests.length, 1);
});

scenario('B3 terminal fee evidence survives missing public ledger', async (t, file) => {
  const { route } = await run(t, file);
  const store = new SqliteStore(file);
  store.db.prepare('DELETE FROM ledgers WHERE meeting_id = ?').run(idOf(route));
  store.close();
  const after = await recover(t, file, route);
  closed(after.meeting, after.ledger);
  assert.equal(after.ledger.byCurrency.USD.knownCost, 0.00002);
  assert.equal(after.ledger.turns[0].usage.outputTokens, 5);
});

scenario('B4 missing usage and previous worst-case debit cannot reopen', async (t, file) => {
  reply = 'missing';
  const { meeting, route } = await run(t, file, { env: limit });
  const entry = local(meeting).entries[0];
  assert.equal(entry.settlementMode, 'usage_missing_worst_case');
  assert.ok(entry.actualCost > 0);
  assert.equal(entry.actualCost, entry.reservedCost);
  const after = await recover(t, file, route, { env: limit });
  closed(after.meeting, after.ledger);
  assert.equal(after.ledger.turns[0].usage, null);
  assert.equal(after.ledger.turns[0].cost, null);
  assert.deepEqual(after.ledger.unknown.reasons, { usage_missing: 1 });
});

scenario('B5 verified usage at unknown price stays unknown', async (t, file) => {
  const opts = { models: [participant('usd', 'unpriced')] };
  const { route, meeting } = await run(t, file, opts);
  assert.equal(local(meeting).unknownSettlements, 1);
  assert.equal(local(meeting).entries[0].actualCost, null);
  const after = await recover(t, file, route, opts);
  closed(after.meeting, after.ledger);
  assert.equal(after.ledger.turns[0].usage.outputTokens, 5);
  assert.equal(after.ledger.turns[0].cost, null);
  assert.deepEqual(after.ledger.unknown.reasons, { price_unknown: 1 });
});

scenario('B6 SIGKILL after reserve but before send', async (t, file) => {
  const child = await crashChild(t, file, 'reserved');
  const route = await create(child.base);
  await api(child.base, route + '/start', 'POST');
  const { local: reserved } = await child.get('reserved');
  assert.equal(reserved.unsettled, 1);
  assert.ok(reserved.reserved > 0);
  assert.equal(requests.length, 0);
  await child.crash();
  const after = await recover(t, file, route);
  const journal = after.service.store.loadProviderTurns(idOf(route));
  assert.equal(journal.length, 0);
  assert.equal(after.ledger.stop.reason, 'process_restart');
  closed(after.meeting, after.ledger);
  await after.meeting.runTurn(after.meeting.agents.get('usd'), 2);
  assert.equal(requests.length, 0);
});

scenario('B7 SIGKILL after observed send, before settlement', async (t, file) => {
  reply = 'hang';
  const child = await crashChild(t, file);
  const route = await create(child.base);
  await api(child.base, route + '/start', 'POST');
  await until(() => requests.length === 1);
  await child.crash();
  const after = await recover(t, file, route);
  const [pending] = after.service.store.loadProviderTurns(idOf(route));
  assert.equal(pending.attempted, true);
  assert.equal(pending.terminal, false);
  assert.equal(after.ledger.turns[0].cost, null);
  assert.equal(after.ledger.unknown.turns, 1);
  assert.deepEqual(after.ledger.unknown.reasons, { usage_missing: 1 });
  closed(after.meeting, after.ledger);
});

scenario('B8 started history cannot send; recovered unused IDLE starts through HTTP', async (t, file) => {
  const initial = await boot(t, file);
  const unused = await create(initial.base);
  const used = await create(initial.base);
  assert.equal((await api(initial.base, used + '/start', 'POST')).status, 200);
  await completed(initial.base, used);
  await initial.close();
  const recovered = await recover(t, file, used);
  assert.equal((await api(recovered.service.base, used + '/start', 'POST')).status, 409);
  await recovered.meeting.runTurn(recovered.meeting.agents.get('usd'), 2);
  assert.equal(requests.length, 1);
  assert.equal((await api(recovered.service.base, unused + '/start', 'POST')).status, 200);
  await completed(recovered.service.base, unused);
  const fresh = recovered.service.meetings.get(idOf(unused));
  assert.equal(local(fresh).reserveAttempts, 1);
  assert.equal(local(fresh).entries[0].status, 'settled');
  assert.equal(requests.length, 2);
});

scenario('B9 recovered and started once, then SIGKILL twice', async (t, file) => {
  const first = await boot(t, file);
  const route = await create(first.base);
  await first.close();
  reply = 'hang';
  const second = await crashChild(t, file);
  assert.equal((await api(second.base, route + '/start', 'POST')).status, 200);
  await until(() => requests.length === 1);
  await second.crash();
  const third = await crashChild(t, file);
  const prior = (await api(third.base, route + '/ledger')).data;
  assert.equal(prior.stop.reason, 'process_restart');
  assert.equal(prior.unknown.turns, 1);
  assert.equal((await api(third.base, route + '/start', 'POST')).status, 409);
  await third.crash();
  const after = await recover(t, file, route);
  closed(after.meeting, after.ledger);
  assert.deepEqual(after.ledger, prior);
  assert.equal(requests.length, 1);
});

scenario('B10 preserve separate currencies', async (t, file) => {
  const opts = { models: [participant(), participant('cny', 'cny')] };
  const started = await run(t, file, opts, ['usd', 'cny']);
  const after = await recover(t, file, started.route, opts);
  closed(after.meeting, after.ledger);
  closed(after.meeting, after.ledger, 'cny');
  assert.deepEqual(after.ledger.byCurrency, started.ledger.byCurrency);
  assert.equal(after.ledger.byCurrency.USD.knownCost, 0.00002);
  assert.equal(after.ledger.byCurrency.CNY.knownCost, 0.00004);
  assert.equal(after.ledger.total, undefined);
});

scenario('B11 concurrent start claims and competing turns after restart', async (t, file) => {
  const opts = { models: [participant(), participant('usd2')], env: limit };
  const prior = await boot(t, file, opts);
  const route = await create(prior.base, ['usd', 'usd2']);
  await prior.close();
  // Both services cache the restored IDLE state before either issues its start.
  const first = await recover(t, file, route, { ...opts, shared: true });
  const second = await recover(t, file, route, { ...opts, shared: true });
  const responses = await Promise.all([first, second].map(({ service }) => api(service.base, route + '/start', 'POST')));
  assert.deepEqual(responses.map((result) => result.status).sort(), [200, 409]);
  const winner = responses[0].status === 200 ? first : second;
  const loser = winner === first ? second : first;
  const ledger = await completed(winner.service.base, route);
  const budget = local(winner.meeting);
  assert.equal(budget.reserveAttempts, 2);
  assert.equal(budget.rejections, 1);
  assert.equal(budget.unsettled, 0);
  assert.equal(budget.spent, 0.00002);
  assert.equal(local(loser.meeting).reserveAttempts, 0);
  await loser.meeting.runRound(2);
  await winner.meeting.runTurn(winner.meeting.agents.get('usd'), 2);
  assert.equal(ledger.turns.length, 1);
  assert.equal(requests.length, 1);
  console.log('B11 metrics', JSON.stringify({ upstream: requests.length, reserve: budget.reserveAttempts,
    settle: budget.entries.length, denied: budget.rejections, spent: budget.spent, unsettled: budget.unsettled }));
});

scenario('B12 ledger and guard agree without inventing reservation entries', async (t, file) => {
  const { route } = await run(t, file);
  const after = await recover(t, file, route, { env: { REQUEST_BUDGET_TOTAL: '100' } });
  const { local: budget, ledger } = pool(after.meeting).reconciliation();
  assert.equal(after.meeting.guard.knownSpend.USD, after.ledger.byCurrency.USD.knownCost);
  assert.deepEqual(ledger.byCurrency, after.ledger.byCurrency);
  assert.equal(budget.remaining, null);
  assert.deepEqual(budget.entries, []);
  await after.meeting.runTurn(after.meeting.agents.get('usd'), 2);
  assert.equal(requests.length, 1);
});

scenario('B13 concurrent and repeated Meeting.recover are idempotent', async (t, file) => {
  const { route, ledger } = await run(t, file);
  const store = new SqliteStore(file);
  t.after(() => store.close());
  const id = idOf(route);
  const read = () => Meeting.recover({
    record: store.loadMeeting(id), snapshot: store.loadSnapshot(id), ledger: store.loadLedger(id),
    events: store.eventsSince(id, 0), models: [participant()],
  }, { env: {}, store, priceTable });
  const copies = await Promise.all([Promise.resolve().then(read), Promise.resolve().then(read)]);
  for (const meeting of [...copies, read()]) {
    closed(meeting, ledger);
    await meeting.runRound(2);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(store.loadLedger(id))), ledger);
  assert.equal(requests.length, 1);
});

scenario('B14 unreadable, contradictory or uncommitted recovery blocks scheduling', async (t, file) => {
  const first = await boot(t, file);
  const route = await create(first.base);
  const inconsistent = await create(first.base);
  const uncommitted = await create(first.base);
  const snapshot = first.store.loadSnapshot(idOf(inconsistent));
  snapshot.budget.spent = 0.01;
  first.store.saveSnapshot(idOf(inconsistent), snapshot);
  await first.close();

  const other = await boot(t, file);
  assert.equal((await api(other.base, inconsistent + '/start', 'POST')).data.code, 'persist_failed');
  other.store.db.exec(`
    CREATE TRIGGER stop_start BEFORE UPDATE OF status ON meetings
    WHEN NEW.status = 'INITIALIZING'
    BEGIN SELECT RAISE(ABORT, 'injected start transaction failure'); END`);
  assert.equal((await api(other.base, uncommitted + '/start', 'POST')).data.code, 'persist_failed');
  assert.equal(other.store.hasRecoveredStartClaim(idOf(uncommitted)), false);
  assert.equal(other.store.loadMeeting(idOf(uncommitted)).status, 'IDLE');
  await other.close();
  const store = new SqliteStore(file);
  store.loadProviderTurns = () => { throw new Error('injected evidence read failure'); };
  const { service, meeting, ledger } = await recover(t, file, route, { store });
  closed(meeting, ledger);
  const stopped = await api(service.base, route + '/start', 'POST');
  assert.equal(stopped.status, 500);
  assert.equal(stopped.data.code, 'persist_failed');
  assert.equal((await api(service.base, route + '/meeting/resume', 'POST')).data.code, 'meeting_not_started');
  await meeting.start();
  // An interjection may be queued on IDLE per the existing contract. It cannot dispatch.
  meeting.interject({ text: 'queued intervention' });
  await meeting._run();
  await meeting.runRound(1);
  await meeting.runTurn(meeting.agents.get('usd'), 1);
  assert.deepEqual(pool(meeting).reserve({ model: 'usd', maxOutputTokens: 16 }), {
    ok: false, code: 'budget_recovery_blocked',
  });
  assert.equal(requests.length, 0);
  assert.deepEqual(meeting.ledger().turns, []);
});

scenario('B15 cannot settle old request twice after recovery', async (t, file) => {
  const before = await run(t, file);
  const { reservationId } = local(before.meeting).entries[0];
  const after = await recover(t, file, before.route);
  await after.meeting.runTurn(after.meeting.agents.get('usd'), 2);
  const budget = pool(after.meeting);
  assert.deepEqual(budget.settle(reservationId), { ok: false, code: 'reservation_not_found' });
  assert.deepEqual(budget.release(reservationId), { ok: false, code: 'reservation_not_found' });
  assert.deepEqual((await api(after.service.base, before.route + '/ledger')).data, before.ledger);
  assert.equal(requests.length, 1);
});
