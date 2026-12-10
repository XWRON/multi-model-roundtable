import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';

const lowPrice = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const prices = { a: lowPrice, b: lowPrice, c: lowPrice, d: lowPrice, e: lowPrice };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, definitions) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-summary-rule-'));
  const file = path.join(temp, 'meetings.db');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  const baseURL = await listen(upstream);
  const instances = [];
  t.after(async () => {
    for (const service of instances.reverse()) await service.close();
    const closed = new Promise((resolve) => upstream.close(resolve));
    upstream.closeAllConnections();
    await closed;
    for (const entry of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, entry));
    fs.rmdirSync(temp);
  });
  return {
    async boot() {
      const models = definitions.map(({ id, vendor, model }) => ({
        id, name: '模型 ' + id.toUpperCase(), vendor, model, kind: 'mock', providerType: 'mock',
        baseURL, billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32,
      }));
      const service = createServer({ env: { ROUNDTABLE_DB: file }, models, priceTable: prices });
      instances.push(service);
      return { ...service, base: await listen(service.server) };
    },
  };
}

async function create(base, body) {
  const response = await fetch(base + '/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function runMeeting(base, meetingId) {
  await fetch(base + '/api/meetings/' + meetingId + '/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const end = Date.now() + 10_000;
  do {
    const snapshot = await fetch(base + '/api/meetings/' + meetingId + '/snapshot').then((res) => res.json());
    if (snapshot.status === 'COMPLETED' || snapshot.status === 'ERROR') return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < end);
  throw new Error('meeting did not reach a terminal status');
}

const models = [
  { id: 'a', vendor: 'VendorOne', model: 'm-one' },
  { id: 'b', vendor: 'VendorTwo', model: 'm-two' },
  { id: 'c', vendor: 'VendorThree', model: 'm-three' },
  { id: 'd', vendor: 'VendorOne', model: 'm-one' },
  { id: 'e', vendor: 'VendorFour', model: 'm-four' },
];

test('three participants require an isolated summarizer', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '三个参会者', participantIds: ['a', 'b', 'c'], maxRounds: 1, summaryModelId: 'a',
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'summary_model_in_participants');
  assert.deepEqual(result.body.affected, ['a']);
});

test('three participants reject a same-identity instance as summarizer', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '同身份实例', participantIds: ['a', 'b', 'c'], maxRounds: 1, summaryModelId: 'd',
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'summary_model_same_as_participant');
});

test('two participants can reuse one of themselves as summarizer and finish', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '两个参会者复用', participantIds: ['a', 'b'], maxRounds: 1, summaryModelId: 'a',
  });
  assert.equal(result.status, 201);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.status, 'COMPLETED');
  assert.equal(snapshot.summary.status, 'completed');
  assert.equal(snapshot.summary.modelId, 'a');
  assert.deepEqual(snapshot.agents.map((agent) => agent.id), ['a', 'b']);
  const ledger = await fetch(service.base + '/api/meetings/' + result.body.meetingId + '/ledger').then((res) => res.json());
  assert.equal(ledger.turns.length, 3);
  assert.deepEqual(ledger.calls, { a: 2, b: 1 });
});

test('two participants may also pick a same-identity instance that is not in the meeting', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '两个参会者选同身份副本', participantIds: ['a', 'b'], maxRounds: 1, summaryModelId: 'd',
  });
  assert.equal(result.status, 201);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.summary.status, 'completed');
  assert.equal(snapshot.summary.modelId, 'd');
  const ledger = await fetch(service.base + '/api/meetings/' + result.body.meetingId + '/ledger').then((res) => res.json());
  assert.equal(ledger.turns.length, 3);
  assert.deepEqual(ledger.calls, { a: 1, b: 1, d: 1 });
});

test('single participant can also reuse itself as summarizer', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '只有一个参会者', participantIds: ['a'], maxRounds: 1, summaryModelId: 'a',
  });
  assert.equal(result.status, 201);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.summary.status, 'completed');
  const ledger = await fetch(service.base + '/api/meetings/' + result.body.meetingId + '/ledger').then((res) => res.json());
  assert.equal(ledger.turns.length, 2);
  assert.deepEqual(ledger.calls, { a: 2 });
});

test('three participants still allow a fourth independent summarizer; null keeps opt-out', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const enabled = await create(service.base, {
    topic: '三个参会者加独立总结', participantIds: ['a', 'b', 'c'], maxRounds: 1, summaryModelId: 'e',
  });
  assert.equal(enabled.status, 201);
  const snapshot = await fetch(service.base + '/api/meetings/' + enabled.body.meetingId + '/snapshot').then((res) => res.json());
  assert.equal(snapshot.summary.modelId, 'e');
  assert.equal(snapshot.summary.status, 'pending');
  assert.deepEqual(snapshot.agents.map((agent) => agent.id), ['a', 'b', 'c']);

  const disabled = await create(service.base, {
    topic: '不启用总结', participantIds: ['a', 'b', 'c'], maxRounds: 1, summaryModelId: null,
  });
  assert.equal(disabled.status, 201);
  const plain = await fetch(service.base + '/api/meetings/' + disabled.body.meetingId + '/snapshot').then((res) => res.json());
  assert.equal(plain.summary, null);
});
