import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';

const lowPrice = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const prices = { a: lowPrice, b: lowPrice, c: lowPrice };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, definitions) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-attach-'));
  const file = path.join(temp, 'meetings.db');
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null }); } catch { requests.push({ url: req.url, body: null }); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
    });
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
    requests,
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
];

const messagesOf = (requests) => requests.filter((item) => Array.isArray(item.body?.messages)).map((item) => JSON.stringify(item.body.messages));

test('no attachments keeps the pre-1.1.2 behavior', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, { topic: '无附件', participantIds: ['a'], maxRounds: 1 });
  assert.equal(result.status, 201);
  assert.equal(result.body.attachments, undefined);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.status, 'COMPLETED');
  assert.equal(snapshot.attachments, undefined);
  assert.equal(rig.requests.some((item) => JSON.stringify(item.body ?? '').includes('会议附件材料')), false);
});

test('text attachment reaches discussion context and stays metadata-only in the snapshot', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '带附件讨论', participantIds: ['a'], maxRounds: 1,
    attachments: [{ name: '预算说明.md', mime: 'text/markdown', size: 120, kind: 'text', text: '# 预算说明\n键盘预算上限 500 元。' }],
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.attachments.length, 1);
  assert.equal(result.body.attachments[0].name, '预算说明.md');
  assert.equal(result.body.attachments[0].kind, 'text');
  assert.ok(result.body.attachments[0].textChars > 0);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.status, 'COMPLETED');
  assert.equal(snapshot.attachments.length, 1);
  assert.equal(Object.hasOwn(snapshot.attachments[0], 'text'), false);
  assert.ok(messagesOf(rig.requests).some((text) => text.includes('预算说明') && text.includes('键盘预算上限 500 元')));
});

test('long text is truncated and marked', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '超长附件', participantIds: ['a'], maxRounds: 1,
    attachments: [{ name: 'long.txt', mime: 'text/plain', size: 60_000, kind: 'text', text: '甲'.repeat(50_000) }],
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.attachments[0].truncated, true);
  assert.equal(result.body.attachments[0].textChars, 40_000);
});

test('image attachment is recorded but never sent as image content', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '图片附件', participantIds: ['a'], maxRounds: 1,
    attachments: [{ name: '截图.png', mime: 'image/png', size: 2048, kind: 'image', dataBase64: 'iVBORw0KGgo=' }],
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.attachments[0].kind, 'image');
  assert.equal(result.body.attachments[0].textChars, 0);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.attachments[0].kind, 'image');
  const sent = messagesOf(rig.requests).join('\n');
  assert.ok(sent.includes('图片附件'));
  assert.ok(sent.includes('不可读取图像内容'));
  assert.equal(sent.includes('iVBORw0KGgo='), false);
});

test('attachment limit and type validation return invalid_attachment', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const many = await create(service.base, {
    topic: '太多附件', participantIds: ['a'], maxRounds: 1,
    attachments: Array.from({ length: 7 }, (_, i) => ({ name: `f${i}.txt`, mime: 'text/plain', size: 10, kind: 'text', text: 'x' })),
  });
  assert.equal(many.status, 400);
  assert.equal(many.body.code, 'invalid_attachment');
  assert.ok(many.body.errors.some((item) => item.code === 'too_many'));

  const big = await create(service.base, {
    topic: '超大文件', participantIds: ['a'], maxRounds: 1,
    attachments: [{ name: 'big.txt', mime: 'text/plain', size: 3 * 1024 * 1024, kind: 'text', text: 'x' }],
  });
  assert.equal(big.status, 400);
  assert.ok(big.body.errors.some((item) => item.code === 'invalid_size'));

  const badType = await create(service.base, {
    topic: '不支持的类型', participantIds: ['a'], maxRounds: 1,
    attachments: [{ name: 'a.pdf', mime: 'application/pdf', size: 10, kind: 'text', text: 'x' }],
  });
  assert.equal(badType.status, 400);
  assert.ok(badType.body.errors.some((item) => item.code === 'unsupported_mime'));
});

test('summary prompt also carries the attachment text', async (t) => {
  const rig = await fixture(t, models);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '带附件总结', participantIds: ['a'], maxRounds: 1, summaryModelId: 'b',
    attachments: [{ name: '访谈记录.txt', mime: 'text/plain', size: 40, kind: 'text', text: '用户希望只看总结，不想翻讨论记录。' }],
  });
  assert.equal(result.status, 201);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.summary.status, 'completed');
  const summaryRequests = rig.requests.filter((item) => JSON.stringify(item.body ?? '').includes('总结者'));
  assert.ok(summaryRequests.length >= 1);
  assert.ok(JSON.stringify(summaryRequests.at(-1).body).includes('访谈记录'));
  assert.ok(JSON.stringify(summaryRequests.at(-1).body).includes('只看总结'));
});
