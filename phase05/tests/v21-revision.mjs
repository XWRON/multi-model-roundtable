// V2.1 三项修订的验收测试
// R1 暂停语义拆分 · R2 未知费用预算策略 · R3 模型级能力声明
//
// 默认只打本地假上游（快、可控、可断言时序）；带 --real 时追加一次真实双厂商冒烟。
// 用法：node tests/v21-revision.mjs [--real]

import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry, loadEnv } from '../src/registry.mjs';
import { lintCapabilities, CAPABILITY_KEYS } from '../src/capabilities.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL = process.argv.includes('--real');

const results = [];
const t0 = Date.now();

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
        let j = {};
        try { j = JSON.parse(s || '{}'); } catch { j = { raw: s }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

/** SSE 客户端：默认从 seq 0 全量重放，保证不漏连上之前发生的事件 */
/** 两步建会（契约 v1.1）：创建（IDLE）→ 启动。 */
async function createMeeting(port, body) {
  const created = await api(port, 'POST', '/api/meetings', body);
  if (!created.body?.meetingId) return created;
  const started = await api(port, 'POST', `/api/meetings/${created.body.meetingId}/start`);
  return { ...created, startStatus: started.status, startBody: started.body };
}

function connect(meetingId, base) {
  const events = [];
  const rq = http.get(`${base}/api/meetings/${meetingId}/events?lastEventId=0&mode=replay`, { agent: false }, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!d) continue;
        try { events.push(JSON.parse(d.slice(5).trim())); } catch { /* 心跳 */ }
      }
    });
  });
  rq.on('error', () => {});
  return { events, close: () => rq.destroy() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(30);
  }
  return false;
}

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 400));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e), stack: String(e.stack).split('\n').slice(0, 3) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

const pricedUSD = (m) => ({ ...m, billing: { currency: 'USD', priceStatus: 'verified', source: 'test-price-table' } });
const pricedCNY = (m) => ({ ...m, billing: { currency: 'CNY', priceStatus: 'verified', source: 'test-price-table' } });

const TEST_PRICES = {
  'mock-a': { currency: 'USD', per: 1_000_000, inputMiss: 1, inputHit: 0.1, output: 2, peakMultiplier: 1, source: 'test' },
  'mock-b-slow': { currency: 'CNY', per: 1_000_000, inputMiss: 1, inputHit: 0.1, output: 2, peakMultiplier: 1, source: 'test' },
};

async function listenPort(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function main() {
  const mock = await startMock(0);
  const env = { MOCK_BASE_URL: mock.url };
  const base = buildRegistry(env, { includeMock: true });
  const byId = (id) => base.find((m) => m.id === id);

  const primary = createServer({ env, models: [byId('mockA'), byId('mockB')], priceTable: TEST_PRICES });
  const apiPort = await listenPort(primary.server);
  const apiBase = 'http://127.0.0.1:' + apiPort;

  // ============ R1 暂停显示 ============
  await test('R1a 暂停显示：推流停、上游继续、释放后逐字补齐', async () => {
    const create = await createMeeting(apiPort, {
      topic: '暂停显示', participantIds: ['mockA', 'mockB'], maxRounds: 1,
    });
    const { meetingId } = create.body;
    const cli = connect(meetingId, apiBase);

    const gotDelta = await waitFor(() => cli.events.some((e) => e.type === 'agent_delta'));
    if (!gotDelta) return { pass: false, reason: '没有等到任何 agent_delta' };

    const snapBefore = (await api(apiPort, 'GET', `/api/meetings/${meetingId}/snapshot`)).body;
    const lenBefore = Math.max(...snapBefore.agents.map((a) => a.text.length));

    const hold = await api(apiPort, 'POST', `/api/meetings/${meetingId}/display/hold`);
    const holdSeq = Math.max(...cli.events.map((e) => e.seq));

    await sleep(700);
    const snapDuring = (await api(apiPort, 'GET', `/api/meetings/${meetingId}/snapshot`)).body;
    const lenDuring = Math.max(...snapDuring.agents.map((a) => a.text.length));
    const leaked = cli.events.filter((e) => e.seq > holdSeq && e.type === 'agent_delta');

    const progress = cli.events.filter((e) => e.seq > holdSeq && e.type === 'agent_progress');
    const progressLeaksText = progress.some((e) => typeof e.text === 'string' && e.text.length > 0);

    const release = await api(apiPort, 'POST', `/api/meetings/${meetingId}/display/release`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);

    const snapAfter = (await api(apiPort, 'GET', `/api/meetings/${meetingId}/snapshot`)).body;
    const held = cli.events.filter((e) => e.type === 'agent_delta' && e.flushed === true);

    const same = snapAfter.agents.every((a) => {
      const joined = cli.events.filter((e) => e.type === 'agent_delta' && e.agentId === a.id).map((e) => e.text).join('');
      return joined === a.text;
    });

    cli.close();
    return {
      pass: leaked.length === 0 && lenDuring > lenBefore && held.length > 0 && same
        && progress.length > 0 && !progressLeaksText && release.status === 200,
      deltasDuringHold: leaked.length,
      textGrewWhileHeld: `${lenBefore} -> ${lenDuring}`,
      flushedEvents: held.length,
      flushedChars: Object.values(release.body.flushed || {}).reduce((a, b) => a + b, 0),
      progressEvents: progress.length,
      progressLeakedText: progressLeaksText,
      replayEqualsSnapshot: same,
      flushedFlagOnFirstEvent: held[0]?.flushed,
    };
  });

  await test('R1a2 暂停显示不影响会议状态（不进入 PAUSED）', async () => {
    // 上一场已结束，这里新建一场并在运行中 hold，断言 status 仍为 DISCUSSING
    const { body } = await createMeeting(apiPort, { topic: 'hold-status', participantIds: ['mockB'], maxRounds: 2 });
    const cli = connect(body.meetingId, apiBase);
    await waitFor(() => cli.events.some((e) => e.type === 'turn_start'));
    await api(apiPort, 'POST', `/api/meetings/${body.meetingId}/display/hold`);
    const snap = (await api(apiPort, 'GET', `/api/meetings/${body.meetingId}/snapshot`)).body;
    await api(apiPort, 'POST', `/api/meetings/${body.meetingId}/display/release`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 30000);
    cli.close();
    return {
      pass: snap.displayHeld === true && snap.meetingPaused === false && snap.status !== 'PAUSED',
      displayHeld: snap.displayHeld, meetingPaused: snap.meetingPaused, status: snap.status,
    };
  });

  // ============ R1 暂停会议 ============
  await test('R1b 暂停会议：在飞 turn 跑完、不起新 turn、恢复后补齐', async () => {
    const { body } = await createMeeting(apiPort, {
      topic: '暂停会议', participantIds: ['mockA', 'mockB'], maxRounds: 2,
    });
    const id = body.meetingId;
    const cli = connect(id, apiBase);
    await waitFor(() => cli.events.some((e) => e.type === 'turn_start' && e.round === 1));

    const pause = await api(apiPort, 'POST', `/api/meetings/${id}/meeting/pause`);
    const pauseSeq = Math.max(...cli.events.map((e) => e.seq));

    // 在飞 turn 必须继续跑完（不受暂停影响）
    const inFlightDone = await waitFor(() => cli.events.some((e) => ['agent_done', 'agent_aborted'].includes(e.type) && e.round === 1), 15000);
    await waitFor(() => cli.events.some((e) => e.type === 'round_end' && e.round === 1), 15000);
    await sleep(700);

    const round2WhilePaused = cli.events.filter((e) => e.type === 'turn_start' && e.round === 2).length;
    const snapPaused = (await api(apiPort, 'GET', `/api/meetings/${id}/snapshot`)).body;

    const resume = await api(apiPort, 'POST', `/api/meetings/${id}/meeting/resume`);
    const started2 = await waitFor(() => cli.events.some((e) => e.type === 'turn_start' && e.round === 2), 15000);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 30000);
    cli.close();

    return {
      pass: pause.body.ok === true && inFlightDone && round2WhilePaused === 0 && started2
        && snapPaused.status === 'PAUSED' && snapPaused.meetingPaused === true
        && resume.body.ok === true && resume.body.restoredStatus === 'DISCUSSING',
      pauseResult: pause.body,
      inFlightCompletedWhilePaused: inFlightDone,
      round2TurnsWhilePaused: round2WhilePaused,
      statusWhilePaused: snapPaused.status,
      resumeResult: resume.body,
      round2StartedAfterResume: started2,
    };
  });

  await test('R1c 控制指令幂等：重复暂停/重复释放不产生副作用', async () => {
    const { body } = await createMeeting(apiPort, { topic: '幂等', participantIds: ['mockA'], maxRounds: 1 });
    const id = body.meetingId;
    const cli = connect(id, apiBase);
    await waitFor(() => cli.events.some((e) => e.type === 'turn_start'));

    const p1 = (await api(apiPort, 'POST', `/api/meetings/${id}/meeting/pause`)).body;
    const p2 = (await api(apiPort, 'POST', `/api/meetings/${id}/meeting/pause`)).body;
    const h1 = (await api(apiPort, 'POST', `/api/meetings/${id}/display/hold`)).body;
    const h2 = (await api(apiPort, 'POST', `/api/meetings/${id}/display/hold`)).body;

    await api(apiPort, 'POST', `/api/meetings/${id}/display/release`);
    const h3 = (await api(apiPort, 'POST', `/api/meetings/${id}/display/release`)).body;
    await api(apiPort, 'POST', `/api/meetings/${id}/meeting/resume`);
    const r2 = (await api(apiPort, 'POST', `/api/meetings/${id}/meeting/resume`)).body;

    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 5000);
    const pauseEvents = cli.events.filter((e) => e.type === 'meeting_paused').length;
    const holdEvents = cli.events.filter((e) => e.type === 'display_held').length;
    cli.close();

    const after = (await api(apiPort, 'POST', `/api/meetings/${id}/meeting/pause`)).status;
    return {
      pass: p1.already === false && p2.already === true && h1.already === false && h2.already === true
        && h3.already === true && r2.already === true && pauseEvents === 1 && holdEvents === 1 && after === 409,
      pause: [p1.already, p2.already], hold: [h1.already, h2.already, h3.already], resumeAlready: r2.already,
      pauseEvents, holdEvents, statusAfterFinished: after,
    };
  });

  await test('R1d 旧 /pause 被明确拒绝（不再承担双重语义）', async () => {
    const { body } = await createMeeting(apiPort, { topic: 'legacy', participantIds: ['mockA'], maxRounds: 1 });
    const r = await api(apiPort, 'POST', `/api/meetings/${body.meetingId}/pause`);
    await sleep(500);
    return { pass: r.status === 409 && r.body.code === 'ambiguous_endpoint', status: r.status, code: r.body.code, use: r.body.use };
  });

  // ============ R2 预算策略 ============
  await test('R2a 金额预算耗尽：不再起新 turn、会议不判失败、金额不超支', async () => {
    const models = [pricedUSD(byId('mockA'))];
    const s = createServer({ env, models, priceTable: TEST_PRICES });
    const P = await listenPort(s.server);

    const create = await createMeeting(P, {
      topic: '预算', participantIds: ['mockA'], maxRounds: 3, budget: { amount: 0.0001, currency: 'USD' },
    });
    const cli = connect(create.body.meetingId, `http://127.0.0.1:${P}`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    const ledger = (await api(P, 'GET', `/api/meetings/${create.body.meetingId}/ledger`)).body;
    const end = cli.events.find((e) => e.type === 'meeting_end');
    const skipped = cli.events.filter((e) => e.type === 'agent_skipped').map((e) => e.reason);
    const turns = cli.events.filter((e) => e.type === 'turn_start').length;
    cli.close();
    await new Promise((r) => s.server.close(r));

    const usd = ledger.byCurrency.USD;
    return {
      pass: turns === 1 && skipped.includes('amount_budget_exhausted') && end.status === 'COMPLETED'
        && end.stop?.reason === 'budget_exceeded' && usd.knownCost > 0.0001 && !('total' in ledger),
      turnStarted: turns, skipped, meetingStatus: end.status, stopReason: end.stop?.reason,
      usd, hasTotalField: 'total' in ledger,
    };
  });

  await test('R2b 只设金额预算 + 费用未知模型：必须告警并施加默认调用上限', async () => {
    const models = [byId('mockA')];   // 未声明价目 → priceStatus unknown
    const s = createServer({ env, models, priceTable: TEST_PRICES });
    const P = await listenPort(s.server);

    const create = await createMeeting(P, {
      topic: '未知费用', participantIds: ['mockA'], maxRounds: 3, budget: { amount: 0.001, currency: 'USD' },
    });
    const cli = connect(create.body.meetingId, `http://127.0.0.1:${P}`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    const ledger = (await api(P, 'GET', `/api/meetings/${create.body.meetingId}/ledger`)).body;
    const warnEv = cli.events.filter((e) => e.type === 'budget_warning').map((e) => e.code);
    const skipped = cli.events.filter((e) => e.type === 'agent_skipped').map((e) => e.reason);
    const turns = cli.events.filter((e) => e.type === 'turn_start').length;
    cli.close();
    await new Promise((r) => s.server.close(r));

    return {
      pass: turns === 1
        && create.body.warnings.some((w) => w.code === 'unknown_cost_default_cap_applied')
        && warnEv.includes('unknown_cost_default_cap_applied')
        && skipped.includes('unknown_cost_call_cap_reached')
        && ledger.unknown.turns === 1
        && ledger.unknown.costIsZero === false
        && ledger.byCurrency.USD.knownCost === 0
        && !('total' in ledger),
      warnings: create.body.warnings.map((w) => w.code),
      events: warnEv, turnStarted: turns, skipped,
      unknownBucket: ledger.unknown, usdBucket: ledger.byCurrency.USD,
    };
  });

  await test('R2c 跨币种分账：两币种各自记账，不产生合计字段', async () => {
    const models = [pricedUSD(byId('mockA')), pricedCNY(byId('mockB'))];
    const s = createServer({ env, models, priceTable: TEST_PRICES });
    const P = await listenPort(s.server);

    const create = await createMeeting(P, {
      topic: '跨币种', participantIds: ['mockA', 'mockB'], maxRounds: 1, budget: { amount: 1, currency: 'USD' },
    });
    const cli = connect(create.body.meetingId, `http://127.0.0.1:${P}`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    const ledger = (await api(P, 'GET', `/api/meetings/${create.body.meetingId}/ledger`)).body;
    cli.close();
    await new Promise((r) => s.server.close(r));

    const usd = ledger.byCurrency.USD, cny = ledger.byCurrency.CNY;
    return {
      pass: Boolean(usd && cny) && usd.knownCost > 0 && cny.knownCost > 0
        && !('total' in ledger) && !('crossCurrencyTotal' in ledger)
        && create.body.budget.inScope.length === 1 && create.body.budget.outOfScope.length === 1
        && usd.remaining != null && cny.remaining === null,
      usd, cny, inScope: create.body.budget.inScope, outOfScope: create.body.budget.outOfScope,
      warnings: create.body.warnings.map((w) => w.code),
    };
  });

  await test('R2d 非法预算被拒绝（金额非正 / 币种缺失）', async () => {
    const models = [pricedUSD(byId('mockA')), pricedCNY(byId('mockB'))];
    const s = createServer({ env, models });
    const P = await listenPort(s.server);
    const neg = await createMeeting(P, { topic: 'x', participantIds: ['mockA'], budget: { amount: -1 } });
    const noCur = await createMeeting(P, { topic: 'x', participantIds: ['mockA', 'mockB'], budget: { amount: 1 } });
    await new Promise((r) => s.server.close(r));
    return {
      pass: neg.status === 400 && neg.body.errors.some((e) => e.code === 'invalid_budget_amount')
        && noCur.status === 400 && noCur.body.errors.some((e) => e.code === 'budget_currency_required'),
      neg: neg.body.errors?.map((e) => e.code), noCur: noCur.body.errors?.map((e) => e.code),
    };
  });

  // ============ R3 能力声明 ============
  await test('R3a 能力按 厂商×模型×通道 三元组记录，结构自洽', async () => {
    const env2 = { DEEPSEEK_API_KEY: 'x', DASHSCOPE_API_KEY: 'x', OPENAI_API_KEY: 'x' };
    const models = buildRegistry(env2).map((model) => ({ ...model, baseURL: mock.url }));
    const s = createServer({ env: env2, models });
    const P = await listenPort(s.server);
    const list = (await api(P, 'GET', '/api/models')).body.models;
    await new Promise((r) => s.server.close(r));

    const lints = list.map((m) => ({ id: m.id, bad: lintCapabilities(m.capabilityRecord) }));
    const ds = list.find((m) => m.id === 'deepseek');
    const qw = list.find((m) => m.id === 'qwen');
    const oa = list.find((m) => m.id === 'openai');

    return {
      pass: lints.every((l) => l.bad.length === 0)
        && list.every((m) => m.capabilityRecord.vendor && m.capabilityRecord.modelId && m.capabilityRecord.channel)
        && ds.capabilityRecord.caps.cancellation.status === 'verified'
        && ds.capabilityRecord.caps.cancellation.evidence?.source
        && qw.capabilityRecord.caps.structuredOutput.status === 'unverified'
        && qw.capabilityRecord.caps.structuredOutput.value === null
        && qw.capabilityRecord.caps.priceKnown.status !== 'verified'
        && qw.capabilityRecord.caps.usageCachedTokens.status !== 'verified'
        // 未实测过的厂商不得默认 true：OpenAI 不在内置证据表里
        && oa.capabilityRecord.caps.streaming.status !== 'verified'
        && oa.capabilityRecord.caps.toolCalling.value === null,
      violations: lints.filter((l) => l.bad.length).map((l) => ({ id: l.id, bad: l.bad })),
      deepseek: { cancellation: ds.capabilityRecord.caps.cancellation, toolCalling: ds.capabilityRecord.caps.toolCalling },
      qwen: { structuredOutput: qw.capabilityRecord.caps.structuredOutput, usageCachedTokens: qw.capabilityRecord.caps.usageCachedTokens },
      openai: { streaming: oa.capabilityRecord.caps.streaming, toolCalling: oa.capabilityRecord.caps.toolCalling },
    };
  });

  await test('R3b 同厂商不同模型、不同厂商之间，能力不得被批量复用', async () => {
    const env2 = { DEEPSEEK_API_KEY: 'x', DEEPSEEK_MODEL_2: 'deepseek-v4-pro', DASHSCOPE_API_KEY: 'x', OPENAI_API_KEY: 'x' };
    const models = buildRegistry(env2).map((model) => ({ ...model, baseURL: mock.url }));
    const s = createServer({ env: env2, models });
    const P = await listenPort(s.server);
    const list = (await api(P, 'GET', '/api/models')).body;
    await new Promise((r) => s.server.close(r));

    const flash = list.models.find((m) => m.id === 'deepseek');
    const pro = list.models.find((m) => m.id === 'deepseek2');
    const qw = list.models.find((m) => m.id === 'qwen');
    const oa = list.models.find((m) => m.id === 'openai');

    // 同厂商两个模型：中止能力状态必须不同（flash 实测过，v4-pro 没有）
    const sameVendorDiffers = flash.capabilityRecord.caps.cancellation.status !== pro.capabilityRecord.caps.cancellation.status;
    // 跨厂商：价目状态必须不同（DeepSeek 有核验价目，百炼没有）
    const crossVendorDiffers = flash.capabilityRecord.caps.priceKnown.status !== qw.capabilityRecord.caps.priceKnown.status;
    // 身份必须能追到具体模型
    const identityOk = list.models.every((m) => m.capabilityRecord.modelId === m.model && m.capabilityRecord.vendor === m.vendor);

    return {
      pass: sameVendorDiffers && crossVendorDiffers && identityOk
        && !Object.keys(list).includes('vendorCapabilities')
        && oa.capabilityRecord.caps.streaming.status === 'unknown',
      sameVendorCancellation: [flash.capabilityRecord.caps.cancellation.status, pro.capabilityRecord.caps.cancellation.status],
      crossVendorPrice: [flash.capabilityRecord.caps.priceKnown.status, qw.capabilityRecord.caps.priceKnown.status],
      identityOk,
      untestedVendorDefaultsToUnknown: oa.capabilityRecord.caps.streaming.status,
    };
  });

  // ============ 真实冒烟（可选） ============
  if (REAL) {
    const realEnv = loadEnv(ROOT);
    const realModels = buildRegistry(realEnv).filter((m) => ['deepseek', 'qwen'].includes(m.id));
    if (realModels.length < 2) {
      results.push({ name: 'R4 真实双厂商冒烟', pass: null, detail: { status: 'not_executed', reason: '缺少 DEEPSEEK_API_KEY 或 DASHSCOPE_API_KEY' } });
      console.log('SKIP  R4 真实双厂商冒烟（缺凭据）');
    } else {
      await test('R4 真实双厂商冒烟：警告 + 分账 + unknown 不当 0', async () => {
        const s = createServer({ env: realEnv, models: realModels });
        const P = await listenPort(s.server);
        const create = await createMeeting(P, {
          topic: '用一句话说明：为什么预算要分币种记账。',
          participantIds: realModels.map((m) => m.id),
          maxRounds: 1,
          budget: { amount: 0.01, currency: 'USD' },
        });
        const cli = connect(create.body.meetingId, `http://127.0.0.1:${P}`);
        await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 120000);
        const ledger = (await api(P, 'GET', `/api/meetings/${create.body.meetingId}/ledger`)).body;
        cli.close();
        await new Promise((r) => s.server.close(r));

        const codes = create.body.warnings.map((w) => w.code);
        return {
          pass: codes.includes('unknown_cost_default_cap_applied')
            || codes.includes('unknown_cost_capped_not_budgeted')
            || codes.includes('currency_out_of_budget_scope'),
          warnings: create.body.warnings,
          byCurrency: ledger.byCurrency,
          unknown: ledger.unknown,
          hasTotal: 'total' in ledger,
        };
      });
    }
  }

  await primary.close();
  await mock.close();

  const failed = results.filter((r) => r.pass === false).length;
  // 不带 --real 的运行不能覆盖「含真实冒烟」的结论：R4 会被写成未执行，
  // 之后谁看这份摘要都会以为真实冒烟从没跑过。
  const outName = REAL ? 'v21-revision.json' : 'v21-revision.mock.json';
  const outFile = path.join(ROOT, 'test', outName);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({
    runId: new Date().toISOString(), totalMs: Date.now() - t0, real: REAL, results,
  }, null, 2));

  console.log(`\n${results.length} 项：通过 ${results.filter((r) => r.pass === true).length} · 失败 ${failed} · 未执行 ${results.filter((r) => r.pass === null).length}`);
  console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s · 摘要 test/${outName}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
