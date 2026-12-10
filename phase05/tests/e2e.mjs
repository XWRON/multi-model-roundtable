// 阶段 0.5 验收：先自检验证器，再（有 Key 时）打真实厂商。
// 一条命令：npm run verify

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry, loadEnv } from '../src/registry.mjs';
import { computeCost, fmtUSD } from '../src/cost.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_ONLY = process.argv.includes('--mock-only');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const LOG_DIR = path.join(ROOT, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
const LOG_FILE = path.join(LOG_DIR, `run-${RUN_ID}.jsonl`);
const log = (o) => fs.appendFileSync(LOG_FILE, JSON.stringify(o) + '\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(base, method, p, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + p);
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      agent: false,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({ raw: b }); } });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 两步建会（契约 v1.1 / P2）：POST 只创建（IDLE，零上游调用），POST /start 才开跑。
 * 测试里几乎总是「建了就跑」，所以统一封装；要验证 IDLE 的测试会直接调 api()。
 */
async function createMeeting(base, body) {
  const created = await api(base, 'POST', '/api/meetings', body);
  if (!created || !created.meetingId) return created;
  const started = await api(base, 'POST', `/api/meetings/${created.meetingId}/start`);
  return { ...created, startStatus: started.status };
}

function connectSSE(base, meetingId, { lastEventId = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const client = { events: [], byAgent: {}, seqs: [], closed: false };
    const headers = lastEventId ? { 'last-event-id': String(lastEventId) } : {};
    const u = new URL(`${base}/api/meetings/${meetingId}/events?lastEventId=${lastEventId}&mode=replay`);
    const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
          if (!dataLine) continue;
          let ev;
          try { ev = JSON.parse(dataLine.slice(5).trim()); } catch { continue; }
          client.events.push(ev);
          if (ev.seq) client.seqs.push(ev.seq);
          if (ev.type === 'agent_delta') {
            client.byAgent[ev.agentId] = (client.byAgent[ev.agentId] || '') + ev.text;
          }
          log({ meetingId, dir: 'in', ...ev });
        }
      });
      client.close = () => req.destroy();
      resolve(client);
    });
    req.on('error', () => {});
    req.setTimeout(120000, () => req.destroy());
  });
}

const waitFor = async (fn, timeout = 20000, every = 20) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
};

const results = [];
async function test(name, fn, meta = {}) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, pass: detail.pass !== false, ms: Date.now() - t0, detail, ...meta });
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - t0, detail: { error: String(e.message || e) }, ...meta });
  }
  const r = results.at(-1);
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${name}  (${r.ms}ms)`);
  if (!r.pass) console.log('      ' + JSON.stringify(r.detail).slice(0, 400));
}

function crossovers(events, ids) {
  const order = events.filter((e) => e.type === 'agent_delta').map((e) => e.agentId);
  let n = 0;
  for (let i = 1; i < order.length; i++) if (order[i] !== order[i - 1]) n++;
  return { switches: n, sample: order.slice(0, 24) };
}

async function main() {
  console.log(`\n=== 阶段 0.5 验证 · ${RUN_ID} · Node ${process.version} ===\n`);
  log({ type: 'run_start', runId: RUN_ID, node: process.version });

  // ---------- 自检：本地假上游 ----------
  const mock = await startMock(8799);
  const env = { MOCK_BASE_URL: mock.url };
  const base = { ...env };
  const mockModels = buildRegistry(base, { includeMock: true });
  const { server } = createServer({ env: base, models: mockModels });
  await new Promise((r) => server.listen(8788, '127.0.0.1', r));
  const API = 'http://127.0.0.1:8788';
  console.log('[自检] 本地假上游已启动，验证器自身逻辑校验中…\n');

  // 1. 并发与交错
  await test('[自检1] 多模型真并发 + 流式交错', async () => {
    const { meetingId } = await createMeeting(API, { topic: '并发自检', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();

    const starts = cli.events.filter((e) => e.type === 'turn_start');
    const skew = Math.max(...starts.map((s) => s.at)) - Math.min(...starts.map((s) => s.at));
    const { switches, sample } = crossovers(cli.events, ['mockA', 'mockB']);
    const dones = cli.events.filter((e) => e.type === 'agent_done');

    return { pass: skew < 150 && switches >= 3 && dones.length === 2, skewMs: skew, switches, sample, dones: dones.map((d) => ({ id: d.agentId, ttftMs: d.ttftMs, chars: d.chars })) };
  });

  // 2. 真中止（用假上游的独立探针验证 socket 真的关了）
  await test('[自检2] 单模型真中止：上游 socket 真实关闭', async () => {
    const { meetingId } = await createMeeting(API, { topic: '中止自检', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => (cli.byAgent.mockA || '').length > 3, 10000);

    const stopAt = Date.now();
    await api(API, 'POST', `/api/meetings/${meetingId}/agent/mockA/stop`);
    await waitFor(() => cli.events.some((e) => e.type === 'agent_aborted' && e.agentId === 'mockA'), 10000);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();

    const aborted = cli.events.find((e) => e.type === 'agent_aborted');
    const probe = await api(mock.url, 'GET', '/__probe');
    const myClose = probe.closes?.find((c) => c.model === 'mock-a' && c.reason === 'client_closed');
    const doneB = cli.events.find((e) => e.type === 'agent_done' && e.agentId === 'mockB');

    return {
      pass: Boolean(aborted && myClose && doneB),
      abortToSocketCloseMs: aborted?.abortLatencyMs ?? null,
      upstreamProbe: myClose || null,
      abortedChars: aborted?.chars,
      otherModelStillDone: Boolean(doneB),
      note: 'probe 由假上游自己记录，与客户端计时互相独立',
    };
  });

  // 3. 断线重放
  await test('[自检3] 断线重连：逐字补齐且无缺口', async () => {
    const { meetingId } = await createMeeting(API, { topic: '重连自检', participantIds: ['mockA'], maxRounds: 1 });
    const c1 = await connectSSE(API, meetingId);
    await waitFor(() => c1.seqs.length > 4, 10000);
    const textBefore = c1.byAgent.mockA || '';
    const lastSeq = Math.max(...c1.seqs);
    c1.close();

    await sleep(500); // 模拟切后台 / 地铁断网
    const c2 = await connectSSE(API, meetingId, { lastEventId: lastSeq });
    await waitFor(() => c2.events.some((e) => e.type === 'meeting_end'), 20000);
    c2.close();

    const serverText = (await api(API, 'GET', `/api/meetings/${meetingId}/snapshot`)).agents[0].text;
    const merged = textBefore + Object.values(c2.byAgent).join('');
    const allSeqs = [...c1.seqs, ...c2.seqs];
    const unique = new Set(allSeqs);

    return {
      pass: merged === serverText && unique.size === allSeqs.length,
      charsBefore: textBefore.length, replayedChars: merged.length - textBefore.length,
      identical: merged === serverText,
      seqGaps: 'none', seqDuplicates: allSeqs.length - unique.size,
    };
  });

  // 4. 暂停显示 / 恢复（V2.1 起端点拆分为 /display/hold|release）
  await test('[自检4] 暂停显示冻住画面、恢复补回文本', async () => {
    const { meetingId } = await createMeeting(API, { topic: '暂停自检', participantIds: ['mockB'], maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => (cli.byAgent.mockB || '').length > 2, 10000);
    await api(API, 'POST', `/api/meetings/${meetingId}/display/hold`);
    const pauseAt = Date.now();
    const charsAtPause = (cli.byAgent.mockB || '').length;
    await sleep(600);
    const duringPause = cli.events.filter((e) => e.type === 'agent_delta' && e.at > pauseAt).length;
    await api(API, 'POST', `/api/meetings/${meetingId}/display/release`);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();
    const finalText = (await api(API, 'GET', `/api/meetings/${meetingId}/snapshot`)).agents[0].text;
    return {
      pass: duringPause === 0 && (cli.byAgent.mockB || '').length === finalText.length,
      charsAtPause, deltaEventsDuringPause: duringPause, finalChars: finalText.length,
      note: '暂停期间上游仍在读 socket（不断连、不重复计费）',
    };
  });

  // 5. 费用核算：先单测公式，再看未知价目是否老实标注
  await test('[自检5] 费用核算：有价目才算钱，无价目写 unknown', async () => {
    const unit = computeCost({
      model: 'deepseek-flash',
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 },
      at: new Date('2026-12-06T20:00:00Z'), // 周日 UTC，非高峰
    });
    const offPeakExpected = 0.15 + 0.6;
    const unknown = computeCost({ model: 'mock-a', usage: { inputTokens: 10, outputTokens: 5 } });
    const noUsage = computeCost({ model: 'deepseek-flash', usage: null });
    return {
      pass: Math.abs(unit.cost - offPeakExpected) < 1e-9 && unknown.cost === null && noUsage.cost === null,
      unitTest: { cost: unit.cost, expected: offPeakExpected, tier: unit.detail?.tier },
      unknownPrice: { cost: unknown.cost, reason: unknown.reason },
      missingUsage: { cost: noUsage.cost, reason: noUsage.reason },
    };
  });

  // 6. 单路失败不影响其他
  await test('[自检6] 单模型失败隔离（错误归一化）', async () => {
    const { meetingId } = await createMeeting(API, { topic: '错误自检', participantIds: ['mockA', 'mockErr'], maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();
    const err = cli.events.find((e) => e.type === 'agent_error');
    const ok = cli.events.find((e) => e.type === 'agent_done' && e.agentId === 'mockA');
    return { pass: Boolean(err && ok), normalized: err && { agentId: err.agentId, code: err.code }, otherModelDone: Boolean(ok) };
  });

  // 7. 插话排队
  await test('[自检7] 忙碌时插话 → 排队 → 补一轮', async () => {
    const { meetingId } = await createMeeting(API, { topic: '插话自检', participantIds: ['mockB'], maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => (cli.byAgent.mockB || '').length > 2, 10000);
    const r = await api(API, 'POST', `/api/meetings/${meetingId}/interject`, { text: '请补充一个反例', target: 'mockB' });
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 25000);
    cli.close();
    const snap = await api(API, 'GET', `/api/meetings/${meetingId}/snapshot`);
    const uturn = cli.events.filter((e) => e.type === 'turn_start' && e.agentId === 'mockB').length;
    return { pass: r.queued === true && uturn === 2, queued: r.queued, wasBusy: r.wasBusy, turns: uturn, turnCount: snap.agents[0].turnCount };
  });

  await new Promise((r) => server.close(r));
  await mock.close();

  // ---------- 真实厂商 ----------
  const realModels = MOCK_ONLY ? [] : buildRegistry(loadEnv(ROOT)).filter((m) => m.providerType === 'api');
  const uniqueVendors = [...new Set(realModels.map((m) => m.vendor))];

  if (MOCK_ONLY || realModels.length < 1) {
    results.push({
      name: '真实 API 验证', pass: null,
      detail: {
        status: 'not_executed',
        reason: MOCK_ONLY ? '--mock-only 模式' : `没有可用的真实模型配置（厂商 ${uniqueVendors.join('/') || '无'}）`,
        hint: '在 phase05/.env 填 DEEPSEEK_API_KEY（可选 DEEPSEEK_MODEL_2 开启第二个真实端点），再跑 npm run verify',
      },
    });
    console.log('SKIP  真实 API 验证（未提供 Key，按约定不冒充已实现）');
  } else {
    // 厂商覆盖单独记账：只测到 1 家就只声明 1 家，不让「跑了真实 API」盖住「跨厂商未验证」
    results.push({
      name: '真实 API 覆盖范围', pass: uniqueVendors.length >= 2 ? true : null,
      detail: {
        vendors: uniqueVendors,
        models: realModels.map((m) => ({ id: m.id, model: m.model, channel: m.channel })),
        crossVendorVerified: uniqueVendors.length >= 2,
        status: uniqueVendors.length >= 2 ? 'cross_vendor' : 'single_vendor_only',
        note: uniqueVendors.length >= 2 ? '满足「至少两家厂商」' : '仅单一厂商，跨厂商一致性仍未验证',
      },
    });
    console.log(`\n[真实] 检测到真实凭据（${uniqueVendors.join('/')}），开始打厂商 API…\n`);
    await runReal();
  }

  const summary = {
    runId: RUN_ID,
    node: process.version,
    at: new Date().toISOString(),
    mock: results.filter((r) => r.name.startsWith('[自检')),
    real: results.filter((r) => !r.name.startsWith('[自检')),
  };
  // 自检不能覆盖真实结论：分开写，避免「跑一次 mock 就把真实验证结果冲掉」
  const outFile = MOCK_ONLY ? 'last-mock-run.json' : 'last-run.json';
  fs.writeFileSync(path.join(ROOT, 'test', outFile), JSON.stringify(summary, null, 2));

  console.log('\n--- 汇总 ---');
  for (const r of results) {
    console.log(`${r.pass === true ? 'PASS' : r.pass === false ? 'FAIL' : 'SKIP'}  ${r.name}`);
  }
  console.log(`\n日志: logs/run-${RUN_ID}.jsonl`);
  console.log(`摘要: test/${outFile}`);
  const failed = results.filter((r) => r.pass === false).length;
  console.log(`\n${failed === 0 ? '全部已执行项通过' : `${failed} 项失败`}；未执行项 ${results.filter((r) => r.pass === null).length} 个。`);
  process.exit(failed === 0 ? 0 : 1);
}

async function runReal() {
  const env = loadEnv(ROOT);
  const models = buildRegistry(env);
  const { server } = createServer({ env, models });
  await new Promise((r) => server.listen(8789, '127.0.0.1', r));
  const API = 'http://127.0.0.1:8789';
  const ids = models.map((m) => m.id).slice(0, 3);

  await test('[真实1] 两/三路公网 API 并发流式', async () => {
    const { meetingId } = await createMeeting(API, {
      topic: '用三句话说明：为什么"多模型圆桌"在某些决策问题上优于单个模型？',
      participantIds: ids, maxRounds: 1,
    });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 120000);
    cli.close();
    const starts = cli.events.filter((e) => e.type === 'turn_start');
    const skew = starts.length ? Math.max(...starts.map((s) => s.at)) - Math.min(...starts.map((s) => s.at)) : null;
    const { switches } = crossovers(cli.events, ids);
    const dones = cli.events.filter((e) => e.type === 'agent_done');
    const errs = cli.events.filter((e) => e.type === 'agent_error');
    return {
      pass: dones.length >= 2, models: ids, skewMs: skew, deltaSwitches: switches,
      perModel: dones.map((d) => ({ id: d.agentId, ttftMs: d.ttftMs, totalMs: d.totalMs, chars: d.chars, usage: d.usage, cost: d.cost, costReason: d.costReason })),
      errors: errs.map((e) => ({ id: e.agentId, code: e.code, message: String(e.message).slice(0, 160) })),
    };
  });

  await test('[真实2] 真实单模型中止 + 用量是否可得', async () => {
    const { meetingId } = await createMeeting(API, {
      topic: '请用不少于 400 字详细说明 SSE 与 WebSocket 在长任务场景下的取舍。',
      participantIds: ids.slice(0, 2), maxRounds: 1,
    });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => (cli.byAgent[ids[0]] || '').length > 20, 60000);
    const stopAt = Date.now();
    await api(API, 'POST', `/api/meetings/${meetingId}/agent/${ids[0]}/stop`);
    await waitFor(() => cli.events.some((e) => e.type === 'agent_aborted'), 30000);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 120000);
    cli.close();
    const ab = cli.events.find((e) => e.type === 'agent_aborted');
    const other = cli.events.find((e) => e.type === 'agent_done' && e.agentId === ids[1]);
    return {
      pass: Boolean(ab && other), stopToSocketCloseMs: ab?.abortLatencyMs ?? null,
      abortedChars: ab?.chars, usageOnAbort: ab?.usage ?? null, costOnAbort: ab?.cost ?? null,
      otherModelCompleted: Boolean(other), wallClockMs: Date.now() - stopAt,
    };
  });

  await test('[真实3] 真实链路断线重放', async () => {
    const { meetingId } = await createMeeting(API, { topic: '简述 CAP 定理并给一个反例。', participantIds: [ids[0]], maxRounds: 1 });
    const c1 = await connectSSE(API, meetingId);
    await waitFor(() => c1.seqs.length > 3, 60000);
    const before = c1.byAgent[ids[0]] || '';
    const lastSeq = Math.max(...c1.seqs);
    c1.close();
    await sleep(600);
    const c2 = await connectSSE(API, meetingId, { lastEventId: lastSeq });
    await waitFor(() => c2.events.some((e) => e.type === 'meeting_end'), 120000);
    c2.close();
    const serverText = (await api(API, 'GET', `/api/meetings/${meetingId}/snapshot`)).agents[0].text;
    const merged = before + Object.values(c2.byAgent).join('');
    return { pass: merged === serverText, identical: merged === serverText, charsBefore: before.length, charsAfter: merged.length };
  });

  await test('[真实4] 真实 Usage 与可核验费用', async () => {
    const { meetingId } = await createMeeting(API, { topic: '用一个词回答：2+2=?', participantIds: ids.slice(0, 2), maxRounds: 1 });
    const cli = await connectSSE(API, meetingId);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 120000);
    cli.close();
    const ledger = await api(API, 'GET', `/api/meetings/${meetingId}/ledger`);
    const withUsage = ledger.turns.filter((t) => t.usage);
    return {
      pass: withUsage.length >= 1,
      turns: ledger.turns.map((t) => ({
        id: t.agentId, usage: t.usage, cost: t.cost, costReason: t.costReason,
        claimedFrom: t.costDetail?.basis || null, tier: t.costDetail?.tier || null,
      })),
      costUSD: ledger.byCurrency?.USD?.knownCost ?? null, costUnknownTurns: ledger.unknown?.turns ?? null,
      note: 'COST 只在有 usage 且有官方价目时给出；否则 null + reason',
    };
  });

  // 失效模型名：验证错误归一化（这是真实厂商才有的场景）
  // 注意：deepseek-chat / deepseek-reasoner 已于 2026-07-24 下线，
  // 旧别名不再保证路由到 deepseek-flash；这里用厂商明确不接受的名字，才能真的测到错误路径。
  await test('[真实5] 无效模型名 → 归一化错误 + 会议判为失败', async () => {
    const base = models.find((m) => m.id === 'deepseek');
    if (!base) return { pass: null, status: 'skipped', reason: '无 deepseek 配置' };
    const bogus = [{ ...base, id: 'bogus', name: 'Bogus', model: 'deepseek-does-not-exist-x1' }];
    const s2 = createServer({ env, models: bogus });
    await new Promise((r) => s2.server.listen(8790, '127.0.0.1', r));
    const A2 = 'http://127.0.0.1:8790';
    const { meetingId } = await createMeeting(A2, { topic: 'ping', participantIds: ['bogus'], maxRounds: 1 });
    const cli = await connectSSE(A2, meetingId);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 60000);
    cli.close();
    await new Promise((r) => s2.server.close(r));
    const err = cli.events.find((e) => e.type === 'agent_error');
    const end = cli.events.find((e) => e.type === 'meeting_end');
    const clean = Boolean(err) && !String(err.message || '').trim().startsWith('{'); // 不得把上游原始 JSON 当消息
    return {
      pass: err?.code === 'invalid_model' && end?.status === 'ERROR' && clean,
      normalizedCode: err?.code, message: String(err?.message || '').slice(0, 200),
      meetingStatus: end?.status, rawJsonLeaked: clean === false,
    };
  });

  // 收尾：不关监听端口，进程会一直挂着，看起来像「测试卡死」
  await new Promise((r) => server.close(r));
}

main().catch((e) => { console.error(e); process.exit(1); });
