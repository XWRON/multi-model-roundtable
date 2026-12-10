// Phase 4-B 跨厂商配置专项：阿里云百炼 qwen3.8-flash + 分币种预算池
// 本地 HTTP Mock 捕获真实请求体，不产生任何厂商费用。
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { streamModel } from '../src/adapters.mjs';
import { RequestBudget } from '../src/request-budget.mjs';
import { PRICE_TABLE } from '../src/cost.mjs';
import { meetingRequestBudgets } from '../src/budget.mjs';
import { capabilitiesFor } from '../src/capabilities.mjs';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([name, true]);
    console.log('PASS', name);
  } catch (e) {
    results.push([name, false]);
    console.log('FAIL', name, '-', e.message);
  }
}

const captured = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  captured.push({ url: req.url, body });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  send({ choices: [{ delta: { role: 'assistant' } }] });
  send({ choices: [{ delta: { reasoning_content: '内部推理……' } }] });
  send({ choices: [{ delta: { content: '可见回答。' } }] });
  send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 500, total_tokens: 600 } });
  res.write('data: [DONE]\n\n');
  res.end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const BASE = `http://127.0.0.1:${server.address().port}/v1`;

function qwenModel(overrides = {}) {
  return {
    id: 'qwen', name: '通义千问', vendor: '阿里云', providerType: 'api', channel: 'api',
    kind: 'openai-compatible', baseURL: BASE, model: 'qwen3.8-flash', apiKeyEnv: null,
    maxTokens: 2048, thinking: 'enabled', reasoningEffort: 'low', reasoningReserveTokens: 4096,
    billing: { currency: 'CNY', priceStatus: 'verified' },
    capability: capabilitiesFor({ vendor: '阿里云', modelId: 'qwen3.8-flash', channel: 'api' }),
    ...overrides,
  };
}

const messages = [{ role: 'user', content: '测试题目' }];
const env = { DASHSCOPE_API_KEY: 'test-key' };

await test('B1 qwen 请求体：max_tokens=2048 + enable_thinking + reasoning_effort=low，预留 6144', async () => {
  captured.length = 0;
  const budget = new RequestBudget({ currency: 'CNY', totalBudget: 0.6, priceTable: PRICE_TABLE });
  const record = await streamModel({ model: qwenModel(), messages, env, budget, turnId: 'q1', onDelta: () => {} });
  const body = captured.at(-1).body;
  assert.equal(body.model, 'qwen3.8-flash');
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.enable_thinking, true);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.thinking, undefined);
  assert.equal(body.stream_options.include_usage, true);
  const entry = budget.entries.find((e) => e.tag === 'q1');
  assert.equal(entry.maxOutputTokens, 6144);
  const expect = Math.ceil(((entry.inputTokens * 0.8 + 6144 * 2.7) / 1e6) * 1e8 - Number.EPSILON) / 1e8;
  assert.equal(entry.reservedCost, expect);
  assert.equal(record.text, '可见回答。');
  assert.ok(record.reasoningChars > 0);
  assert.equal(record.usage.outputTokens, 500);
  assert.equal(record.finishReason, 'stop');
  assert.equal(record.finishKind, 'normal');
  assert.equal(record.protocolComplete, true);
});

await test('B2 thinking=disabled：显式 false、无 reasoning_effort、预留回到 2048', async () => {
  captured.length = 0;
  const budget = new RequestBudget({ currency: 'CNY', totalBudget: 0.6, priceTable: PRICE_TABLE });
  await streamModel({
    model: qwenModel({ thinking: 'disabled', reasoningEffort: undefined, reasoningReserveTokens: 0 }),
    messages, env, budget, turnId: 'q2', onDelta: () => {},
  });
  const body = captured.at(-1).body;
  assert.equal(body.enable_thinking, false);
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.max_tokens, 2048);
  assert.equal(budget.entries.find((e) => e.tag === 'q2').maxOutputTokens, 2048);
});

await test('B3 分币种预算池：CNY 0.6 / USD 0.02 各自独立，不折算', () => {
  const models = [
    qwenModel(),
    { ...qwenModel({ id: 'deepseek', vendor: 'DeepSeek', model: 'deepseek-flash', maxTokens: 2048, thinking: undefined, reasoningReserveTokens: 0, billing: { currency: 'USD', priceStatus: 'verified' } }) },
  ];
  const policy = { currency: 'CNY', amount: 1.0, onExceed: 'stop_new_turns', unknownPolicy: { mode: 'none' } };
  const pools = meetingRequestBudgets(policy, {
    REQUEST_BUDGET_TOTAL_CNY: '0.6', REQUEST_BUDGET_TOTAL_USD: '0.02', REQUEST_BUDGET_CURRENCY: 'USD',
  }, PRICE_TABLE, models);
  const cny = pools.forModel(models[0]);
  const usd = pools.forModel(models[1]);
  assert.equal(cny.currency, 'CNY');
  assert.equal(cny.totalBudget, 0.6);
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.totalBudget, 0.02);
});

await test('B4 未配置分币种上限时保留旧语义：CNY 模型进 USD 池会被 currency_mismatch 拒绝', () => {
  const models = [qwenModel()];
  const policy = { currency: 'CNY', amount: 1.0, onExceed: 'stop_new_turns', unknownPolicy: { mode: 'none' } };
  const pools = meetingRequestBudgets(policy, { REQUEST_BUDGET_TOTAL: '0.01', REQUEST_BUDGET_CURRENCY: 'USD' }, PRICE_TABLE, models);
  const pool = pools.forModel(models[0]);
  assert.equal(pool.currency, 'USD');
  const r = pool.reserve({ model: 'qwen3.8-flash', inputTokens: 100, maxOutputTokens: 100, priceVerified: true, currency: 'CNY' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'currency_mismatch');
});

server.close();
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exitCode = failed.length ? 1 : 0;
