// persistence 的重启生命周期（终审决策第 7 条）
//
// 需要回答的问题：degraded / failures / episodes / blockedTurns / recoveredAt 这几个字段，
// 重启后是否继续累计？
//
// 源码事实：`recover()` 第一件事就是 `mt.persistence = freshPersistence()`（全零 + verified 见 meeting.mjs），
// 也就是说 **persistence 是「本进程」的诊断，不是跨重启的累计账本**。
// 这不是实现偷懒，而是刻意的：计数器描述的是「这个进程里存储坏了多久」，
// 跨进程累加会把「上次运行坏过」与「这次运行正坏着」混成一件事。
//
// 由此推出一条前端必须遵守的规则：**受损与否看 projection / status / stop.reason，不看 persistence.degraded**。
// L2 就是这条规则的证据：一个崩溃前明明处于降级、库里也还写着 degraded=true 的会议，
// 重启后 API 报的是 degraded=false / failures=0 —— 只看它就会把「受损会议」当成健康会议。
//
//   L1 恢复后重启：API 计数器归零，库里的 failures / recoveredAt 保留
//   L2 未恢复就重启：API 计数器同样归零（不能用来判断受损），受损由 status=ERROR + stop.reason 表达
//   L3 blockedTurns 不跨重启累计：历史值只留在事件流（meeting_end.blockedTurns）里
//
// 用法：node tests/v111-restart-lifecycle.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8885;
const BASE_PORT = 8886;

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

const snapOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;

/** 只让写失败，读照旧 */
function breaker(store) {
  const orig = {
    saveMeeting: store.saveMeeting.bind(store),
    saveLedger: store.saveLedger.bind(store),
    saveTurns: store.saveTurns.bind(store),
    saveSnapshot: store.saveSnapshot.bind(store),
    appendEvent: store.appendEvent.bind(store),
    appendEvents: store.appendEvents.bind(store),
    saveHealth: store.saveHealth.bind(store),
  };
  store.__broken = false;
  store.__repairBroken = false;
  for (const k of ['saveMeeting', 'saveLedger', 'saveTurns', 'saveHealth']) {
    store[k] = (...a) => {
      if (store.__broken) throw new Error(`injected ${k} failure`);
      return orig[k](...a);
    };
  }
  store.saveSnapshot = (meetingId, snap) => {
    if (store.__broken) throw new Error('injected saveSnapshot failure');
    return orig.saveSnapshot(meetingId, snap);
  };
  store.appendEvent = (meetingId, ev) => {
    if (store.__broken) throw new Error('injected appendEvent failure');
    return orig.appendEvent(meetingId, ev);
  };
  // 只让「补写缺口」失败：探测写能过 → 快照会带着 degraded=true 落盘，
  // 但恢复在校验/补写这一步失败 → 保持降级。用来构造「库说坏着、内存也坏着」的现场。
  store.appendEvents = (meetingId, list) => {
    if (store.__repairBroken) throw new Error('injected appendEvents failure');
    return orig.appendEvents(meetingId, list);
  };
  return store;
}

async function waitEnd(port, id, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await snapOf(port, id);
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(40);
  }
  return null;
}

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

const COUNTERS = ['failures', 'episodes', 'blockedTurns'];

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const dir = path.join(ROOT, '.tmp', `v111-lifecycle-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  let portSeq = 0;
  const port = () => BASE_PORT + (portSeq++);

  /* ================================================================= L1 */
  await test('L1 恢复后重启：API 计数器归零，库里的 failures / recoveredAt 保留，projection 仍 complete', async () => {
    const dbFile = path.join(dir, 'l1.db');
    const p1 = port();
    const s1 = await boot(dbFile, p1, models);
    breaker(s1.store);

    const c = await api(p1, 'POST', '/api/meetings', { topic: 'L1 恢复后重启', participantIds: ['mockB'], maxRounds: 1 });
    const id = c.body.meetingId;
    await api(p1, 'POST', `/api/meetings/${id}/start`);
    await sleep(180);

    s1.store.__broken = true;
    await api(p1, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(320);
    const degraded = await snapOf(p1, id);

    s1.store.__broken = false;
    await api(p1, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(300);
    const recovered = await snapOf(p1, id);
    const dbBeforeRestart = s1.store.loadSnapshot(id);
    await waitEnd(p1, id);
    await shutdown(s1);

    const p2 = port();
    const s2 = await boot(dbFile, p2, models);
    const after = await snapOf(p2, id);
    const dbAfter = s2.store.loadSnapshot(id);
    await shutdown(s2);

    const a = after?.persistence ?? {};
    const dbB = dbBeforeRestart?.persistence ?? {};
    const dbA = dbAfter?.persistence ?? {};
    return {
      pass: degraded?.persistence?.degraded === true
        && degraded?.persistence?.episodes === 1
        && recovered?.persistence?.degraded === false
        && typeof recovered?.persistence?.recoveredAt === 'number'
        // 重启后 API 是「本进程」的全新计数
        && a.degraded === false
        && a.failures === 0
        && a.episodes === 0
        && a.blockedTurns === 0
        && a.recoveredAt === null
        // 库里的历史仍在（健康状态本身跨重启保留）
        && dbB.degraded === false
        && dbB.failures > 0
        && typeof dbB.recoveredAt === 'number'
        && dbA.degraded === false
        && dbA.failures === dbB.failures
        && dbA.recoveredAt === dbB.recoveredAt
        // 健康状态保留的直接后果：重启后投影仍然完整
        && after?.projection?.complete === true
        && after?.projection?.appliedSeq === after?.seq,
      inProcess: { degraded: degraded?.persistence, recovered: recovered?.persistence },
      apiAfterRestart: a,
      dbBeforeRestart: dbB,
      dbAfterRestart: dbA,
      projection: after?.projection,
    };
  });

  /* ================================================================= L2 */
  await test('L2 未恢复就重启：API 计数器归零（不能用来判断受损），库里的 degraded=true 才是那次的记录', async () => {
    const dbFile = path.join(dir, 'l2.db');
    const p1 = port();
    const s1 = await boot(dbFile, p1, models);
    breaker(s1.store);

    const c = await api(p1, 'POST', '/api/meetings', { topic: 'L2 带伤重启', participantIds: ['mockB'], maxRounds: 2 });
    const id = c.body.meetingId;
    await api(p1, 'POST', `/api/meetings/${id}/start`);
    await sleep(180);

    // ① 先真的坏掉：什么也写不进去
    s1.store.__broken = true;
    await api(p1, 'POST', `/api/meetings/${id}/display/hold`);
    await sleep(260);
    const degraded = await snapOf(p1, id);

    // ② 让业务写恢复、只让「补写缺口」失败：快照会带着 degraded=true 落盘，
    //    但恢复流程在校验/补写处失败 → 仍然保持降级。这才是「库说坏着」的现场。
    s1.store.__broken = false;
    s1.store.__repairBroken = true;
    await api(p1, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(320);
    const stuck = await snapOf(p1, id);
    const dbWhileDegraded = s1.store.loadSnapshot(id);
    const statusBefore = stuck?.status;

    // ③ 不修补写，直接停机（模拟「还没恢复就被重启」）
    await shutdown(s1);

    const p2 = port();
    const s2 = await boot(dbFile, p2, models);
    const after = await snapOf(p2, id);
    const dbAfter = s2.store.loadSnapshot(id);
    const events = s2.store.eventsSince(id, 0);
    const endEvent = events.filter((e) => e.type === 'meeting_end').at(-1) ?? null;
    await shutdown(s2);

    const a = after?.persistence ?? {};
    const dbA = dbAfter?.persistence ?? {};
    return {
      pass: degraded?.persistence?.degraded === true
        && stuck?.persistence?.degraded === true
        && stuck?.persistence?.recoveredAt === null
        // 库里的快照确实写着 degraded=true（内存与库此刻一致地坏着）
        && dbWhileDegraded?.persistence?.degraded === true
        // 重启后 API 报的是「这个进程一切正常」，计数器全零
        && a.degraded === false
        && COUNTERS.every((k) => a[k] === 0)
        && a.recoveredAt === null
        // 所以受损必须靠这三样判断：status / stop.reason / projection
        && after?.status === 'ERROR'
        && after?.stop?.reason === 'process_restart'
        // 重启前的库里确实写着 degraded=true（这是唯一还能看到「那次坏过」的地方）
        && dbWhileDegraded?.persistence?.degraded === true
        // 重启时 recover() 用 freshPersistence() 覆盖了快照：连库里的健康标记也归零。
        // 所以「事后追查」不能靠 persistence，只能靠事件流里的 persist_error / 账本 / 日志。
        && dbA.degraded === false
        && dbA.failures === 0
        // 受损仍然可被看见：投影有洞
        && after?.projection?.complete === false
        && (after?.projection?.missingSeqs?.length ?? 0) > 0
        && (after?.projection?.reasons ?? []).includes('event_gap'),
      statusBefore, inProcess: stuck?.persistence,
      apiAfterRestart: a,
      statusAfterRestart: after?.status,
      stopAfterRestart: after?.stop,
      projection: after?.projection,
      dbWhileDegraded: dbWhileDegraded?.persistence ?? null,
      dbAfterRestart: dbA,
      // 事实记录：重启收尾不补发 meeting_end（终态以快照 status/stop 为准）
      meetingEndInDb: endEvent ? { stop: endEvent.stop, blockedTurns: endEvent.blockedTurns } : null,
    };
  });

  /* ================================================================= L3 */
  await test('L3 blockedTurns 只属于本进程：结束时会话仍降级则连事件流都没有它，重启后归零', async () => {
    const dbFile = path.join(dir, 'l3.db');
    const p1 = port();
    const s1 = await boot(dbFile, p1, models);
    breaker(s1.store);

    const c = await api(p1, 'POST', '/api/meetings', { topic: 'L3 被拒 Turn', participantIds: ['mockA', 'mockB'], maxRounds: 2 });
    const id = c.body.meetingId;
    await api(p1, 'POST', `/api/meetings/${id}/start`);
    await sleep(150);

    // ① 存储坏着 → 暂停/恢复：新 Turn 会被降级闸门拒绝（探测写失败，上游 0 次）
    s1.store.__broken = true;
    await api(p1, 'POST', `/api/meetings/${id}/meeting/pause`);
    await sleep(120);
    await api(p1, 'POST', `/api/meetings/${id}/meeting/resume`);

    // 等 blockedTurns 出现（这是内存里唯一的计数出处）
    let blocked = 0;
    for (let i = 0; i < 80; i += 1) {
      const s = await snapOf(p1, id);
      blocked = s?.persistence?.blockedTurns ?? 0;
      if (blocked > 0) break;
      await sleep(40);
    }

    // ② 修好存储并触发一次成功写 → 完成恢复（否则结束时的事件写不进库）
    s1.store.__broken = false;
    await api(p1, 'POST', `/api/meetings/${id}/display/hold`);
    await api(p1, 'POST', `/api/meetings/${id}/display/release`);
    await sleep(150);

    // ③ 用户结束：这一步的 meeting_end 会带上 blockedTurns（>0 → stop=persistence_degraded）
    await api(p1, 'POST', `/api/meetings/${id}/end`);
    await waitEnd(p1, id);

    const memoryBefore = await snapOf(p1, id);
    const inProc = s1.store.loadSnapshot(id);
    const eventsBefore = s1.store.eventsSince(id, 0);
    const endBefore = eventsBefore.filter((e) => e.type === 'meeting_end').at(-1) ?? null;
    const seqBefore = inProc?.seq ?? 0;
    await shutdown(s1);

    const p2 = port();
    const s2 = await boot(dbFile, p2, models);
    const after = await snapOf(p2, id);
    const eventsAfter = s2.store.eventsSince(id, 0);
    const endAfter = eventsAfter.filter((e) => e.type === 'meeting_end').at(-1) ?? null;
    await shutdown(s2);

    const a = after?.persistence ?? {};
    const blockedInEvent = endBefore?.blockedTurns ?? 0;
    const beforeRestart = memoryBefore;          // 关机前那一刻的内存快照
    return {
      pass: blocked > 0                             // 场景成立：确实有 Turn 被降级闸门拒绝
        // 关机前：内存里数得出来，且收尾原因写明是持久化降级
        && (beforeRestart?.persistence?.blockedTurns ?? 0) > 0
        && beforeRestart?.stop?.reason === 'persistence_degraded'
        && beforeRestart?.status === 'ERROR'
        // 重启后计数器归零（不累计），这是本条要钉死的核心
        && a.blockedTurns === 0
        && a.degraded === false
        && a.episodes === 0
        && a.failures === 0
        // 关键事实：结束时会话仍降级 → meeting_end 根本没写进库（事件流里没有它）
        && endBefore === null
        && endAfter === null
        // 但受损仍然可读：终态是 ERROR，只是原因被重启改写为 process_restart
        && after?.status === 'ERROR'
        && after?.stop?.reason === 'process_restart'
        && (after?.seq ?? 0) >= seqBefore,
      blockedTurnsInProcess: blocked,
      blockedTurnsInEvent: blockedInEvent,       // 恒为 0：终止事件没落库
      stopReasonBeforeRestart: beforeRestart?.stop?.reason ?? null,
      inProcessPersistence: beforeRestart?.persistence,
      apiAfterRestart: a,
      meetingEndInDb: { before: Boolean(endBefore), after: Boolean(endAfter) },
      seqBefore, seqAfter: after?.seq,
      statusAfterRestart: after?.status,
      projectionAfterRestart: after?.projection,
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-restart-lifecycle.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-restart-lifecycle',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-restart-lifecycle.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
