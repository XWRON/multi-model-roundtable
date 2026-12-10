import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { acquireLocalLock } from '../src/local-lock.mjs';
import { createServer, createSharedMockServer } from '../src/server.mjs';
import { installShutdown } from '../src/shutdown.mjs';
import { MemoryStore, SqliteStore } from '../src/store.mjs';

const price = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const priceTable = { a: price, b: price, c: price };
const fixtureDirs = [];
const model = (id, baseURL) => ({
  id, name: id, model: id, kind: 'mock', providerType: 'mock', baseURL,
  billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32,
});

if (process.argv[2] === '--shutdown-child') {
  const [db, lock, url] = process.argv.slice(3);
  const release = acquireLocalLock(lock);
  const service = build(db, [model('a', url)]);
  const base = await listen(service.server);
  installShutdown((options) => service.close(options).then(release), { timeoutMs: 850 });
  process.on('message', ({ id }) => {
    // Simulate an in-flight task that ignores cancellation after HTTP was sent.
    service.meetings.get(id).interruptForShutdown = () => {};
    process.send({ closing: true });
    process.emit('SIGINT');
  });
  process.send({ base });
} else {
  process.env.ROUNDTABLE_TEST_SHARED_MOCK = '1';
  after(() => {
    for (const dir of fixtureDirs) {
      for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
        assert(file.isFile());
        fs.unlinkSync(path.join(dir, file.name));
      }
      fs.rmdirSync(dir);
    }
  });
  test('P310-01 checkpoint rolls back snapshot, ledger and second Turn write failures', async (t) => {
    const { file } = fixture();
    const openRound = deferred();
    const upstream = await mock(t, () => openRound.promise);
    const models = ['a', 'b'].map((id) => model(id, upstream.url));
    const service = build(file, models);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a', 'b'], 2);
    const id = route.split('/').at(-1);
    assert.equal((await api(base, route + '/start', 'POST')).status, 200);
    await until(() => upstream.requests.length === 2);
    assert.equal((await api(base, route + '/meeting/pause', 'POST')).status, 200);
    openRound.resolve();
    await until(() => !service.meetings.get(id).roundOpen);
    const { store } = service;
    assert.equal(store.loadTurns(id).length, 2);
    const faults = [
      'BEFORE UPDATE ON snapshots',
      'BEFORE UPDATE ON ledgers',
      'BEFORE INSERT ON turns WHEN NEW.ord = 1',
    ];
    for (const boundary of faults) {
      const before = checkpoint(store, id);
      store.db.exec("CREATE TRIGGER broken " + boundary + " BEGIN SELECT RAISE(ABORT, 'checkpoint fault'); END");
      assert.equal((await api(base, route + '/display/hold', 'POST')).status, 200);
      assert.equal(service.meetings.get(id).snapshot().persistence.degraded, true);
      assert.deepEqual(checkpoint(store, id), before, boundary);
      assert.equal(store.loadProviderTurns(id).filter((turn) => turn.terminal).length, 2);
      store.db.exec('DROP TRIGGER broken');
      assert.equal((await api(base, route + '/display/release', 'POST')).status, 200);
      assert.equal(store.loadSnapshot(id).persistence.degraded, false);
      assert.deepEqual(store.loadTurns(id), before[3]);
    }
    assert.equal(upstream.requests.length, 2);
    t.diagnostic('rollback boundaries: snapshots, ledgers, turns[1]; preserved Turns=2, requests=2');
  });

  test('P310-02 one writable runtime per database; duplicate and invalid Mock never scan', async (t) => {
    const { file } = fixture();
    const upstream = await mock(t, () => new Promise(() => {}));
    const models = [model('a', upstream.url)];
    const service = build(file, models);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    const starts = await Promise.all([api(base, route + '/start', 'POST'), api(base, route + '/start', 'POST')]);
    assert.deepEqual(starts.map(({ status }) => status).sort(), [200, 409]);
    await until(() => upstream.requests.length === 1);
    const originalScan = SqliteStore.prototype.meetingIds;
    let scans = 0;
    SqliteStore.prototype.meetingIds = function () { scans++; return originalScan.call(this); };
    try {
      const alias = process.platform === 'win32' ? path.join(path.dirname(file), 'MEETINGS.DB') : file;
      assert.throws(() => build(alias, models), /已有可写/);
      const sharedOptions = { env: { ROUNDTABLE_DB: file }, models };
      delete process.env.ROUNDTABLE_TEST_SHARED_MOCK;
      try {
        assert.throws(() => createSharedMockServer(sharedOptions), /显式启用的测试/);
        process.env.ROUNDTABLE_TEST_SHARED_MOCK = '0';
        assert.throws(() => createSharedMockServer(sharedOptions), /显式启用的测试/);
      } finally {
        process.env.ROUNDTABLE_TEST_SHARED_MOCK = '1';
      }
      assert.throws(() => createSharedMockServer({ env: { ROUNDTABLE_DB: file },
        models: [model('a', 'https://example.invalid')] }), /回环/);
      assert.throws(() => createSharedMockServer({ models }), /独立的 SQLite/);
      assert.equal(scans, 0);
    } finally {
      SqliteStore.prototype.meetingIds = originalScan;
    }
    assert.equal(service.store.loadMeeting(id).status, 'DISCUSSING');
    const memory = new MemoryStore();
    const single = createServer({ store: memory, models });
    assert.throws(() => createServer({ store: memory, models }), /已有可写/);
    await single.close();
    await service.close();
    const reopened = build(file, models);
    assert.equal(reopened.store.loadMeeting(id).status, 'ERROR');
    await reopened.close();
    assert.equal(upstream.requests.length, 1);
    t.diagnostic('duplicate runtime scans=0; simultaneous starts=200/409; observed requests=1');
  });

  test('P310-03 failed beforeSend releases exactly once with no request, Turn, or fee', async (t) => {
    const { file } = fixture();
    const upstream = await mock(t);
    const models = [model('a', upstream.url)];
    const service = build(file, models);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    service.store.db.exec("CREATE TRIGGER no_pending BEFORE INSERT ON provider_turns BEGIN SELECT RAISE(ABORT, 'pending fault'); END");
    const meeting = service.meetings.get(id);
    const gate = meeting.requestBudgets.forModel(models[0]);
    let releases = 0;
    const release = gate.release.bind(gate);
    gate.release = (...args) => { releases++; return release(...args); };
    await api(base, route + '/start', 'POST');
    const ledger = await finished(base, route);
    const events = meeting.eventsSince(0);
    assert.equal(ledger.status, 'ERROR');
    assert.equal(ledger.stop.reason, 'persistence_degraded');
    assert.equal(upstream.requests.length, 0);
    assert.equal(gate.reconciliation().local.reserveAttempts, 1);
    assert.equal(gate.reconciliation().local.unsettled, 0);
    assert.equal(releases, 1);
    assert.equal(gate.reconciliation().local.entries[0].status, 'released');
    assert(!events.some((ev) => ev.type === 'turn_start' || ['agent_done', 'agent_error', 'agent_aborted'].includes(ev.type)));
    assert.equal(events.filter(({ type }) => type === 'agent_skipped').length, 1);
    assert.deepEqual(ledger.turns, []);
    assert.deepEqual(service.store.loadProviderTurns(id), []);
    assert.equal(ledger.unknown.turns, 0);
    assert.equal(meeting.agents.get('a').turnCount, 0);
    t.diagnostic('reserve=1 release=1 reserved=0 upstream=0 journal=0 Turns=0');
  });

  test('P310-04 failed terminal journal and checkpoint retain pending evidence without a durable success frame', async (t) => {
    const { file } = fixture();
    const allowReply = deferred();
    const upstream = await mock(t, () => allowReply.promise);
    const models = [model('a', upstream.url)];
    const service = build(file, models);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    await api(base, route + '/start', 'POST');
    await until(() => upstream.requests.length === 1);
    service.store.db.exec("CREATE TRIGGER no_terminal BEFORE UPDATE ON provider_turns BEGIN SELECT RAISE(ABORT, 'terminal fault'); END");
    service.store.db.exec("CREATE TRIGGER no_checkpoint BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT, 'checkpoint fault'); END");
    allowReply.resolve();
    await finished(base, route);
    const journal = service.store.loadProviderTurns(id);
    assert.equal(journal.length, 1);
    assert.equal(journal[0].attempted, true);
    assert.equal(journal[0].terminal, false);
    assert(!service.store.eventsSince(id, 0).some(({ type }) => type === 'agent_done' || type === 'meeting_end'));
    assert.deepEqual(service.store.loadLedger(id).turns, []);
    service.store.db.exec('DROP TRIGGER no_terminal; DROP TRIGGER no_checkpoint');
    await service.close();
    const recovered = build(file, models);
    const recoveredBase = await listen(recovered.server);
    const after = (await api(recoveredBase, route + '/ledger')).body;
    assert.equal(after.status, 'ERROR');
    assert.equal(after.unknown.turns, 1);
    assert.equal(after.turns[0].cost, null);
    assert.equal(after.turns[0].turnId, journal[0].turnId);
    assert.equal((await api(recoveredBase, route + '/start', 'POST')).status, 409);
    await recovered.close();
    const repeated = build(file, models);
    assert.deepEqual(repeated.store.loadLedger(id), after);
    await repeated.close();
    assert.equal(upstream.requests.length, 1);
  });

  test('P310-05 unproven old IDLE is readable and rejects actual write controls', async (t) => {
    const { file } = fixture();
    const upstream = await mock(t);
    const models = [model('a', upstream.url)];
    const first = build(file, models);
    const base = await listen(first.server);
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    first.store.db.prepare('DELETE FROM ledgers WHERE meeting_id = ?').run(id);
    await first.close();
    const service = build(file, models);
    t.after(() => service.close());
    const next = await listen(service.server);
    const before = checkpoint(service.store, id);
    assert.equal((await api(next, route + '/snapshot')).body.status, 'IDLE');
    for (const [name, body] of [['display/hold'], ['interject', { text: 'test' }], ['end']]) {
      const result = await api(next, route + '/' + name, 'POST', body);
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'meeting_not_started');
    }
    assert.equal((await api(next, route + '/start', 'POST')).body.code, 'persist_failed');
    assert.equal((await api(next, route + '/pause', 'POST')).body.code, 'ambiguous_endpoint');
    assert.equal((await api(next, route + '/display/release', 'POST')).body.code, 'display_not_held');
    assert.equal((await api(next, route + '/unlisted', 'POST')).status, 404);
    assert.deepEqual(checkpoint(service.store, id), before);
    assert.deepEqual(service.store.eventsSince(id, 0), []);
    assert.deepEqual(service.store.loadProviderTurns(id), []);
    assert.equal(upstream.requests.length, 0);
  });

  test('P310-06 marks finite cold SSE, keeps GET read-only and resumes live SSE', async (t) => {
    const { file } = fixture();
    const answer = deferred();
    const upstream = await mock(t, () => answer.promise);
    const models = [model('a', upstream.url)];
    const first = build(file, models, {}, createSharedMockServer);
    t.after(() => first.close());
    const base = await listen(first.server);
    const route = await create(base, ['a']);
    const spare = build(file, models, {}, createSharedMockServer);
    t.after(() => spare.close());
    const other = await listen(spare.server);
    await api(base, route + '/start', 'POST');
    await until(() => upstream.requests.length === 1);
    const path = route + '/events';
    const header = 'x-roundtable-stream-mode';
    const get = (origin, target = path, options) =>
      fetch(origin + target, { signal: AbortSignal.timeout(4000), ...options });
    const totalChanges = () => [first, spare].map(({ store }) => store.db.prepare('SELECT total_changes() AS n').get().n);
    const beforeReads = totalChanges();
    const cold = await get(other);
    assert.equal(cold.status, 200);
    assert.equal(cold.headers.get(header), 'snapshot-only');
    const frames = await cold.text();
    assert.match(frames, /event: snapshot/);
    const snapshot = JSON.parse(frames.split('\n')[1].slice('data: '.length));
    assert.equal(snapshot.status, 'DISCUSSING');
    assert.deepEqual(await get(other, route + '/snapshot').then((res) => res.json()), snapshot);
    assert.equal((await get(other, route + '/ledger').then((res) => res.json())).status, 'DISCUSSING');
    const coldReplay = await get(other, path + '?lastEventId=0');
    assert.equal(coldReplay.headers.get(header), 'snapshot-only');
    assert.match(await coldReplay.text(), /event: turn_start/);
    const coldCaughtUp = await get(other, path + '?lastEventId=' + snapshot.seq);
    assert.equal(coldCaughtUp.headers.get(header), 'snapshot-only');
    assert.equal(await coldCaughtUp.text(), '');
    const invalid = await get(other, path + '?lastEventId=invalid');
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.has(header), false);
    await invalid.text();

    const live = await get(base);
    assert.equal(live.headers.has(header), false);
    const firstReader = live.body.getReader();
    const liveSnapshot = Buffer.from((await firstReader.read()).value).toString();
    assert.match(liveSnapshot, /event: snapshot/);
    const liveSeq = JSON.parse(liveSnapshot.split('\n')[1].slice('data: '.length)).seq;
    await firstReader.cancel();
    const resumed = await get(base, path, { headers: { 'Last-Event-ID': String(liveSeq) } });
    assert.equal(resumed.headers.has(header), false);
    const reader = resumed.body.getReader();
    assert.deepEqual(totalChanges(), beforeReads);
    answer.resolve();
    let output = '';
    while (!output.includes('event: meeting_end')) {
      const frame = await reader.read();
      assert.equal(frame.done, false);
      output += Buffer.from(frame.value).toString();
    }
    await reader.cancel();
    const resumedIds = [...output.matchAll(/^id: (\d+)$/gm)].map(([, id]) => Number(id));
    assert(resumedIds.length > 0);
    assert(resumedIds.every((id, i) => id === (resumedIds[i - 1] ?? liveSeq) + 1));
    assert.doesNotMatch(output, /event: snapshot/);
    assert.match(output, /ANSWER-1-a/);
    assert.equal(upstream.requests.length, 1);
    t.diagnostic('snapshot-only initial and replay, no header on live or invalid response, GET writes=0');
  });

  test('P310-07 total shutdown deadline forces nonzero exit while SQLite lock stays held', { timeout: 12000 }, async (t) => {
    const { file, lock } = fixture();
    const upstream = await mock(t, () => new Promise(() => {}));
    const child = fork(fileURLToPath(import.meta.url), ['--shutdown-child', file, lock, upstream.url], {
      env: { SystemRoot: process.env.SystemRoot }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); await exited; });
    const [{ base }] = await once(child, 'message');
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    await api(base, route + '/start', 'POST');
    await until(() => upstream.requests.length === 1);
    const slog = await fetch(base + route + '/events', { signal: AbortSignal.timeout(5000) });
    const reader = slog.body.getReader();
    assert.equal((await reader.read()).done, false);
    const { port } = new URL(base);
    const socket = net.connect(Number(port), '127.0.0.1');
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    socket.write('POST /api/meetings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 80\r\n\r\n{');
    const disconnected = new Promise((resolve) => socket.once('close', resolve));
    const started = performance.now();
    const notice = once(child, 'message');
    child.send({ id });
    assert.equal((await notice)[0].closing, true);
    assert.throws(() => acquireLocalLock(lock), /已运行/);
    assert.deepEqual(await exited, [1, null]);
    const elapsed = Math.round(performance.now() - started);
    assert(elapsed < 3000, 'shutdown must be bounded');
    await disconnected;
    const drained = await reader.read().catch(() => ({ done: true }));
    assert.equal(drained.done, true);
    const release = acquireLocalLock(lock);
    const reopened = build(file, [model('a', upstream.url)]);
    try {
      assert.equal(reopened.store.loadLedger(id).unknown.turns, 1);
      const recovered = await listen(reopened.server);
      assert.equal((await api(recovered, route + '/start', 'POST')).status, 409);
      assert.equal(upstream.requests.length, 1);
    } finally {
      await reopened.close();
      release();
    }
    t.diagnostic('forced exit=' + elapsed + 'ms, exit code=1, no early unlock, requests=1, recovered unknown=1');
  });

  test('P310-08 blind, cross, synthesis and directed interaction share budget and journal', async (t) => {
    const { file } = fixture();
    const upstream = await mock(t);
    const models = ['a', 'b', 'c'].map((id) => model(id, upstream.url));
    const service = build(file, models, { ROUNDTABLE_SYNTHESIS_PARTICIPANT: 'b' });
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a', 'b', 'c'], 3);
    const id = route.split('/').at(-1);
    assert.equal((await api(base, route + '/interject', 'POST', { text: 'TARGETED-QUESTION', target: 'c' })).body.queued, true);
    await api(base, route + '/start', 'POST');
    const ledger = await finished(base, route);
    const requests = upstream.requests;
    assert.deepEqual(requests.filter(({ round }) => round === 1).map(({ model }) => model).sort(), ['a', 'b', 'c']);
    for (const request of requests.filter(({ round }) => round === 1)) assert.doesNotMatch(request.prompt, /ANSWER-\d-|TARGETED-QUESTION/);
    for (const request of requests.filter(({ round }) => round === 2)) {
      for (const other of ['a', 'b', 'c']) {
        assert.equal(request.prompt.includes('ANSWER-1-' + other), other !== request.model);
      }
      assert.doesNotMatch(request.prompt, /ANSWER-2-/);
    }
    const synthesis = requests.filter(({ round }) => round === 3);
    assert.equal(synthesis.length, 1);
    assert.equal(synthesis[0].model, 'b');
    assert.match(synthesis[0].prompt, /支持证据、相反证据和未决问题/);
    const directed = requests.filter(({ round }) => round === 4);
    assert.equal(directed.length, 1);
    assert.equal(directed[0].model, 'c');
    assert.match(directed[0].prompt, /TARGETED-QUESTION/);
    assert.equal(ledger.turns.length, 8);
    assert.equal(ledger.byCurrency.USD.knownCost, 0.00016);
    const journal = service.store.loadProviderTurns(id);
    assert.equal(journal.length, requests.length);
    assert(journal.every((turn) => turn.attempted && turn.terminal));
    const ids = ledger.turns.map(({ turnId }) => turnId).sort();
    const events = service.store.eventsSince(id, 0);
    assert.deepEqual(events.filter(({ type }) => type === 'turn_start').map(({ turnId }) => turnId).sort(), ids);
    assert.deepEqual(events.filter(({ type }) => type === 'agent_done').map(({ turnId }) => turnId).sort(), ids);
    assert.deepEqual(journal.map(({ turnId }) => turnId).sort(), ids);
    const budget = service.meetings.get(id).requestBudgets.forModel(models[0]).reconciliation().local;
    assert.equal(budget.reserveAttempts, 8);
    assert.equal(budget.unsettled, 0);
    t.diagnostic('Mock requests by round=3/3/1/1; journal and ledger=8; reserve=8, unsettled=0');
  });

  test('P310-09 successful checkpoint protects a known fee when terminal journal fails', async (t) => {
    const { file } = fixture();
    const upstream = await mock(t);
    const models = [model('a', upstream.url)];
    const service = build(file, models);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a']);
    const id = route.split('/').at(-1);
    service.store.db.exec("CREATE TRIGGER no_terminal BEFORE UPDATE ON provider_turns BEGIN SELECT RAISE(ABORT, 'terminal fault'); END");
    await api(base, route + '/start', 'POST');
    const original = await finished(base, route);
    assert.equal(original.byCurrency.USD.knownCost, 0.00002);
    assert.equal(service.store.loadProviderTurns(id)[0].terminal, false);
    assert.equal(service.store.eventsSince(id, 0).filter(({ type }) => type === 'agent_done').length, 1);
    assert.deepEqual(service.store.loadLedger(id), original);
    await service.close();
    const reopened = build(file, models);
    const recovered = await listen(reopened.server);
    assert.deepEqual((await api(recovered, route + '/ledger')).body, original);
    assert.equal((await api(recovered, route + '/start', 'POST')).status, 409);
    await reopened.close();
    assert.equal(upstream.requests.length, 1);
    t.diagnostic('journal pending; ledger fallback retained one exact charge and one terminal event');
  });

  test('P310-10 forbids a new Turn while checkpoint works but replay recovery fails', async (t) => {
    const { file } = fixture();
    const answer = deferred();
    const upstream = await mock(t, () => answer.promise);
    const service = build(file, [model('a', upstream.url)]);
    t.after(() => service.close());
    const base = await listen(service.server);
    const route = await create(base, ['a'], 2);
    const id = route.split('/').at(-1);
    await api(base, route + '/start', 'POST');
    await until(() => upstream.requests.length === 1);
    const save = service.store.appendEvent.bind(service.store);
    service.store.appendEvent = (meetingId, event) => {
      if (event.type === 'display_held') throw new Error('gap injection');
      return save(meetingId, event);
    };
    service.store.appendEvents = () => { throw new Error('replay repair injection'); };
    await api(base, route + '/display/hold', 'POST');
    await api(base, route + '/display/release', 'POST');
    answer.resolve();
    const ledger = await finished(base, route);
    assert.equal(ledger.status, 'ERROR');
    assert.equal(ledger.stop.reason, 'persistence_degraded');
    assert.equal(upstream.requests.length, 1);
    assert.equal(service.store.loadProviderTurns(id).length, 1);
    assert.equal(service.meetings.get(id).snapshot().persistence.blockedTurns, 1);
    assert(!service.store.eventsSince(id, 0).some(({ type }) => type === 'persist_recovered'));
  });
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-310-'));
  fixtureDirs.push(dir);
  return { file: path.join(dir, 'meetings.db'), lock: path.join(dir, 'backend-lock.sqlite') };
}

function build(file, models, env = {}, factory = createServer) {
  return factory({ env: { ...env, ROUNDTABLE_DB: file }, models, priceTable });
}

async function mock(t, gate = () => {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const round = Number(body.messages[0].content.match(/第 (\d+) 轮/)?.[1]);
    requests.push({ model: body.model, round, prompt: body.messages[1].content });
    await gate();
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const data = { choices: [{ delta: { content: 'ANSWER-' + round + '-' + body.model }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } };
    res.end('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n');
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: await listen(server), requests };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function api(base, route, method = 'GET', body) {
  const response = await fetch(base + route, {
    method, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

async function create(base, participantIds, maxRounds = 1) {
  const { status, body } = await api(base, '/api/meetings', 'POST', { topic: 'Phase 3.10 Mock', participantIds, maxRounds });
  assert.equal(status, 201);
  return '/api/meetings/' + body.meetingId;
}

async function finished(base, route) {
  let ledger;
  await until(async () => {
    ledger = (await api(base, route + '/ledger')).body;
    return ['ERROR', 'COMPLETED'].includes(ledger.status);
  });
  return ledger;
}

function checkpoint(store, id) {
  return [store.loadMeeting(id), store.loadSnapshot(id), store.loadLedger(id), store.loadTurns(id)];
}

async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (!(await predicate())) {
    assert(performance.now() < deadline, 'test condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
