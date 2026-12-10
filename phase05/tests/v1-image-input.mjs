import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';
import { estimateImageTokens, imageDimensions } from '../src/image-tokens.mjs';
import { estimateInputTokens, expandMessages } from '../src/adapters.mjs';

const lowPrice = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const prices = { v: lowPrice, t: lowPrice, s: lowPrice };

const visionCapabilities = { imageInput: { value: true, status: 'declared' } };
const textCapabilities = { imageInput: { value: null, status: 'unknown' } };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, definitions) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-image-'));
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
      const models = definitions.map(({ id, vendor, model, capabilities }) => ({
        id, name: '模型 ' + id.toUpperCase(), vendor, model, kind: 'mock', providerType: 'mock',
        baseURL, billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32,
        capabilities,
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

// 1×1 透明 PNG（真实字节，能通过 PNG 宽高解析）
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const definitions = [
  { id: 'v', vendor: 'Ali', model: 'qwen-vl', capabilities: visionCapabilities },
  { id: 't', vendor: 'Deep', model: 'deepseek-flash', capabilities: textCapabilities },
  { id: 's', vendor: 'Ali', model: 'qwen-vl', capabilities: visionCapabilities },
];

const imageAttachment = {
  name: '红色方块.png', mime: 'image/png', size: tinyPng.length, kind: 'image',
  dataBase64: tinyPng.toString('base64'),
};

test('image-tokens parses PNG dimensions and estimates by 28x28 patches', () => {
  const size = imageDimensions(tinyPng);
  assert.deepEqual(size, { width: 1, height: 1 });
  assert.equal(estimateImageTokens(tinyPng), 3); // ceil(1/28)*ceil(1/28)+2
  const fake = Buffer.alloc(24);
  fake.writeUInt8(0x89, 0);
  fake.write('PNG', 1, 'ascii');
  fake.writeUInt32BE(784, 16);
  fake.writeUInt32BE(784, 20);
  assert.equal(estimateImageTokens(fake), 28 * 28 + 2);
});

test('estimateInputTokens does not count base64 bytes as tokens', () => {
  const messages = [{
    role: 'user', content: '看图', images: [{ name: 'a.png', mime: 'image/png', dataBase64: tinyPng.toString('base64') }],
  }];
  const tokens = estimateInputTokens(messages);
  // 文本结构与 1×1 图（3 token）合计约 37；若把 base64（约 92 字节）当 token 会明显更大。
  assert.ok(tokens < 50, `expected <50 tokens, got ${tokens}`);
});

test('expandMessages only adds image parts for models declaring imageInput=true', () => {
  const messages = [{ role: 'user', content: '看图', images: [{ name: 'a.png', mime: 'image/png', dataBase64: 'QUJD' }] }];
  const expanded = expandMessages(messages, { kind: 'mock', capabilities: visionCapabilities });
  assert.equal(Array.isArray(expanded[0].content), true);
  assert.equal(expanded[0].content[1].type, 'image_url');
  assert.equal(expanded[0].content[1].image_url.url, 'data:image/png;base64,QUJD');
  const plain = expandMessages(messages, { kind: 'mock', capabilities: textCapabilities });
  assert.equal(typeof plain[0].content, 'string');
  assert.equal('images' in plain[0], false);
});

test('vision model receives image content parts; text-only model receives none', async (t) => {
  const rig = await fixture(t, definitions);
  const service = await rig.boot();
  const vision = await create(service.base, {
    topic: '识图讨论', participantIds: ['v'], maxRounds: 1, attachments: [imageAttachment],
  });
  assert.equal(vision.status, 201);
  const snapshot = await runMeeting(service.base, vision.body.meetingId);
  assert.equal(snapshot.status, 'COMPLETED');
  const visionRequest = rig.requests.find((item) => JSON.stringify(item.body ?? '').includes('识图讨论'));
  const user = visionRequest.body.messages.find((message) => message.role === 'user');
  assert.equal(Array.isArray(user.content), true);
  assert.equal(user.content.some((part) => part.type === 'image_url'), true);
  assert.ok(user.content[0].text.includes('原图已随本条消息附带'));
  assert.ok(!JSON.stringify(user.content).includes('不可读取图像内容'));

  const textOnly = await create(service.base, {
    topic: '纯文本讨论', participantIds: ['t'], maxRounds: 1, attachments: [imageAttachment],
  });
  assert.equal(textOnly.status, 201);
  await runMeeting(service.base, textOnly.body.meetingId);
  const textRequest = rig.requests.find((item) => JSON.stringify(item.body ?? '').includes('纯文本讨论'));
  const textUser = textRequest.body.messages.find((message) => message.role === 'user');
  assert.equal(typeof textUser.content, 'string');
  assert.ok(textUser.content.includes('不可读取图像内容'));
  assert.equal(textUser.content.includes(tinyPng.toString('base64')), false);
});

test('summary model with vision receives the image too', async (t) => {
  const rig = await fixture(t, definitions);
  const service = await rig.boot();
  const result = await create(service.base, {
    topic: '带图总结', participantIds: ['t'], maxRounds: 1, summaryModelId: 's', attachments: [imageAttachment],
  });
  assert.equal(result.status, 201);
  const snapshot = await runMeeting(service.base, result.body.meetingId);
  assert.equal(snapshot.summary.status, 'completed');
  const summaryRequest = rig.requests.filter((item) => JSON.stringify(item.body ?? '').includes('总结者')).at(-1);
  const summaryUser = summaryRequest.body.messages.find((message) => message.role === 'user');
  assert.equal(Array.isArray(summaryUser.content), true);
  assert.equal(summaryUser.content.some((part) => part.type === 'image_url'), true);
  assert.ok(summaryUser.content[0].text.includes('原图已随本条消息附带'));
});
