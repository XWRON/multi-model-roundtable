// 终审复审 P2 · persist_recovered 的发出时序与在飞 Turn 的恢复一致性
//
// 复审要求：只有在「探测写成功 → 差集补写 → 事务提交 → 回读校验无缺口 → 重投影仍 complete」
// 全部成立后，才允许发 persist_recovered；补写失败不得提前降 degraded 或宣告恢复。
//
// 测法不是读源码声明，而是在**收到 persist_recovered 的那一帧**立刻回读数据库，
// 看它到底是「先补完再宣告」，还是「先宣告再慢慢补」：
//
//   O1 时序：收到 persist_recovered 时，事件表 1..seq 已无缺口、重投影 complete、verified 一致
//   O2 补写失败：保持 degraded、recoveredAt 仍为 null、不发 persist_recovered；修好后仍能恢复
//   O3 恢复后重启：projection.complete 仍为 true，seq == 库内最大事件 seq
//   O4 在飞 Turn 崩溃：不伪造 agent_done；agent=aborted；usage/cost 保持 null；账本补出 aborted
//   O5 健康态持久化：收到 persist_recovered 时库里已是 degraded=false + recoveredAt
//   O6 健康态写失败：不宣告恢复，内存与库都仍是 degraded=true
//   O7 原子性：会议行 + 快照单事务；快照写失败必须把会议行一起回滚
//   O8 引擎路径：健康态写失败时库内无 torn state（会议行 seq/status 与快照一致）
//
// 用法：node tests/v111-recover-order.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';
import { createStore } from '../src/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8865;
const BASE_PORT = 8866;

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

/** 持续收集 SSE 帧，供「事件到达那一刻」做同步检查 */
function sseCollector(port, p) {
  const frames = [];
  let buf = '';
  const rq = http.get({ hostname: '127.0.0.1', port, path: p, agent: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!d) continue;
        try { frames.push(JSON.parse(d.slice(5).trim())); } catch { /* 心跳 */ }
      }
    });
  });
  rq.on('error', () => {});
  return { frames, stop: () => rq.destroy() };
}

/** 让真实 store 按需失败：不是 mock 掉存储，而是让它的写方法抛错 */
function breaker(store) {
  const orig = {
    saveMeeting: store.saveMeeting.bind(store),
    appendEvent: store.appendEvent.bind(store),
    appendEvents: store.appendEvents.bind(store),
    saveSnapshot: store.saveSnapshot.bind(store),
    saveLedger: store.saveLedger.bind(store),
    saveTurns: store.saveTurns.bind(store),
    saveHealth: store.saveHealth.bind(store),
  };
  store.__broken = false;
  store.__repairBroken = false;
  store.__healthBroken = false;
  for (const k of ['saveMeeting', 'appendEvent', 'saveLedger', 'saveTurns']) {
    store[k] = (...a) => {
      if (store.__broken) throw new Error(`injected ${k} failure`);
      return orig[k](...a);
    };
  }
  store.saveSnapshot = (meetingId, snap) => {
    if (store.__broken) throw new Error('injected saveSnapshot failure');
    return orig.saveSnapshot(meetingId, snap);
  };
  // 健康状态提交走 store.saveHealth（单事务写会议行 + 快照）。
  // __healthBroken 不在调用前抛——那等于「一条都没写」，测不出 torn state。
  // 改成把快照换成循环引用：序列化在**事务内第二条语句**处失败，会议行已经写了，
  // 于是只有真的 ROLLBACK 才能让两份都回到旧值。
  store.saveHealth = (rec, snap) => {
    if (store.__broken) throw new Error('injected saveHealth failure');
    if (store.__healthBroken && snap?.persistence?.degraded === false) {
      const bad = { ...snap };
      bad.self = bad;
      try {
        return orig.saveHealth(rec, bad);
      } catch (e) {
        throw new Error(`injected health persist failure: ${e.message}`);
      }
    }
    return orig.saveHealth(rec, snap);
  };
  store.appendEvents = (...a) => {
    if (store.__repairBroken) throw new Error('injected appendEvents failure');
    return orig.appendEvents(...a);
  };
  return store;
}

async function boot(dbFile, port, models) {
  const s = createServer({
    env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, ROUNDTABLE_DB: dbFile },
    models, storeKind: 'sqlite',
  });
  await new Promise((r) => s.server.listen(port, '127.0.0.1', r));
  return s;
}

async function shutdown(s) {
  s.server.closeAllConnections?.();
  await s.close();
}

async function waitEnd(port, id, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(40);
  }
  return null;
}

/** 等到某个事件出现（或超时），返回该事件与「出现时刻」的库状态 */
async function waitForEvent(frames, type, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ev = frames.find((f) => f.type === type);
    if (ev) return ev;
    await sleep(15);
  }
  return null;
}

const gapsIn = (storedSeqList, upto) => {
  const have = new Set(storedSeqList);
  const gaps = [];
  for (let s = 1; s <= upto; s += 1) if (!have.has(s)) gaps.push(s);
  return gaps;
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
  const dir = path.join(ROOT, '.tmp', `v111-order-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  let portSeq = 0;
  const port = () => BASE_PORT + (portSeq++);

  /* ================================================================ O1 */
  await test('O1 时序：收到 persist_recovered 的那一刻，事件表已无缺口且重投影 complete', async () => {
    const dbFile = path.join(dir, 'o1.db');
    const p = port();
    const s = await boot(dbFile, p, models);
    breaker(s.store);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'O1 时序', participantIds: ['mockA', 'mockB'], maxRounds: 2 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    // 先连上再制造故障：这样 persist_error 与 persist_recovered 的先后顺序也能被看到
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(120);                       // 让第一轮真的跑起来

    // 制造降级：把存储打断，再用一次 display/hold 触发写
    s.store.__broken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    const degradedSnap = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    // 再让它继续产出一些「只进内存」的事件
    await sleep(400);

    // 修好存储：下一次 _persist 会进入「恢复候选」
    s.store.__broken = false;
    await api(p, 'POST', `/api/meetings/${id}/display/release`);

    const recovered = await waitForEvent(collector.frames, 'persist_recovered');
    // 关键：这一行必须紧跟在「收到事件」之后，不能等会议结束
    const atArrival = (() => {
      const stored = s.store.eventsSince(id, 0);
      const row = s.store.loadMeeting(id);
      return { stored, seqAtDb: row?.seq ?? 0, gaps: gapsIn(stored.map((e) => e.seq), row?.seq ?? 0) };
    })();
    // 「水位」以事件表最大 seq 为准：会议行的 seq 由 _persist 写，可能落后于事件本身
    const dbWatermark = atArrival.stored.length ? Math.max(...atArrival.stored.map((e) => e.seq)) : 0;
    collector.stop();

    const afterSnap = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    await waitEnd(p, id);
    await shutdown(s);

    const seqAtRecovery = recovered?.seq ?? -1;
    return {
      pass: Boolean(recovered)
        && degradedSnap?.persistence?.degraded === true
        && collector.frames.filter((f) => f.type === 'persist_error').length === 1
        && recovered.repairedEvents > 0
        && recovered.verified?.complete === true
        // persist_recovered 自身也占一个 seq，所以校验点是它前一条
        && recovered.verified?.appliedSeq === seqAtRecovery - 1
        // 到达时库里的水位不得落后于恢复点（可以因为并发事件更靠前）
        && dbWatermark >= seqAtRecovery
        // 事件到达时库里的历史已经连续——不是「先宣告、后补写」
        && atArrival.gaps.length === 0
        && atArrival.stored.length >= seqAtRecovery
        && afterSnap?.persistence?.degraded === false
        && afterSnap?.persistence?.recoveredAt != null
        && afterSnap?.persistence?.episodes === 1,
      degradedBefore: degradedSnap?.persistence?.degraded,
      persistErrorCount: collector.frames.filter((f) => f.type === 'persist_error').length,
      recoveredEvent: recovered ? {
        seq: recovered.seq, repairedEvents: recovered.repairedEvents,
        fromSeq: recovered.fromSeq, verified: recovered.verified,
      } : null,
      gapsAtEventArrival: atArrival.gaps,
      storedAtArrival: atArrival.stored.length,
      dbWatermark, meetingRowSeq: atArrival.seqAtDb,
      persistenceAfter: afterSnap?.persistence,
    };
  });

  /* ================================================================ O2 */
  await test('O2 补写失败：保持 degraded、recoveredAt 为 null、不发 persist_recovered；修好后仍能恢复', async () => {
    const dbFile = path.join(dir, 'o2.db');
    const p = port();
    const s = await boot(dbFile, p, models);
    breaker(s.store);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'O2 补写失败', participantIds: ['mockB'], maxRounds: 1 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    // mockB 单轮 ≈ 1430ms：把窗口都压在「同一轮之内」，避免降级跨轮触发 blockedTurns
    await sleep(150);

    s.store.__broken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(250);
    const failsBefore = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body?.persistence?.failures;

    // 探测写能过，但补写事务必失败：这正是「不许提前宣告恢复」的场景
    s.store.__broken = false;
    s.store.__repairBroken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(400);

    const stuck = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const recoveredDuringFailure = collector.frames.filter((f) => f.type === 'persist_recovered').length;

    // 修好补写：下一次写成功应该真正恢复（用 hold 触发，release 在已释放时不会写库）
    s.store.__repairBroken = false;
    const stillRunning = stuck?.status === 'PAUSED' || stuck?.status === 'DISCUSSING';
    if (stillRunning) {
      await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    }
    const recoveredLater = await waitForEvent(collector.frames, 'persist_recovered');
    const ok = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    collector.stop();
    await waitEnd(p, id);
    await shutdown(s);

    return {
      pass: stuck?.persistence?.degraded === true
        && stuck?.persistence?.recoveredAt === null
        && recoveredDuringFailure === 0
        && /appendEvents/.test(stuck?.persistence?.lastError ?? '')
        && stuck?.persistence?.failures > failsBefore
        && Boolean(recoveredLater)
        && ok?.persistence?.degraded === false,
      failuresBefore: failsBefore,
      stuckPersistence: stuck?.persistence,
      recoveredDuringFailure,
      stillRunningWhenRetried: stillRunning,
      recoveredLater: Boolean(recoveredLater),
      finalPersistence: ok?.persistence,
    };
  });

  /* ================================================================ O3 */
  await test('O3 恢复后重启：projection.complete 仍为 true，seq == 库内最大事件 seq', async () => {
    const dbFile = path.join(dir, 'o3.db');
    const p1 = port();
    const s1 = await boot(dbFile, p1, models);
    breaker(s1.store);

    const c = await api(p1, 'POST', '/api/meetings', { topic: 'O3 重启校验', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
    const id = c.body.meetingId;
    await api(p1, 'POST', `/api/meetings/${id}/start`);
    await sleep(150);
    s1.store.__broken = true;
    await api(p1, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(350);
    s1.store.__broken = false;
    await api(p1, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(300);
    const beforeClose = (await api(p1, 'GET', `/api/meetings/${id}/snapshot`)).body;
    await waitEnd(p1, id);
    // 必须等会议真的结束再取水位，否则测的是「中途某一刻」而不是「最终一致」
    const storedMax = s1.store.eventsSince(id, 0).at(-1)?.seq ?? 0;
    const finalSeqBeforeRestart = s1.store.loadMeeting(id)?.seq ?? 0;
    await shutdown(s1);

    const p2 = port();
    const s2 = await boot(dbFile, p2, models);
    const after = (await api(p2, 'GET', `/api/meetings/${id}/snapshot`)).body;
    await shutdown(s2);

    return {
      pass: beforeClose?.persistence?.degraded === false
        && beforeClose?.persistence?.recoveredAt != null
        && after?.projection?.complete === true
        && after?.projection?.missingSeqs?.length === 0
        && after?.seq === storedMax
        && after?.seq === finalSeqBeforeRestart
        && after?.projection?.appliedSeq === after?.seq,
      storedMax, finalSeqBeforeRestart, seqAfterRestart: after?.seq,
      projection: after?.projection, persistence: after?.persistence,
    };
  });

  /* ================================================================ O4 */
  await test('O4 在飞 Turn 崩溃：不伪造 agent_done、agent=aborted、usage/cost 为 null、账本补出 aborted', async () => {
    const crashDir = path.join(dir, 'o4');
    fs.mkdirSync(crashDir, { recursive: true });
    const dbFile = path.join(crashDir, 'crash.db');
    const runPort = port();
    const servePort = port();

    const run = spawn(process.execPath, [path.join(HERE, 'fixtures', 'crash-child.mjs'), 'run', dbFile, String(runPort)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const meetingId = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child A 超时')), 20000);
      let buf = '';
      run.stdout.setEncoding('utf8');
      run.stdout.on('data', (d) => {
        buf += d;
        const m = buf.match(/READY (\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      run.on('exit', () => { clearTimeout(timer); reject(new Error('child A 提前退出')); });
    });
    await sleep(200);                       // 两个参与者都在飞（mock-a 352ms / mock-b-slow 1430ms）
    run.kill('SIGKILL');
    await new Promise((r) => run.on('exit', r));

    // 用同一份库重新起进程，读快照/账本并退出
    const serve = spawn(process.execPath, [path.join(HERE, 'fixtures', 'crash-child.mjs'), 'serve', dbFile, String(servePort), meetingId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let sOut = '';
    let sErr = '';
    serve.stdout.setEncoding('utf8');
    serve.stderr.setEncoding('utf8');
    serve.stdout.on('data', (d) => { sOut += d; });
    serve.stderr.on('data', (d) => { sErr += d; });
    const served = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child B 超时：${sErr.slice(-300)}`)), 20000);
      serve.on('exit', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(sOut.trim().split('\n').filter((l) => l.startsWith('{')).pop())); }
        catch { reject(new Error(`child B 输出无法解析：${sOut.slice(0, 300)}`)); }
      });
    });

    // 事件流单独从库里读：断言「没有伪造 agent_done」
    const probe = createStore({ kind: 'sqlite', file: dbFile });
    const events = probe.eventsSince(meetingId, 0);
    probe.close();
    fs.rmSync(crashDir, { recursive: true, force: true });

    const snap = served.snapshot ?? {};
    const ledgerTurns = served.ledger?.turns ?? [];
    const turnStarts = (served.replay?.turnStartIds ?? []);
    const agentDone = events.filter((e) => e.type === 'agent_done');
    const agentAborted = events.filter((e) => e.type === 'agent_aborted');
    const agents = snap.agents ?? [];
    const noFabricatedDone = agentDone.length === 0;
    const allAborted = agents.length > 0 && agents.every((a) => a.status === 'aborted');
    const costKeptUnknown = agents.every((a) => a.cost === null && a.usage === null);
    const ledgerAborted = ledgerTurns.length === turnStarts.length
      && ledgerTurns.every((t) => t.status === 'aborted' && t.cost === null && t.usage === null);
    const turnIdCovers = turnStarts.every((id2) => ledgerTurns.some((t) => t.turnId === id2));

    return {
      pass: noFabricatedDone && allAborted && costKeptUnknown && ledgerAborted && turnIdCovers
        && snap.projection?.complete === true
        && snap.projection?.mergedTurns === turnStarts.length
        && snap.status === 'ERROR' && snap.stop?.reason === 'process_restart',
      agentDoneEvents: agentDone.length,
      agentAbortedEvents: agentAborted.length,
      agents: agents.map((a) => ({ id: a.id, status: a.status, cost: a.cost, usage: a.usage })),
      ledgerTurns: ledgerTurns.map((t) => ({ turnId: t.turnId, agentId: t.agentId, status: t.status, cost: t.cost })),
      turnStarts, projection: snap.projection,
    };
  });


  /* ================================================================ O5 */
  await test('O5 健康状态持久化：收到 persist_recovered 时库里已是 degraded=false + recoveredAt，重启后仍为 false，且不重发', async () => {
    const dbFile = path.join(dir, 'o5.db');
    const p1 = port();
    const s1 = await boot(dbFile, p1, models);
    breaker(s1.store);

    const c = await api(p1, 'POST', '/api/meetings', { topic: 'O5 健康持久化', participantIds: ['mockB'], maxRounds: 1 });
    const id = c.body.meetingId;
    await api(p1, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p1, `/api/meetings/${id}/events`);
    await sleep(150);

    s1.store.__broken = true;
    await api(p1, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(250);
    s1.store.__broken = false;
    await api(p1, 'POST', `/api/meetings/${id}/display/release`);

    const recovered = await waitForEvent(collector.frames, 'persist_recovered');
    // ① 收到事件的那一刻，直接读库里的快照（不是内存）
    const persistedAtArrival = s1.store.loadSnapshot(id);
    collector.stop();
    await waitEnd(p1, id);
    const recoveredCountInDb = s1.store.eventsSince(id, 0).filter((e) => e.type === 'persist_recovered').length;
    const persistedAfterEnd = s1.store.loadSnapshot(id);
    await shutdown(s1);

    // ② 重启：库里的健康状态不得被翻回 true，也不得新增一条 persist_recovered
    const p2 = port();
    const s2 = await boot(dbFile, p2, models);
    const snapAfterRestart = (await api(p2, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const persistedAfterRestart = s2.store.loadSnapshot(id);
    const recoveredCountAfterRestart = s2.store.eventsSince(id, 0).filter((e) => e.type === 'persist_recovered').length;
    await shutdown(s2);

    const atArrival = persistedAtArrival?.persistence ?? {};
    return {
      pass: Boolean(recovered)
        // ③ 健康状态在宣告前已落库
        && atArrival.degraded === false
        && typeof atArrival.recoveredAt === 'number'
        && persistedAfterEnd?.persistence?.degraded === false
        // ④ 重启后仍为 false（读库，不读内存）
        && persistedAfterRestart?.persistence?.degraded === false
        && snapAfterRestart?.persistence?.degraded === false
        // ⑤ 不重复发出
        && recoveredCountInDb === 1
        && recoveredCountAfterRestart === 1
        && collector.frames.filter((f) => f.type === 'persist_recovered').length === 1,
      persistedAtEventArrival: atArrival,
      persistedAfterEnd: persistedAfterEnd?.persistence ?? null,
      persistedAfterRestart: persistedAfterRestart?.persistence ?? null,
      apiPersistenceAfterRestart: snapAfterRestart?.persistence ?? null,
      recoveredEvents: { inDb: recoveredCountInDb, afterRestart: recoveredCountAfterRestart },
      note: '重启后 API 的 persistence.recoveredAt 会归零（健康状态是「本进程」的诊断），但库里的 degraded=false 必须保留',
    };
  });

  /* ================================================================ O6 */
  await test('O6 健康状态持久化失败：不得宣布恢复（不发 persist_recovered、库里仍 degraded=true）', async () => {
    const dbFile = path.join(dir, 'o6.db');
    const p = port();
    const s = await boot(dbFile, p, models);
    breaker(s.store);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'O6 健康写入失败', participantIds: ['mockB'], maxRounds: 1 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(150);

    s.store.__broken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(250);
    const failsBefore = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body?.persistence?.failures;

    // 探测写能过；补写能过；但「健康状态提交」必失败
    s.store.__broken = false;
    s.store.__healthBroken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(500);

    const stuck = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const persistedStuck = s.store.loadSnapshot(id);
    const announced = collector.frames.filter((f) => f.type === 'persist_recovered').length;

    // 修好后再触发一次写：应当能真正恢复
    s.store.__healthBroken = false;
    const stillRunning = stuck?.status === 'PAUSED' || stuck?.status === 'DISCUSSING';
    if (stillRunning) await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    const recoveredLater = await waitForEvent(collector.frames, 'persist_recovered');
    const ok = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    collector.stop();
    await waitEnd(p, id);
    await shutdown(s);

    return {
      pass: stuck?.persistence?.degraded === true
        && stuck?.persistence?.recoveredAt === null
        && announced === 0
        && /health persist/.test(stuck?.persistence?.lastError ?? '')
        && stuck?.persistence?.failures > failsBefore
        // 库里也不得出现 degraded=false：宣告与落库都不能提前
        && persistedStuck?.persistence?.degraded === true
        && Boolean(recoveredLater)
        && ok?.persistence?.degraded === false,
      announcedBeforeFix: announced,
      memoryPersistence: stuck?.persistence,
      persistedSnapshotPersistence: persistedStuck?.persistence ?? null,
      recoveredLater: Boolean(recoveredLater),
      finalPersistence: ok?.persistence,
      stillRunningWhenRetried: stillRunning,
    };
  });

  /* ================================================================ O7 */
  await test('O7 健康状态双写原子性：快照写失败必须把会议行一起回滚，不留 torn state', async () => {
    const dbFile = path.join(dir, 'o7.db');
    const p = port();
    const s = await boot(dbFile, p, models);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'O7 原子性', participantIds: ['mockB'], maxRounds: 1 });
    const id = c.body.meetingId;

    // 直接对真实 SqliteStore 施压：会议行先写，快照因不可序列化而失败
    const rec0 = s.store.loadMeeting(id);
    const snap0 = s.store.loadSnapshot(id);

    const tampered = { ...rec0, topic: 'O7 被篡改', status: 'ERROR', seq: 424242 };
    const bad = { ...snap0, persistence: { ...(snap0?.persistence ?? {}), degraded: false, recoveredAt: 1 } };
    bad.self = bad;                        // 循环引用：JSON.stringify 在事务内抛

    let threw = null;
    try { s.store.saveHealth(tampered, bad); } catch (e) { threw = String(e.message || e); }

    const recAfterFail = s.store.loadMeeting(id);
    const snapAfterFail = s.store.loadSnapshot(id);

    // 再写一次合法的：两份必须同时变成新值（证明成功路径也是"一起可见"）
    const good = { ...snap0, persistence: { ...(snap0?.persistence ?? {}), degraded: false, recoveredAt: 7 } };
    s.store.saveHealth({ ...rec0, status: 'ERROR', seq: 7 }, good);
    const recAfterOk = s.store.loadMeeting(id);
    const snapAfterOk = s.store.loadSnapshot(id);
    await shutdown(s);

    return {
      pass: /circular|stringify|convert/i.test(threw ?? '')
        // 失败路径：会议行没被留在"已改"的状态（说明事务回滚了第一条语句）
        && recAfterFail.topic === rec0.topic
        && recAfterFail.status === rec0.status
        && recAfterFail.seq === rec0.seq
        && JSON.stringify(snapAfterFail) === JSON.stringify(snap0)
        // 成功路径：两份同时更新
        && recAfterOk.status === 'ERROR' && recAfterOk.seq === 7
        && snapAfterOk?.persistence?.degraded === false
        && snapAfterOk?.persistence?.recoveredAt === 7,
      threw,
      meetingRowAfterFailure: { topic: recAfterFail.topic, status: recAfterFail.status, seq: recAfterFail.seq },
      meetingRowAfterSuccess: { status: recAfterOk.status, seq: recAfterOk.seq },
      snapshotPersistenceAfterFailure: snapAfterFail?.persistence ?? null,
      snapshotPersistenceAfterSuccess: snapAfterOk?.persistence ?? null,
      snapshotUnchangedOnFailure: JSON.stringify(snapAfterFail) === JSON.stringify(snap0),
    };
  });

  /* ================================================================ O8 */
  await test('O8 引擎路径：健康状态写失败时不宣告恢复，库里会议行与快照仍一致（未被撕裂）', async () => {
    const dbFile = path.join(dir, 'o8.db');
    const p = port();
    const s = await boot(dbFile, p, models);
    breaker(s.store);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'O8 撕裂防护', participantIds: ['mockA', 'mockB'], maxRounds: 3 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(120);

    s.store.__broken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(220);
    const failsBefore = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body?.persistence?.failures;

    // 探测写能过、补写能过，只有"健康状态提交"会失败
    s.store.__broken = false;
    s.store.__healthBroken = true;
    await api(p, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(400);

    const stuck = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const rowStuck = s.store.loadMeeting(id);
    const snapStuck = s.store.loadSnapshot(id);
    const announced = collector.frames.filter((f) => f.type === 'persist_recovered').length;

    // 修好健康写入：后续任一次成功写都应完成恢复
    s.store.__healthBroken = false;
    let recoveredLater = await waitForEvent(collector.frames, 'persist_recovered', 3000);
    if (!recoveredLater) {
      await api(p, 'POST', `/api/meetings/${id}/display/hold`);
      recoveredLater = await waitForEvent(collector.frames, 'persist_recovered', 3000);
    }
    const ok = (await api(p, 'GET', `/api/meetings/${id}/snapshot`)).body;
    collector.stop();
    await waitEnd(p, id);
    const rowFinal = s.store.loadMeeting(id);
    const snapFinal = s.store.loadSnapshot(id);
    await shutdown(s);

    return {
      pass: stuck?.persistence?.degraded === true
        && stuck?.persistence?.recoveredAt === null
        && announced === 0
        && /health persist/.test(stuck?.persistence?.lastError ?? '')
        && stuck?.persistence?.failures > failsBefore
        // 内存与库都还没恢复
        && snapStuck?.persistence?.degraded === true
        // 钉住 torn state：会议行与快照是同一份状态（seq / status 一致）
        && rowStuck?.seq === snapStuck?.seq
        && rowStuck?.status === snapStuck?.status
        && Boolean(recoveredLater)
        && ok?.persistence?.degraded === false
        && snapFinal?.persistence?.degraded === false
        && rowFinal?.seq === snapFinal?.seq
        && rowFinal?.status === snapFinal?.status,
      announcedBeforeFix: announced,
      failuresBefore: failsBefore,
      memoryPersistence: stuck?.persistence,
      persistedSnapshotPersistence: snapStuck?.persistence ?? null,
      consistencyAtFailure: {
        rowSeq: rowStuck?.seq, snapshotSeq: snapStuck?.seq,
        rowStatus: rowStuck?.status, snapshotStatus: snapStuck?.status,
        equal: rowStuck?.seq === snapStuck?.seq && rowStuck?.status === snapStuck?.status,
      },
      recoveredLater: Boolean(recoveredLater),
      finalPersistence: ok?.persistence,
      consistencyAtEnd: {
        rowSeq: rowFinal?.seq, snapshotSeq: snapFinal?.seq,
        equal: rowFinal?.seq === snapFinal?.seq && rowFinal?.status === snapFinal?.status,
      },
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-recover-order.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-recover-order',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-recover-order.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
