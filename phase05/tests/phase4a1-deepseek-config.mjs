// Phase 4-A.1 专项：DeepSeek 输出上限 / 思考开关 / 预算预留同参数验证（仅本地 Mock，不出站）
import http from 'node:http';
import assert from 'node:assert/strict';
import { streamModel } from '../src/adapters.mjs';
import { RequestBudget } from '../src/request-budget.mjs';
import { PRICE_TABLE } from '../src/cost.mjs';
import { buildRegistry } from '../src/registry.mjs';

const results = [];
const test = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log('PASS', name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL', name, '->', e.message); }
};

const bodies = [];
let responder = null;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    bodies.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    responder(res);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseURL = `http://127.0.0.1:${server.address().port}`;

const sse = (frames) => (res) => {
  for (const f of frames) res.write(f);
  res.end();
};
const normalStream = sse([
  'data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
  'data: {"id":"x","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":null}]}\n\n',
  'data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: {"id":"x","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":10}}\n\n',
  'data: [DONE]\n\n',
]);

const model = (over = {}) => ({
  id: 'ds', name: 'DeepSeek', vendor: 'DeepSeek', providerType: 'api', channel: 'api',
  kind: 'openai-compatible', baseURL, model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY',
  billing: { currency: 'USD', priceStatus: 'verified' }, thinking: undefined, ...over,
});

const env = { DEEPSEEK_API_KEY: 'mock-key' };
const messages = [{ role: 'user', content: 'hi' }];

await test('A1 出站 max_tokens 与预算预留使用同一 maxOutputTokens(2048)', async () => {
  bodies.length = 0; responder = normalStream;
  const budget = new RequestBudget({ totalBudget: 0.05, perCallBudget: 0.01, currency: 'USD', priceTable: PRICE_TABLE, allowUnknownPrice: false });
  const rec = await streamModel({ model: model({ maxTokens: 2048 }), messages, env, budget, onDelta: () => {}, beforeSend: () => {}, onSend: () => {} });
  if (rec.finishKind !== 'normal') console.log('DEBUG rec', JSON.stringify({ finishReason: rec.finishReason, done: rec.done, protocolFailed: rec.protocolFailed, error: rec.error, text: rec.text, usage: rec.usage }));
  assert.equal(rec.finishKind, 'normal');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].max_tokens, 2048);
  const entry = budget.entries.find((e) => e.status !== 'released');
  assert.equal(entry.maxOutputTokens, 2048);
  assert.equal(entry.inputTokens, Buffer.byteLength(JSON.stringify(messages)) + 256);
  const expected = ((entry.inputTokens * 0.15 + 2048 * 0.6) / 1e6) * 2;
  assert.ok(Math.abs(entry.reservedCost - Math.round(expected * 1e8) / 1e8) < 1e-9, `reserve ${entry.reservedCost} vs ${expected}`);
});

await test('A2 未配置 thinking 时请求体不带 thinking 字段（厂商默认开启）', async () => {
  bodies.length = 0; responder = normalStream;
  await streamModel({ model: model({ maxTokens: 2048, thinking: undefined }), messages, env, budget: new RequestBudget({ allowUnknownPrice: false, totalBudget: 1, priceTable: PRICE_TABLE }), onDelta: () => {}, beforeSend: () => {}, onSend: () => {} });
  assert.equal(Object.hasOwn(bodies[0], 'thinking'), false);
  assert.equal(bodies[0].max_tokens, 2048);
});

await test('A3 thinking=disabled 时请求体显式关闭，max_tokens 不变', async () => {
  bodies.length = 0; responder = normalStream;
  await streamModel({ model: model({ maxTokens: 2048, thinking: 'disabled' }), messages, env, budget: new RequestBudget({ allowUnknownPrice: false, totalBudget: 1, priceTable: PRICE_TABLE }), onDelta: () => {}, beforeSend: () => {}, onSend: () => {} });
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
  assert.equal(bodies[0].max_tokens, 2048);
});

await test('A4 预算拒绝时零出站', async () => {
  bodies.length = 0; responder = normalStream;
  const budget = new RequestBudget({ totalBudget: 0.0001, perCallBudget: 0.0001, currency: 'USD', priceTable: PRICE_TABLE, allowUnknownPrice: false });
  const rec = await streamModel({ model: model({ maxTokens: 2048 }), messages, env, budget, onDelta: () => {}, beforeSend: () => {}, onSend: () => {} });
  assert.equal(Boolean(rec.budgetDenied), true);
  assert.equal(bodies.length, 0);
});

await test('A5 env 合法性：非法 maxTokens / thinking 直接拒绝', async () => {
  const base = { DEEPSEEK_API_KEY: 'k', DEEPSEEK_MODEL_2: 'deepseek-flash' };
  assert.throws(() => buildRegistry({ ...base, DEEPSEEK_MAX_TOKENS: '0' }), /DEEPSEEK_MAX_TOKENS/);
  assert.throws(() => buildRegistry({ ...base, DEEPSEEK_MAX_TOKENS: 'abc' }), /DEEPSEEK_MAX_TOKENS/);
  assert.throws(() => buildRegistry({ ...base, DEEPSEEK_MAX_TOKENS: '393217' }), /DEEPSEEK_MAX_TOKENS/);
  assert.throws(() => buildRegistry({ ...base, DEEPSEEK_THINKING: 'off' }), /DEEPSEEK_THINKING/);
  const ok = buildRegistry({ ...base, DEEPSEEK_MAX_TOKENS: '2048', DEEPSEEK_THINKING: 'enabled' });
  assert.equal(ok.find((m) => m.id === 'deepseek').maxTokens, 2048);
  assert.equal(ok.find((m) => m.id === 'deepseek2').maxTokens, 2048);
  assert.equal(ok.find((m) => m.id === 'deepseek2').thinking, 'enabled');
  assert.equal(ok.find((m) => m.id === 'openai'), undefined);
});

await test('A6 非法 env 不影响其他厂商（OpenAI 无 maxTokens/thinking）', async () => {
  const reg = buildRegistry({ OPENAI_API_KEY: 'k', DEEPSEEK_API_KEY: '', DEEPSEEK_MAX_TOKENS: '' });
  const o = reg.find((m) => m.id === 'openai');
  assert.equal(o.maxTokens, undefined);
  assert.equal(o.thinking, undefined);
});

server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
