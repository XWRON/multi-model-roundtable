// 终审复审 P2 · 存储降级的阻断与恢复（真实 HTTP + 真实 SQLite + 注入写失败）
//
// 不是「数一数 persist_error 发了几次」就算完，而是验证**引擎行为**：
//   G1 降级期间：在飞 Turn 必须跑完、新 Turn 一律拒绝启动（上游 0 次）、会议收 ERROR；
//   G2 恢复之后：degraded 明确退出、事件表被补写、后续轮次可以继续跑、重启后投影完整。
//
// 用法：node tests/v111-degrade.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';
import { createStore } from '../src/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8855;
const PORT_BLOCK = 8856;
const PORT_RECOVER = 8857;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
        let json = null;
        try { json = JSON.parse(s || 'null'); } catch { json = { raw: s }; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

/** 从建会前就连上 SSE：降级期间事件不进库，但内存流里必须有 */
function collectStream(port, meetingId) {
  const events = [];
  const rq = http.get({
    hostname: '127.0.0.1', port,
    agent: false,
    path: `/api/meetings/${meetingId}/events?lastEventId=0&mode=replay`,
  }, (res) => {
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

/** 可按开关失效的仓储：读照旧，写抛错，错误消息带序号（用来验证 lastError 会更新） */
function flaky(inner) {
  const st = { broken: false, writes: 0, failed: [] };
  const WRITE = new Set(['claimStart', 'saveCheckpoint', 'saveMeeting', 'saveSnapshot', 'saveLedger', 'saveTurns', 'appendEvent', 'appendEvents', 'saveHealth', 'saveProviderTurn']);
  for (const k of ['meetingIds', 'claimStart', 'saveRecovery', 'saveCheckpoint', 'hasRecoveredStartClaim', 'saveMeeting', 'loadMeeting', 'hasMeeting', 'appendEvent', 'appendEvents', 'eventsSince', 'earliestSeq',
    'saveSnapshot', 'loadSnapshot', 'saveLedger', 'loadLedger', 'saveTurns', 'loadTurns', 'saveHealth',
    'saveProviderTurn', 'loadProviderTurns', 'deleteMeeting', 'close']) {
    st[k] = (...a) => {
      if (WRITE.has(k)) {
        st.writes += 1;
        if (st.broken) {
          const msg = `injected ${k} failure #${st.writes}`;
          st.failed.push({ m: k, msg });
          throw new Error(msg);
        }
      }
      return inner[k](...a);
    };
  }
  return st;
}

async function waitFor(pred, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(25); }
  return false;
}

const snapOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
const allDone = async (port, id) => {
  const s = await snapOf(port, id);
  return s?.agents?.every((a) => a.status !== 'running' && a.status !== 'idle');
};

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 900));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const dir = path.join(ROOT, '.tmp', `v111-degrade-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });

  /** 建会 + 开流 + 启动 + 打坏存储 + 暂停；返回现场 */
  async function stage(dbName, port) {
    const file = path.join(dir, `${dbName}.db`);
    const inner = createStore({ kind: 'sqlite', file });
    const store = flaky(inner);
    const s = createServer({
      env: { MOCK_BASE_URL: mock.url, ROUNDTABLE_DB: file }, models, store, storeKind: 'sqlite',
    });
    await new Promise((r) => s.server.listen(port, '127.0.0.1', r));

    const c = await api(port, 'POST', '/api/meetings', {
      topic: `降级试验 ${dbName}`, participantIds: ['mockA', 'mockB'], maxRounds: 2,
    });
    const id = c.body.meetingId;
    const stream = collectStream(port, id);
    await api(port, 'POST', `/api/meetings/${id}/start`);
    await sleep(120);                       // 让两条 turn_start 与若干 delta 先落库
    store.broken = true;                    // 从此写不进磁盘
    const paused = await api(port, 'POST', `/api/meetings/${id}/meeting/pause`);
    // 等第 1 轮跑完（mockB 约 1.43s）；此时第 2 轮被会议闸门挡住
    await waitFor(async () => (await allDone(port, id)) && (await snapOf(port, id))?.status === 'PAUSED', 15000);
    return { s, inner, store, id, stream, paused, port, file };
  }

  async function closeAll(ctx) {
    ctx.stream.close();
    ctx.s.server.closeAllConnections?.();
    await ctx.s.close();
  }

  /* ---------------------------------------------------------------- G1 */
  await test('G1 降级期间：在飞 Turn 跑完、新 Turn 全拒（上游 0 次）、会议收 ERROR', async () => {
    const ctx = await stage('g1', PORT_BLOCK);
    const before = mock.requestCount();
    const upstreamRound1 = before;   // 已经在跑的两个请求

    // 恢复闸门，让第 2 轮真的尝试 dispatch —— 它必须被降级挡住
    const resumed = await api(ctx.port, 'POST', `/api/meetings/${ctx.id}/meeting/resume`);
    const ok = await waitFor(async () => {
      const st = (await snapOf(ctx.port, ctx.id))?.status;
      return st === 'COMPLETED' || st === 'ERROR';
    }, 20000);
    await sleep(120);
    const snap = await snapOf(ctx.port, ctx.id);
    const ledger = (await api(ctx.port, 'GET', `/api/meetings/${ctx.id}/ledger`)).body;
    const upstream = mock.requestCount() - before;

    const evs = ctx.stream.events;
    const starts = evs.filter((e) => e.type === 'turn_start');
    const skips = evs.filter((e) => e.type === 'agent_skipped' && e.reason === 'persistence_degraded');
    const errors = evs.filter((e) => e.type === 'persist_error');
    const dones = evs.filter((e) => e.type === 'agent_done');
    const end = evs.find((e) => e.type === 'meeting_end');

    const result = {
      pass: ok && resumed.status === 200
        // 在飞的两条都跑到了终态（降级不中止已发出的请求）
        && dones.length === 2
        // 第 2 轮没有任何 turn_start，上游请求数没有增加
        && starts.length === 2 && starts.every((e) => e.round === 1) && upstream === 0
        // 两条都被拒绝启动，且理由明确
        && skips.length === 2 && skips.every((e) => e.round === 2)
        // 一个降级周期只发一次 persist_error
        && errors.length === 1
        // 会议不能假装成功
        && snap.status === 'ERROR' && snap.stop?.reason === 'persistence_degraded'
        && end?.blockedTurns === 2
        // 在飞 Turn 的结果进了内存账本（费用照记，不丢）
        && ledger.turns.length === 2
        && snap.persistence?.degraded === true && snap.persistence?.failures > 1
        // 仍有后续失败时，诊断信息要更新，而不是停在第一条
        && snap.persistence?.lastError !== errors[0]?.message,
      status: snap.status, stopReason: snap.stop?.reason, blockedTurns: end?.blockedTurns,
      turnStarts: starts.map((e) => e.round), upstreamDuringRound2: upstream,
      inFlightDones: dones.map((e) => e.agentId),
      blocked: skips.map((e) => ({ agentId: e.agentId, round: e.round })),
      persistErrorEvents: errors.length,
      persistence: snap.persistence,
      ledgerTurns: ledger.turns.length,
      resumedHttp: resumed.status,
    };
    await closeAll(ctx);
    return result;
  });

  /* ---------------------------------------------------------------- G2 */
  await test('G2 恢复：degraded 退出、事件补写、第 2 轮照常跑、重启后投影完整', async () => {
    const ctx = await stage('g2', PORT_RECOVER);
    const before = mock.requestCount();

    // 修好存储，再恢复会议 —— 这一次 _persist 成功，应当触发 recovered
    ctx.store.broken = false;
    const resumed = await api(ctx.port, 'POST', `/api/meetings/${ctx.id}/meeting/resume`);
    const ok = await waitFor(async () => {
      const st = (await snapOf(ctx.port, ctx.id))?.status;
      return st === 'COMPLETED' || st === 'ERROR';
    }, 20000);
    await sleep(150);

    const snap = await snapOf(ctx.port, ctx.id);
    const ledger = (await api(ctx.port, 'GET', `/api/meetings/${ctx.id}/ledger`)).body;
    const upstream = mock.requestCount() - before;
    const evs = ctx.stream.events;
    const starts = evs.filter((e) => e.type === 'turn_start');
    const errors = evs.filter((e) => e.type === 'persist_error');
    const recovered = evs.filter((e) => e.type === 'persist_recovered');

    // 库里的事件必须连续：降级期间的 delta 在恢复时被补写回来了
    const stored = ctx.inner.eventsSince(ctx.id, 0).map((e) => e.seq);
    const gaps = [];
    for (let s = 1; s <= (stored.at(-1) ?? 0); s++) if (!stored.includes(s)) gaps.push(s);

    const recoveredId = ctx.id;
    const port = ctx.port;
    await closeAll(ctx);

    // 用同一份库重启：投影必须完整（补写生效），否则会出现永久 incomplete
    const inner2 = createStore({ kind: 'sqlite', file: ctx.file });
    const s2 = createServer({ env: { MOCK_BASE_URL: mock.url, ROUNDTABLE_DB: ctx.file }, models, store: inner2, storeKind: 'sqlite' });
    await new Promise((r) => s2.server.listen(port, '127.0.0.1', r));
    const snapAfter = await snapOf(port, recoveredId);
    s2.server.closeAllConnections?.();
    await s2.close();

    return {
      pass: ok && resumed.status === 200
        // 降级明面退出，且诊断信息保留
        && snap.persistence?.degraded === false && snap.persistence?.recoveredAt != null
        && snap.persistence?.episodes === 1 && snap.persistence?.failures > 0
        // 一错一恢复，各一次
        && errors.length === 1 && recovered.length === 1
        && recovered[0].repairedEvents > 0
        // 恢复后第 2 轮照常跑（2 个新请求），整场 4 条 turn
        && upstream === 2 && starts.length === 4 && ledger.turns.length === 4
        && snap.status === 'COMPLETED' && snap.stop == null
        // 事件表连续，且重启后投影完整
        && gaps.length === 0
        && snapAfter.projection?.complete === true
        && snapAfter.seq === stored.at(-1),
      status: snap.status,
      persistence: snap.persistence,
      persistErrorEvents: errors.length,
      persistRecoveredEvents: recovered.length,
      repairedEvents: recovered[0]?.repairedEvents ?? null,
      upstreamAfterRecovery: upstream,
      turnStarts: starts.map((e) => e.round),
      ledgerTurns: ledger.turns.length,
      storedEvents: stored.length, gaps,
      afterRestart: { status: snapAfter.status, seq: snapAfter.seq, projection: snapAfter.projection },
      resumedHttp: resumed.status,
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-degrade.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-degrade',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-degrade.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
