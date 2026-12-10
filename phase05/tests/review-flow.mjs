import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';
import { normalizeUsage } from '../src/adapters.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function until(getValue) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await getValue();
    if (value) return value;
    await wait(20);
  }
  throw new Error('等待会议状态超时');
}

const upstream = http.createServer((req, res) => {
  req.resume();
  req.once('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event) => res.write('data: ' + JSON.stringify(event) + '\r\n\r\n');
    if (req.url.includes('/ongoing/')) {
      send({ choices: [{ delta: { content: '正在讨论' } }] });
      return;
    }
    if (req.url.includes('/normal/')) send({ choices: [{ delta: { content: '有效正文' } }] });
    send({ usage: { prompt_tokens: 4, completion_tokens: 8 } });
    res.end('data: [DONE]\r\n\r\n');
  });
});
const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-review-'));
const db = path.join(dir, 'meeting.sqlite');
const base = await listen(upstream);
const mock = buildRegistry({}, { includeMock: true })[0];
const models = ['normal', 'empty', 'ongoing'].map((id) => ({ ...mock, id, baseURL: base + '/' + id }));
const options = { env: { ROUNDTABLE_DB: db }, models };
const service = createServer(options);
let reopened;

try {
  const url = await listen(service.server);
  const request = (endpoint, options = {}) => fetch(url + endpoint, options);
  const get = async (endpoint) => (await request(endpoint)).json();
  const post = (endpoint, body) => request(endpoint, {
    method: 'POST',
    headers: { origin: url, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function create(model) {
    const response = await post('/api/meetings', { topic: '本机复测', participantIds: [model], maxRounds: 1 });
    assert.equal(response.status, 201);
    return '/api/meetings/' + (await response.json()).meetingId;
  }

  const modelList = await request('/api/models');
  assert.equal(modelList.status, 200);
  assert.equal(modelList.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(modelList.headers.get('x-frame-options'), 'DENY');
  assert.equal(modelList.headers.get('cache-control'), 'no-store');
  const invalid = await post('/api/meetings', { topic: '本机复测', participantIds: ['normal'], maxRounds: 1.5 });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'invalid_request');
  assert.equal(service.meetings.size, 0);
  console.log('PASS 本机同源访问、安全响应头与建会输入契约');

  assert.equal(normalizeUsage({ prompt_tokens: -1, completion_tokens: 1 }), null);
  const usage = normalizeUsage({ prompt_tokens: 4, completion_tokens: 8, cost: -1 });
  assert.equal(usage.cost, null);
  console.log('PASS 异常 Token 和费用不会作为有效计费数据');

  for (const model of ['normal', 'empty']) {
    const id = await create(model);
    assert.equal((await post(id + '/start')).status, 200);
    const snapshot = await until(async () => {
      const value = await get(id + '/snapshot');
      return ['COMPLETED', 'ERROR'].includes(value.status) && value;
    });
    const ledger = await get(id + '/ledger');
    assert.equal(snapshot.status, model === 'normal' ? 'COMPLETED' : 'ERROR');
    assert.equal(ledger.turns[0].status, model === 'normal' ? 'done' : 'error');
    assert.equal(ledger.turns[0].usage.outputTokens, 8);
    assert.equal(ledger.calls[model], 1);
  }
  console.log('PASS CRLF 流正文及空正文的状态与用量独立记账');

  const active = await create('ongoing');
  assert.equal((await post(active + '/start')).status, 200);
  await until(async () => (await get(active + '/snapshot')).agents[0].text);
  const stream = await request(active + '/events');
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('cache-control'), 'no-store, no-transform');
  await service.close();
  await stream.body.cancel();
  reopened = createServer(options);
  const resumed = await listen(reopened.server);
  const snapshot = await (await fetch(resumed + active + '/snapshot')).json();
  const ledger = await (await fetch(resumed + active + '/ledger')).json();
  assert.equal(snapshot.status, 'ERROR');
  assert.equal(snapshot.stop.reason, 'process_restart');
  assert.equal(ledger.turns[0].status, 'aborted');
  assert.equal(snapshot.projection.complete, true);
  console.log('PASS 在飞中止后关闭 SQLite，重开可读取完整记录');
} finally {
  await service.close();
  await reopened?.close();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  for (const file of [db, db + '-wal', db + '-shm']) await rm(file, { force: true });
  await rmdir(dir);
}
