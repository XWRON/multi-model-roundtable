import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLocalLock } from '../src/local-lock.mjs';
import { createSharedMockServer } from '../src/server.mjs';
import { SqliteStore } from '../src/store.mjs';

if (process.argv[2] === '--hold') {
  const release = acquireLocalLock(process.argv[3]);
  process.on('message', () => { release(); process.disconnect(); });
  process.send('locked');
} else {
  await verify();
}

async function verify() {
  process.env.ROUNDTABLE_TEST_SHARED_MOCK = '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-mvp-'));
  const lockFile = path.join(tmp, 'backend-lock.sqlite');
  const meetingFile = path.join(tmp, 'meetings.db');
  const fixture = fileURLToPath(import.meta.url);
  const env = { SystemRoot: process.env.SystemRoot };
  const child = fork(fixture, ['--hold', lockFile], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const childExit = once(child, 'exit');
  let upstream;
  const services = [];
  try {
    const [outcome] = await Promise.race([once(child, 'message'), childExit]);
    assert.equal(outcome, 'locked');
    assert.throws(() => acquireLocalLock(lockFile), /已运行/);
    child.kill('SIGKILL');
    assert.deepEqual(await childExit, [null, 'SIGKILL']);
    const release = acquireLocalLock(lockFile);
    assert.throws(() => acquireLocalLock(lockFile), /已运行/);
    release();
    acquireLocalLock(lockFile)();
    console.log('PASS lock rejects parallel owners and is released on hard exit');

    let received;
    const arrived = new Promise((resolve) => { received = resolve; });
    let finish;
    const barrier = new Promise((resolve) => { finish = resolve; });
    let requests = 0;
    upstream = http.createServer(async (req, res) => {
      for await (const _ of req) { /* consume mock payload */ }
      requests++;
      received();
      await barrier;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n');
    });
    const baseURL = await listen(upstream);
    const model = { id: 'a', name: 'Mock', model: 'isolated', kind: 'mock', providerType: 'mock', baseURL,
      maxTokens: 16, billing: { currency: 'USD', priceStatus: 'verified' } };
    const options = { env: {}, models: [model],
      priceTable: { isolated: { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 } } };
    const boot = async () => {
      const service = createSharedMockServer({ ...options, store: new SqliteStore(meetingFile) });
      services.push(service);
      return { ...service, base: await listen(service.server) };
    };
    const live = await boot();
    const created = await api(live.base, '/api/meetings', 'POST', { topic: 'MVP', participantIds: ['a'] });
    assert.equal(created.status, 201);
    const id = created.body.meetingId;
    const route = '/api/meetings/' + id;
    const recovered = await boot();
    const startB = await api(recovered.base, route + '/start', 'POST');
    assert.equal(startB.status, 200);
    await Promise.race([arrived, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Mock request timed out')), 3000);
      timer.unref();
    })]);
    const startA = await api(live.base, route + '/start', 'POST');
    assert.equal(startA.status, 409);
    assert.equal(startA.body.code, 'meeting_already_started');
    assert.equal(requests, 1);
    const losing = live.meetings.get(id);
    assert.equal(losing._persist().ok, false);
    assert.throws(() => live.store.saveMeeting({ ...live.store.loadMeeting(id), status: 'IDLE' }),
      /Cannot replace a started meeting/);
    assert.equal(live.store.loadMeeting(id).status, 'DISCUSSING');
    live.meetings.delete(id);

    const tables = ['meetings', 'snapshots', 'ledgers', 'turns', 'events', 'provider_turns', 'recovered_starts'];
    const before = tables.map((name) => live.store.db.prepare('SELECT * FROM ' + name).all());
    let writes = 0;
    for (const name of ['saveMeeting', 'saveSnapshot', 'saveLedger', 'saveTurns', 'saveHealth', 'saveRecovery', 'saveCheckpoint',
      'appendEvent', 'appendEvents', 'saveProviderTurn', 'claimStart']) {
      const method = live.store[name].bind(live.store);
      live.store[name] = (...args) => { writes++; return method(...args); };
    }
    assert.equal((await api(live.base, route + '/snapshot')).body.status, 'DISCUSSING');
    assert.equal((await api(live.base, route + '/ledger')).body.status, 'DISCUSSING');
    assert.equal((await api(live.base, route + '/unknown')).status, 404);
    const sse = await fetch(live.base + route + '/events', { signal: AbortSignal.timeout(3000) });
    assert.equal(sse.status, 200);
    const stream = sse.body.getReader();
    assert.match(Buffer.from((await stream.read()).value).toString('utf8'), /event: snapshot/);
    await stream.cancel();
    assert.equal(writes, 0);
    assert.deepEqual(tables.map((name) => live.store.db.prepare('SELECT * FROM ' + name).all()), before);
    finish();

    let ledger;
    for (let i = 0; i < 60; i++) {
      ledger = (await api(live.base, route + '/ledger')).body;
      if (ledger.status === 'COMPLETED') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(ledger.status, 'COMPLETED');
    assert.equal(ledger.turns.length, 1);
    assert.equal(ledger.byCurrency.USD.knownCost, 0.00002);
    assert.equal(requests, 1);
    console.log('PASS shared SQLite start race, GET cold-cache zero writes and one paid-turn record');

    const next = await api(live.base, '/api/meetings', 'POST', { topic: 'Rollback', participantIds: ['a'] });
    const nextId = next.body.meetingId;
    live.store.db.exec("CREATE TRIGGER fail_snapshot BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT, 'injected snapshot failure'); END");
    const failed = await api(live.base, '/api/meetings/' + nextId + '/start', 'POST');
    assert.equal(failed.status, 500);
    assert.equal(failed.body.code, 'persist_failed');
    assert.equal(live.store.loadMeeting(nextId).status, 'IDLE');
    assert.equal(live.store.hasRecoveredStartClaim(nextId), false);
    assert.equal(requests, 1);
    console.log('PASS snapshot write failure rolls back claim and sends nothing');

    live.store.db.exec('DROP TRIGGER fail_snapshot');
    // Commit the same production claim without invoking the engine, as if the process
    // exited between the transaction and scheduling the first Turn.
    assert.equal(live.meetings.get(nextId).beginStart().ok, true);
    assert.equal(live.store.loadMeeting(nextId).status, 'INITIALIZING');
    const restarted = await boot();
    const nextRoute = '/api/meetings/' + nextId;
    const interrupted = await api(restarted.base, nextRoute + '/snapshot');
    assert.equal(interrupted.body.status, 'ERROR');
    assert.equal(interrupted.body.stop.reason, 'process_restart');
    assert.equal((await api(restarted.base, nextRoute + '/start', 'POST')).status, 409);
    assert.equal((await api(restarted.base, nextRoute + '/ledger')).body.turns.length, 0);
    const restartedAgain = await boot();
    assert.deepEqual((await api(restartedAgain.base, nextRoute + '/snapshot')).body, interrupted.body);
    assert.equal(requests, 1);
    console.log('PASS startup resolves committed claim without dispatching or charging again');
  } finally {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGKILL');
      await childExit;
    }
    upstream?.closeAllConnections();
    await Promise.all(services.map((service) => service.close()));
    if (upstream) await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function api(base, route, method = 'GET', body) {
  const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  return { status: response.status, body: await response.json() };
}
