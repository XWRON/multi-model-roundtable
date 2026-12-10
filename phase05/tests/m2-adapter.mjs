// M2 适配器测试：Usage 诚实性（G1）、错误归一化、密钥不外泄、无隐式重试。
//
// 核心原则：**未知 Usage ≠ 0，未知费用 ≠ 0**。
// 这条一旦破了，账本会把"算不出来"显示成"花了 0 元"，比没有数字更危险。
//
//   A1 Usage 归一化：完整 / 缺输入 / 缺输出 / 整体缺失 / 类型异常 / 真实 0
//   A2 费用：完整 usage 有价目 → 实数；usage 缺失 → usage_missing；无价目 → price_unknown
//   A3 错误归一化：401 / 403 / 404 / 429 / 400 模型名 / 500 / HTML 页 / 网络错误
//   A4 脱敏：sk- / Bearer / api_key 三类模式都打码
//   A5 `/api/models` 不含任何凭据（字段名与值都查）
//   A6 端到端：无 usage / 缺输入 token 的会议 → 账本 cost=null + usage_missing，不补 0
//   A7 端到端：完整 usage 的会议 → cost 仍是数字（不破坏原有行为）
//   A8 无隐式重试：上游请求数 === Turn 数
//   A9 HTML 错误页：不把整段 HTML 塞进 message，code=upstream_5xx
//
// 用法：node tests/m2-adapter.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry, loadEnv } from '../src/registry.mjs';
import { normalizeUsage, streamModel } from '../src/adapters.mjs';
import { openSSE } from '../src/sse.mjs';
import { RequestBudget } from '../src/request-budget.mjs';
import { normalizeUpstreamError, scrub } from '../src/errors.mjs';
import { computeCost, PRICE_TABLE } from '../src/cost.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8896;
const PORT = 8897;

// 仅测试价目：证明异常结束也按完整 Usage 记账，不是真实厂商报价。
const TEST_PRICE = Object.fromEntries([
  'mock-filter-with-content', 'mock-vendor-aborted', 'mock-resource-exhausted',
  'mock-unknown-finish', 'mock-usage-after-complete', 'mock-partial-no-terminal',
].map((model) => [model, {
  currency: 'USD', per: 1_000_000, inputMiss: 1, inputHit: 1, output: 2,
  peakMultiplier: 1, source: 'm2-test-fixture',
}]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let byId = new Map();
let modelsRef = [];

function api(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const rq = http.request({
      hostname: '127.0.0.1', port, path: p, method,
      agent: false,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(s || 'null'); } catch { j = { raw: s }; }
        resolve({ status: res.statusCode, body: j, raw: s });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

async function test(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - t0, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - t0}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 800));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - t0, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name} -> ${e.message}`);
  }
}

async function runMeeting(models, participantIds, maxRounds = 1, priceTable = undefined, envExtra = {}) {
  const s = createServer({
    env: {
      MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      ROUNDTABLE_DB: ':memory:', ...envExtra,
    },
    models, storeKind: 'memory', ...(priceTable ? { priceTable } : {}),
  });
  await new Promise((r) => s.server.listen(PORT, '127.0.0.1', r));
  const c = await api(PORT, 'POST', '/api/meetings', { topic: 'M2 测试', participantIds, maxRounds });
  const id = c.body.meetingId;
  await api(PORT, 'POST', `/api/meetings/${id}/start`);
  const end = Date.now() + 15000;
  let snap = null;
  while (Date.now() < end) {
    snap = (await api(PORT, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (snap?.status === 'COMPLETED' || snap?.status === 'ERROR') break;
    await sleep(40);
  }
  const ledger = (await api(PORT, 'GET', `/api/meetings/${id}/ledger`)).body;
  s.server.closeAllConnections?.();
  await new Promise((r) => s.server.close(r));
  return { snap, ledger };
}

/** 直接把适配器接到本地 mock 上游，绕开会议层，观察 record 的原始字段。 */
async function streamOnce(modelName, { abortAfterMs = null } = {}) {
  const model = { ...byId.get('mockA'), id: `direct-${modelName}`, model: modelName };
  const chunks = [];
  const ctl = new AbortController();
  const timer = abortAfterMs == null ? null : setTimeout(() => ctl.abort('test'), abortAfterMs);
  try {
    const rec = await streamModel({
      model,
      messages: [{ role: 'user', content: '请回答' }],
      signal: ctl.signal,
      env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}` },
      onDelta: (d) => chunks.push(d),
    });
    return { rec, chunks, model };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 用一个只改 model 字段的 mock 参与者跑完整会议，验证状态/账本口径。 */
async function runSpecial(modelName, participantId, priceTable = undefined) {
  const custom = { ...byId.get('mockA'), id: participantId, model: modelName };
  return runMeeting([...modelsRef, custom], [participantId], 1, priceTable);
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  modelsRef = models;
  byId = new Map(models.map((m) => [m.id, m]));

  /* --------------------------------------------------------------- A1 */
  await test('A1 Usage 归一化：完整 / 缺输入 / 缺输出 / 缺失 / 类型异常 / 真实 0', async () => {
    const full = normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    const partialIn = normalizeUsage({ completion_tokens: 5, total_tokens: 5 });
    const partialOut = normalizeUsage({ prompt_tokens: 10 });
    const none = normalizeUsage(null);
    const badType = normalizeUsage({ prompt_tokens: '10', completion_tokens: 5 });
    const zero = normalizeUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    return {
      pass: full?.inputTokens === 10 && full?.outputTokens === 5 && full?.totalTokens === 15
        && partialIn === null && partialOut === null && none === null && badType === null
        && zero?.inputTokens === 0 && zero?.outputTokens === 0,
      full, partialIn, partialOut, none, badType, zero,
      note: 'partial 一律 null；真实 0 保留 0（0 是事实，缺失才是未知）',
    };
  });

  /* --------------------------------------------------------------- A2 */
  await test('A2 费用：有 usage+价目→实数；usage 缺失→usage_missing；无价目→price_unknown', async () => {
    const priced = computeCost({ model: 'deepseek-flash', usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 } });
    const missing = computeCost({ model: 'deepseek-flash', usage: null });
    const unknownPrice = computeCost({ model: 'qwen-plus', usage: { inputTokens: 10, outputTokens: 5 } });
    const zeroUsage = computeCost({ model: 'deepseek-flash', usage: { inputTokens: 0, outputTokens: 0 } });
    return {
      pass: priced.cost > 0 && missing.cost === null && missing.reason === 'usage_missing'
        && unknownPrice.cost === null && unknownPrice.reason === 'price_unknown'
        // 真实 0 才是 0；这里断言的是"0 usage 可以算出 0 元"，与"缺失→null"是两件事
        && zeroUsage.cost === 0,
      priced: { cost: priced.cost, reason: priced.reason ?? null },
      missing: { cost: missing.cost, reason: missing.reason },
      unknownPrice: { cost: unknownPrice.cost, reason: unknownPrice.reason },
      zeroUsage: { cost: zeroUsage.cost },
      priceTableKeys: Object.keys(PRICE_TABLE),
    };
  });

  /* --------------------------------------------------------------- A3 */
  await test('A3 错误归一化：401/403/404/429/400 模型名/500/HTML/网络', async () => {
    const c = (sc, body) => normalizeUpstreamError({ statusCode: sc, bodyText: body });
    const html = c(500, '<html><body><h1>500</h1> upstream exploded</body></html>');
    const out = {
      s401: c(401, '{"error":{"message":"invalid api key"}}').code,
      s403: c(403, '{"error":{"message":"forbidden"}}').code,
      s404model: c(404, '{"error":{"code":"model_not_found","message":"model not found"}}').code,
      s429: c(429, '{"error":{"message":"rate limit"}}').code,
      s400model: c(400, '{"error":{"message":"Model Not Exist"}}').code,
      s500: c(500, '{"error":{"message":"boom"}}').code,
      html: html.code,
      htmlMessage: html.message,
      network: c(null, null).code,
    };
    return {
      pass: out.s401 === 'auth_failed' && out.s403 === 'auth_failed' && out.s404model === 'invalid_model'
        && out.s429 === 'rate_limited' && out.s400model === 'invalid_model'
        && out.s500 === 'upstream_5xx' && out.html === 'upstream_5xx'
        && !/[<>]/.test(out.htmlMessage) && out.network === 'network_error',
      ...out,
    };
  });

  /* --------------------------------------------------------------- A4 */
  await test('A4 脱敏：sk- / Bearer / api_key 三类模式都打码', async () => {
    const s = scrub('key=sk-proj-FAKE0000-NOT-REAL; Authorization: Bearer abcdef1234567890; api_key=topsecret123');
    return {
      pass: !s.includes('FAKE0000') && !s.includes('abcdef1234567890') && !s.includes('topsecret123')
        && s.includes('[REDACTED]'),
      scrubbed: s,
    };
  });

  /* --------------------------------------------------------------- A5 */
  await test('A5 /api/models 不含任何凭据（字段名与值都查）', async () => {
    const s = createServer({
      env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, ROUNDTABLE_DB: ':memory:', DEEPSEEK_API_KEY: 'sk-test-should-not-leak' },
      models, storeKind: 'memory',
    });
    await new Promise((r) => s.server.listen(PORT, '127.0.0.1', r));
    const r = await api(PORT, 'GET', '/api/models');
    s.server.closeAllConnections?.();
    await new Promise((r2) => s.server.close(r2));

    const keys = new Set();
    const walk = (o) => {
      if (Array.isArray(o)) return o.forEach(walk);
      if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { keys.add(k); walk(v); }
    };
    walk(r.body);
    return {
      pass: r.status === 200
        && !r.raw.includes('sk-test-should-not-leak')
        && ![...keys].some((k) => /^(api_?key|apikey|authorization|secret|password|credential)$/i.test(k))
        && ![...keys].includes('apiKeyEnv')
        && ![...keys].includes('baseURL'),
      http: r.status, keys: [...keys], containsKeyValue: r.raw.includes('sk-test'),
    };
  });

  /* --------------------------------------------------------------- A6 */
  await test('A6 端到端：无 usage / 缺输入 token → 账本 cost=null + usage_missing（不补 0）', async () => {
    const noUsage = await runMeeting(models, ['mockNoUsage']);
    const partial = await runMeeting(models, ['mockPartial']);
    const pick = (x) => ({
      cost: x.ledger?.turns?.[0]?.cost ?? null,
      reason: x.ledger?.turns?.[0]?.costReason ?? null,
      usage: x.snap?.agents?.[0]?.usage ?? null,
      status: x.snap?.status,
    });
    const a = pick(noUsage), b = pick(partial);
    return {
      pass: a.status === 'COMPLETED' && b.status === 'COMPLETED'
        && a.cost === null && a.reason === 'usage_missing'
        && b.cost === null && b.reason === 'usage_missing'
        && a.usage === null && b.usage === null,
      noUsage: a, partialUsage: b,
    };
  });

  /* --------------------------------------------------------------- A7 */
  await test('A7 端到端：完整 usage + 有价目 → cost 仍是数字（原有行为不破）', async () => {
    // 价目表按 model 名匹配；mock 的名字不在表里，所以这里换成一个真实有价目的名字，
    // 但 baseURL 仍指向本地 mock —— 测的是"费用核算链路"，不是厂商。
    const priced = { ...byId.get('mockA'), id: 'mockPriced', model: 'deepseek-flash' };
    const r = await runMeeting([...models, priced], ['mockPriced']);
    const t = r.ledger?.turns?.[0] ?? {};
    return {
      pass: r.snap?.status === 'COMPLETED' && typeof t.cost === 'number' && t.cost > 0
        && t.costReason == null && t.usage?.inputTokens > 0,
      turn: { cost: t.cost, costReason: t.costReason ?? null, usage: t.usage ?? null },
    };
  });

  /* --------------------------------------------------------------- A8 */
  await test('A8 无隐式重试：上游请求数 === Turn 数', async () => {
    const before = mock.requestCount();
    const r = await runMeeting(models, ['mockA', 'mockB'], 2);
    const used = mock.requestCount() - before;
    const turns = r.snap?.agents?.reduce((n, a) => n + (a.turnCount ?? 0), 0) ?? 0;
    return { pass: used === turns && used === 4, upstreamRequests: used, turns };
  });

  /* --------------------------------------------------------------- A9 */
  await test('A9 HTML 错误页：code=upstream_5xx，message 不含标签', async () => {
    const r = await runMeeting(models, ['mockHtmlErr']);
    const agent = r.snap?.agents?.[0] ?? {};
    // 快照的 agents 不带 error（那是账本字段），错误码从 ledger.turns 读
    const turn = r.ledger?.turns?.[0] ?? {};
    return {
      pass: r.snap?.status === 'ERROR' && agent.status === 'error'
        && turn.error?.code === 'upstream_5xx'
        && !/[<>]/.test(turn.error?.message ?? ''),
      agentStatus: agent.status,
      turnError: turn.error ?? null,
      meetingStatus: r.snap?.status,
    };
  });

  /* -------------------------------------------------------------- A10 */
  await test('A10 content-only：多 Chunk 不丢、不重、不乱序', async () => {
    const { rec, chunks } = await streamOnce('mock-a');
    return {
      pass: chunks.length > 1
        && rec.text.length > 0
        && rec.text === chunks.join('')
        && rec.contentChunks === chunks.length
        && rec.reasoningChars === 0
        && rec.finishReason === null,
      chars: rec.text.length, chunks: chunks.length,
      contentChunks: rec.contentChunks, finishReason: rec.finishReason,
    };
  });

  /* -------------------------------------------------------------- A11 */
  await test('A11 reasoning_content 在前、content 在后：只展示 content，推理不外泄', async () => {
    const { rec, chunks } = await streamOnce('mock-reasoning-content');
    const e2e = await runSpecial('mock-reasoning-content', 'mockReasoningContent');
    const agent = e2e.snap?.agents?.[0] ?? {};
    return {
      pass: rec.text === '答一 答二 答三 '
        && rec.reasoningChars > 0
        && rec.reasoningChunks === 3
        && rec.contentChunks === 3
        && rec.finishReason === 'stop'
        && chunks.join('') === rec.text
        && !chunks.some((c) => c.includes('思考'))
        && e2e.snap?.status === 'COMPLETED'
        && agent.status === 'done'
        && agent.text === '答一 答二 答三 '
        && !agent.text.includes('思考')
        && !JSON.stringify(e2e.snap).includes('思考')
        && !JSON.stringify(e2e.ledger).includes('思考'),
      text: rec.text, reasoningChars: rec.reasoningChars, finishReason: rec.finishReason,
      meetingStatus: e2e.snap?.status, agentText: agent.text,
    };
  });

  /* -------------------------------------------------------------- A12 */
  await test('A12 只有 reasoning_content、content 为空 + length：明确失败，但 Usage 仍记账', async () => {
    const { rec } = await streamOnce('mock-reasoning-only');
    const e2e = await runSpecial('mock-reasoning-only', 'mockReasoningOnly');
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.text === ''
        && rec.reasoningChars > 0
        && rec.contentChunks === 0
        && rec.finishReason === 'length'
        && rec.truncated !== true // streamModel 不产出该字段；truncated 由会议层标注
        && e2e.snap?.status === 'ERROR'
        && agent.status === 'error'
        && turn.status === 'error'
        && turn.error?.code === 'provider_error'
        && turn.error.message.includes('推理')
        && turn.error.message.includes('长度限制')
        && turn.usage?.inputTokens === 120
        && turn.usage?.outputTokens === 12
        && turn.cost === null
        && turn.costReason === 'price_unknown',
      record: { text: rec.text, reasoningChars: rec.reasoningChars, finishReason: rec.finishReason },
      turn: { status: turn.status, error: turn.error, usage: turn.usage, cost: turn.cost, costReason: turn.costReason },
    };
  });

  /* -------------------------------------------------------------- A13 */
  await test('A13 content 为空、正常 stop：不伪装成功，Usage 保留、费用不补 0', async () => {
    const { rec } = await streamOnce('mock-empty');
    const e2e = await runSpecial('mock-empty', 'mockEmpty');
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.text === '' && rec.reasoningChars === 0 && rec.finishReason === 'stop'
        && e2e.snap?.status === 'ERROR'
        && agent.status === 'error'
        && turn.error?.code === 'provider_error'
        && turn.error.message === '模型未返回可见正文'
        && turn.usage?.inputTokens === 120
        && turn.cost === null && turn.costReason === 'price_unknown',
      record: { text: rec.text, reasoningChars: rec.reasoningChars, finishReason: rec.finishReason },
      turn: { status: turn.status, error: turn.error, usage: turn.usage, cost: turn.cost, costReason: turn.costReason },
    };
  });

  /* -------------------------------------------------------------- A14 */
  await test('A14 finish_reason=length 但有可见正文：记录截断，Turn 仍 done', async () => {
    const { rec, chunks } = await streamOnce('mock-length');
    const e2e = await runSpecial('mock-length', 'mockLength');
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.text === '半句一 半句二 半句三 '
        && rec.finishReason === 'length'
        && rec.text === chunks.join('')
        && e2e.snap?.status === 'COMPLETED'
        && agent.status === 'done'
        && agent.text === rec.text
        && turn.status === 'done'
        && !turn.error,
      text: rec.text, finishReason: rec.finishReason,
      meetingStatus: e2e.snap?.status, turnStatus: turn.status,
    };
  });

  /* -------------------------------------------------------------- A15 */
  await test('A15 上游中途断开：network_error，已收到的正文保留', async () => {
    const { rec } = await streamOnce('mock-disconnect');
    const e2e = await runSpecial('mock-disconnect', 'mockDisconnect');
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.error?.code === 'network_error'
        && rec.text.startsWith('断开前')
        && rec.aborted === false
        && e2e.snap?.status === 'ERROR'
        && agent.status === 'error'
        && agent.text.startsWith('断开前')
        && turn.error?.code === 'network_error',
      record: { text: rec.text, error: rec.error, aborted: rec.aborted },
      meetingStatus: e2e.snap?.status, turnError: turn.error ?? null,
    };
  });

  /* -------------------------------------------------------------- A16 */
  await test('A16 用户主动中止：aborted=true、保留部分正文、不误报 error', async () => {
    const { rec, chunks } = await streamOnce('mock-b-slow', { abortAfterMs: 140 });
    return {
      pass: rec.aborted === true
        && rec.error === null
        && rec.abortRequestedAt != null
        && rec.text.length > 0
        && rec.text === chunks.join('')
        && rec.socketClosedAt != null,
      textChars: rec.text.length, aborted: rec.aborted,
      error: rec.error, abortAt: rec.abortRequestedAt, closedAt: rec.socketClosedAt,
    };
  });

  /* -------------------------------------------------------------- A17 */
  await test('A17 同一会议内 reasoning-only 失败不污染正常模型', async () => {
    const bad = { ...byId.get('mockA'), id: 'mockReasoningOnly2', model: 'mock-reasoning-only' };
    const r = await runMeeting([...modelsRef, bad], ['mockReasoningOnly2', 'mockA']);
    const badAgent = r.snap?.agents?.find((a) => a.id === 'mockReasoningOnly2') ?? {};
    const goodAgent = r.snap?.agents?.find((a) => a.id === 'mockA') ?? {};
    const badTurn = r.ledger?.turns?.find((t) => t.agentId === 'mockReasoningOnly2') ?? {};
    const goodTurn = r.ledger?.turns?.find((t) => t.agentId === 'mockA') ?? {};
    return {
      pass: badAgent.status === 'error'
        && badTurn.error?.code === 'provider_error'
        && goodAgent.status === 'done'
        && goodAgent.text.length > 0
        && goodTurn.status === 'done'
        && !goodTurn.error,
      bad: { status: badAgent.status, error: badTurn.error ?? null },
      good: { status: goodAgent.status, chars: goodAgent.text.length, error: goodTurn.error ?? null },
      meetingStatus: r.snap?.status,
    };
  });

  /* -------------------------------------------------------------- A18 */
  await test('A18 finish_reason=content_filter：异常结束有明确文案，不冒充普通空正文', async () => {
    const { rec } = await streamOnce('mock-content-filter');
    const e2e = await runSpecial('mock-content-filter', 'mockContentFilter');
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.text === '' && rec.finishReason === 'content_filter'
        && e2e.snap?.status === 'ERROR'
        && turn.error?.code === 'provider_error'
        && turn.error.message.includes('内容过滤')
        && turn.usage?.inputTokens === 120,
      record: { text: rec.text, finishReason: rec.finishReason },
      turn: { error: turn.error ?? null, usage: turn.usage ?? null },
    };
  });

  /* -------------------------------------------------------------- A19 */
  await test('A19 有正文、有 [DONE]、无 finish_reason：协议完成，正常 done', async () => {
    const { rec } = await streamOnce('mock-finish-missing');
    const e2e = await runSpecial('mock-finish-missing', 'finishMissing', TEST_PRICE);
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.done === true && rec.protocolComplete === true
        && rec.finishKind === 'missing' && rec.finishReason === null
        && rec.error === null && rec.text === '无原因但有结束标记 '
        && turn.status === 'done' && !turn.error,
      record: { done: rec.done, protocolComplete: rec.protocolComplete, finishKind: rec.finishKind, error: rec.error },
      turn: { status: turn.status, error: turn.error ?? null },
    };
  });

  /* -------------------------------------------------------------- A20 */
  await test('A20 有正文但无协议结束标记：失败，保留正文与 Usage', async () => {
    const { rec } = await streamOnce('mock-partial-no-terminal');
    const e2e = await runSpecial('mock-partial-no-terminal', 'partialNoTerminal', TEST_PRICE);
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.done === false && rec.protocolComplete === false
        && rec.error?.code === 'network_error'
        && rec.text === '前缀一 前缀二 '
        && e2e.snap?.status === 'ERROR'
        && agent.status === 'error' && agent.text === rec.text
        && turn.status === 'error' && turn.error?.code === 'network_error'
        && turn.usage?.inputTokens === 120 && turn.usage?.outputTokens === 12
        && typeof turn.cost === 'number',
      record: { done: rec.done, error: rec.error, text: rec.text },
      turn: { status: turn.status, error: turn.error ?? null, usage: turn.usage ?? null, cost: turn.cost ?? null },
    };
  });

  /* -------------------------------------------------------------- A21 */
  await test('A21 无正文且无协议结束标记：失败，不产生 agent_done', async () => {
    const { rec } = await streamOnce('mock-empty-no-terminal');
    const e2e = await runSpecial('mock-empty-no-terminal', 'emptyNoTerminal');
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.done === false && rec.protocolComplete === false
        && rec.error?.code === 'network_error' && rec.text === ''
        && e2e.snap?.status === 'ERROR'
        && turn.status === 'error' && turn.error?.code === 'network_error'
        && turn.usage?.inputTokens === 120,
      record: { done: rec.done, error: rec.error },
      turn: { status: turn.status, error: turn.error ?? null, usage: turn.usage ?? null },
    };
  });

  /* -------------------------------------------------------------- A22 */
  await test('A22 结束标记重复：只完成一次，不重复发终态', async () => {
    const { rec } = await streamOnce('mock-double-done');
    const e2e = await runSpecial('mock-double-done', 'doubleDone', TEST_PRICE);
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.done === true && rec.text === '双标记 '
        && turn.status === 'done' && e2e.ledger?.turns?.length === 1
        && e2e.snap?.agents?.[0]?.turnCount === 1,
      record: { done: rec.done, text: rec.text },
      turns: e2e.ledger?.turns?.length, turnCount: e2e.snap?.agents?.[0]?.turnCount,
    };
  });

  /* -------------------------------------------------------------- A23 */
  await test('A23 content_filter + 正文：不得 agent_done，正文/Usage/费用保留', async () => {
    const { rec } = await streamOnce('mock-filter-with-content');
    const e2e = await runSpecial('mock-filter-with-content', 'filterWithContent', TEST_PRICE);
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.finishKind === 'abnormal' && rec.text === '过滤前正文 '
        && e2e.snap?.status === 'ERROR'
        && agent.status === 'error' && agent.text === rec.text
        && turn.status === 'error' && turn.error?.code === 'provider_error'
        && turn.error.message.includes('内容过滤')
        && turn.usage?.inputTokens === 120
        && typeof turn.cost === 'number' && turn.cost > 0,
      record: { finishKind: rec.finishKind, text: rec.text },
      turn: { status: turn.status, error: turn.error ?? null, usage: turn.usage ?? null, cost: turn.cost ?? null },
    };
  });

  /* -------------------------------------------------------------- A24 */
  await test('A24 厂商 aborted + 正文：与用户中止区分，判失败且保留正文', async () => {
    const { rec, model } = await streamOnce('mock-vendor-aborted');
    const e2e = await runSpecial('mock-vendor-aborted', 'vendorAborted', TEST_PRICE);
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.finishReason === 'aborted' && rec.finishKind === 'abnormal'
        && rec.aborted === false && rec.text === '厂商中止前正文 '
        && e2e.snap?.status === 'ERROR' && turn.status === 'error'
        && turn.error?.code === 'provider_error' && turn.error.message.includes('厂商中止')
        && typeof turn.cost === 'number',
      record: { finishReason: rec.finishReason, finishKind: rec.finishKind, aborted: rec.aborted, text: rec.text },
      turn: { status: turn.status, error: turn.error ?? null, cost: turn.cost ?? null },
      model: model?.model,
    };
  });

  /* -------------------------------------------------------------- A25 */
  await test('A25 insufficient_system_resource：资源不足不得判成功', async () => {
    const { rec } = await streamOnce('mock-resource-exhausted');
    const e2e = await runSpecial('mock-resource-exhausted', 'resourceExhausted', TEST_PRICE);
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.finishKind === 'abnormal' && rec.text === '资源不足前正文 '
        && turn.status === 'error' && turn.error?.code === 'provider_error'
        && turn.error.message.includes('资源不足')
        && turn.usage?.inputTokens === 120,
      record: { finishKind: rec.finishKind, text: rec.text },
      turn: { status: turn.status, error: turn.error ?? null, usage: turn.usage ?? null },
    };
  });

  /* -------------------------------------------------------------- A26 */
  await test('A26 未知 finish_reason + 正文：保守判失败，不把未知当 stop', async () => {
    const { rec } = await streamOnce('mock-unknown-finish');
    const e2e = await runSpecial('mock-unknown-finish', 'unknownFinish', TEST_PRICE);
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.finishKind === 'abnormal' && rec.text === '未知结束前正文 '
        && turn.status === 'error' && turn.error?.message.includes('非正常原因'),
      record: { finishKind: rec.finishKind, finishReason: rec.finishReason, text: rec.text },
      turn: { status: turn.status, error: turn.error ?? null },
    };
  });

  /* -------------------------------------------------------------- A27 */
  await test('A27 非正常结束 + 缺失 Usage：cost=null + usage_missing，不补 0', async () => {
    const { rec } = await streamOnce('mock-filter-no-usage');
    const e2e = await runSpecial('mock-filter-no-usage', 'filterNoUsage');
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.finishKind === 'abnormal' && rec.text === '过滤无用量 '
        && turn.status === 'error' && turn.error?.code === 'provider_error'
        && turn.usage === null && turn.cost === null && turn.costReason === 'usage_missing',
      record: { finishKind: rec.finishKind, usage: rec.usage, text: rec.text },
      turn: { status: turn.status, usage: turn.usage ?? null, cost: turn.cost ?? null, costReason: turn.costReason ?? null },
    };
  });

  /* -------------------------------------------------------------- A28 */
  await test('A28 完整 Usage 后的部分 Usage 尾帧：不得把完整记录覆盖成 null', async () => {
    const { rec } = await streamOnce('mock-usage-after-complete');
    return {
      pass: rec.usage?.inputTokens === 120 && rec.usage?.outputTokens === 12
        && rec.usage?.totalTokens === 132 && rec.text === '用量完整 ',
      usage: rec.usage, text: rec.text,
    };
  });

  /* -------------------------------------------------------------- A29 */
  await test('A29 keep-alive Socket：连续/并发请求后 close 监听器不累积', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    const hostKey = mock.url.replace(/^http:\/\//, '');
    const counts = [];
    const warnings = [];
    const onWarn = (w) => { if (w.name === 'MaxListenersExceededWarning') warnings.push(w.message); };
    process.on('warning', onWarn);
    const onceSse = () => openSSE({
      url: `${mock.url}/chat/completions`,
      agent,
      headers: { 'content-type': 'application/json' },
      body: { model: 'mock-finish-missing', messages: [], stream: true, stream_options: { include_usage: true } },
      onEvent: () => {},
    });
    const count = () => {
      const sockets = [
        ...(agent.sockets?.[hostKey] ? [...agent.sockets[hostKey]] : []),
        ...(agent.freeSockets?.[hostKey] ? [...agent.freeSockets[hostKey]] : []),
      ];
      return sockets.length ? Math.max(...sockets.map((s) => s.listenerCount('close'))) : 0;
    };
    try {
      for (let i = 0; i < 20; i += 1) {
        await onceSse();
        counts.push(count());
      }
      await Promise.all(Array.from({ length: 8 }, () => onceSse()));
      await sleep(30);
      counts.push(count());
      return {
        pass: warnings.length === 0 && Math.max(...counts, 0) <= 1,
        sequential: 20, concurrent: 8, maxCloseListeners: Math.max(...counts, 0), counts, warnings,
      };
    } finally {
      process.removeListener('warning', onWarn);
      agent.destroy();
    }
  });

  /* -------------------------------------------------------------- A30 */
  await test('A30 预算：单次刚好达到上限可预留，超过单次上限拒绝', async () => {
    const budget = new RequestBudget({
      totalBudget: 0.000001, perCallBudget: 0.000001, priceTable: TEST_PRICE,
    });
    const exact = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 1, maxOutputTokens: 0 });
    const over = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 1, maxOutputTokens: 0 });
    const perCall = new RequestBudget({
      totalBudget: 1, perCallBudget: 0.0000005, priceTable: TEST_PRICE,
    }).reserve({ model: 'mock-filter-with-content', inputTokens: 1, maxOutputTokens: 0 });
    budget.release(exact.reservationId);
    return {
      pass: exact.ok === true && exact.reservedCost === 0.000001
        && over.ok === false && over.code === 'budget_exceeded'
        && perCall.ok === false && perCall.code === 'per_call_budget_exceeded',
      exact, over, perCall,
    };
  });

  /* -------------------------------------------------------------- A31 */
  await test('A31 预算：并发预留不重复使用同一笔剩余额度', async () => {
    const budget = new RequestBudget({ totalBudget: 0.000002, priceTable: TEST_PRICE });
    const out = await Promise.all(Array.from({ length: 5 }, () =>
      Promise.resolve(budget.reserve({ model: 'mock-filter-with-content', inputTokens: 1, maxOutputTokens: 0 }))));
    const ok = out.filter((x) => x.ok);
    const blocked = out.filter((x) => !x.ok);
    return {
      pass: ok.length === 2 && blocked.length === 3
        && budget.reservedCost === 0.000002 && blocked.every((x) => x.code === 'budget_exceeded'),
      ok: ok.length, blocked: blocked.length, reserved: budget.reservedCost, codes: blocked.map((x) => x.code),
    };
  });

  /* -------------------------------------------------------------- A32 */
  await test('A32 预算：Usage 缺失按预留最坏情况结算，不释放成 0', async () => {
    const budget = new RequestBudget({ totalBudget: 1, priceTable: TEST_PRICE });
    const r = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const s = budget.settle(r.reservationId, { usage: null, failed: true });
    return {
      pass: r.ok && s.ok && s.settlementMode === 'usage_missing_worst_case'
        && s.actualCost === r.reservedCost && s.actualCost > 0 && budget.spent > 0,
      reserved: r.reservedCost, settle: s, spent: budget.spent,
    };
  });

  /* -------------------------------------------------------------- A33 */
  await test('A33 预算：价格未知默认拒绝；显式允许时保持 unknown，不记 0 元', async () => {
    const deny = new RequestBudget({ totalBudget: 1, priceTable: {} })
      .reserve({ model: 'no-price-model', inputTokens: 1, maxOutputTokens: 1 });
    const budget = new RequestBudget({
      totalBudget: 1, priceTable: {}, allowUnknownPrice: true, maxUnknownCalls: 1,
    });
    const r = budget.reserve({ model: 'no-price-model', inputTokens: 1, maxOutputTokens: 1 });
    const s = budget.settle(r.reservationId, { usage: { inputTokens: 1, outputTokens: 1 } });
    const second = budget.reserve({ model: 'no-price-model', inputTokens: 1, maxOutputTokens: 1 });
    return {
      pass: deny.code === 'price_unknown' && r.ok && r.reservedCost === null
        && s.actualCost === null && s.settlementMode === 'price_unknown_worst_case'
        && budget.spent === 0 && budget.unknownSettlements === 1
        && second.code === 'unknown_budget_exceeded',
      deny, r, s, spent: budget.spent, unknownSettlements: budget.unknownSettlements, second: second.code,
    };
  });

  /* -------------------------------------------------------------- A34 */
  await test('A34 预算：中止/超时保留费用，超支后阻断后续请求，预留可释放', async () => {
    const budget = new RequestBudget({ totalBudget: 0.0012, priceTable: TEST_PRICE });
    const r1 = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const s1 = budget.settle(r1.reservationId, { usage: null, aborted: true });
    const r2 = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const s2 = budget.settle(r2.reservationId, { usage: null, timedOut: true });
    const r3 = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const r4 = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const s3 = budget.settle(r3.reservationId, {
      usage: { inputTokens: 100, outputTokens: 300, cachedInputTokens: 0 },
    });
    budget.release(r4.reservationId, { reason: 'provider_not_called' });
    const blocked = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 1, maxOutputTokens: 0 });
    const rec = budget.reconciliation();
    return {
      pass: s1.actualCost > 0 && s1.status === 'aborted'
        && s2.actualCost > 0 && s2.status === 'timed_out'
        && s3.overage > 0 && s3.actualCost > s3.reservedCost
        && rec.local.exceeded != null && blocked.code === 'budget_exceeded'
        && rec.local.entries.some((e) => e.status === 'released')
        && budget.reservedCost === 0,
      first: s1, second: s2, overrun: s3, blocked: blocked.code,
      reconciliation: { spent: rec.local.spent, reserved: rec.local.reserved, exceeded: rec.local.exceeded },
    };
  });

  /* -------------------------------------------------------------- A35 */
  await test('A35 预算对账：本地/账本/厂商账单三类证据分开保存', async () => {
    const budget = new RequestBudget({ totalBudget: 1, priceTable: TEST_PRICE });
    const r = budget.reserve({ model: 'mock-filter-with-content', inputTokens: 100, maxOutputTokens: 100 });
    const s = budget.settle(r.reservationId, { usage: { inputTokens: 100, outputTokens: 100 } });
    budget.attachLedger({ turns: [{ cost: s.actualCost }] });
    budget.recordProviderBill({ reservationId: r.reservationId, amount: 0.0004, reference: 'mock-invoice' });
    const rec = budget.reconciliation();
    return {
      pass: rec.local.entries.length === 1 && rec.local.entries[0].status === 'settled'
        && rec.ledger?.turns?.[0]?.cost === s.actualCost
        && rec.providerBills.length === 1 && rec.providerBills[0].reference === 'mock-invoice'
        && rec.caveat.includes('不是厂商最终账单'),
      local: rec.local.entries[0], ledger: rec.ledger, bills: rec.providerBills,
    };
  });

  /* -------------------------------------------------------------- A36 */
  await test('A36 服务器超时：不得伪装成用户主动 aborted', async () => {
    const e2e = await runMeeting(modelsRef, ['mockB'], 1, undefined, { TURN_TIMEOUT_MS: '160' });
    const agent = e2e.snap?.agents?.[0] ?? {};
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: e2e.snap?.status === 'ERROR'
        && agent.status === 'error' && agent.error?.message.includes('超时')
        && turn.status === 'error' && turn.error?.code === 'provider_error'
        && turn.error.message.includes('超时')
        && turn.usage === null && turn.cost === null && turn.costReason === 'usage_missing',
      agent: { status: agent.status, error: agent.error ?? null, chars: agent.text.length },
      turn: { status: turn.status, error: turn.error ?? null, usage: turn.usage ?? null, cost: turn.cost ?? null },
    };
  });

  /* -------------------------------------------------------------- A37 */
  await test('A37 reasoning_content 为空串时回退到别名 reasoning，且不展示推理', async () => {
    const { rec, chunks } = await streamOnce('mock-reasoning-alias');
    const e2e = await runSpecial('mock-reasoning-alias', 'reasoningAlias');
    const turn = e2e.ledger?.turns?.[0] ?? {};
    return {
      pass: rec.reasoningChars > 0 && rec.text === '' && rec.finishKind === 'normal'
        && chunks.length === 0
        && turn.status === 'error'
        && turn.error?.message.includes('推理')
        && !JSON.stringify(e2e.snap).includes('别名推理'),
      record: { reasoningChars: rec.reasoningChars, text: rec.text, finishKind: rec.finishKind },
      turn: { status: turn.status, error: turn.error ?? null },
    };
  });

  mock.close();
  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'm2-adapter.json'), JSON.stringify({
    runAt: new Date().toISOString(), suite: 'm2-adapter',
    total: results.length, passed: results.length - failed, failed, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
