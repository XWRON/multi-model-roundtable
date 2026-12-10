// M3 主链路端到端：只用真实 HTTP 打服务端，逐段验证「建会 → 启动 → 并发 → 轮次 →
// 插话 → 暂停/恢复 → skip → 单条停止 → 结束」以及事件/快照/账本三者一致。
//
// 前面各套件是"分项"验证（每套只压一个机制）；这一套是**串起来跑**：
// 任何一环的状态泄漏或事件顺序错误，都会在这里暴露成 seq 断档或账本对不上。
//
//   M1 主链路：201 IDLE（零上游）→ 200 → 并发 skew < 500ms → 2 轮 → 插话加开 1 轮 → COMPLETED
//   M2 暂停/恢复 + skip：暂停期间不起新 Turn；恢复后第 2 轮只有未被 skip 的人发言
//   M3 单条停止 + 结束：/stop 只中止一条，另一条照常；会议继续并正常收尾
//
// 上游：本地 mock（不代表厂商验证）。
// 用法：node tests/m3-mainline.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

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
        resolve({ status: res.statusCode, body: j });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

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

async function boot(mockUrl, models) {
  const s = createServer({
    env: { MOCK_BASE_URL: mockUrl, ROUNDTABLE_DB: ':memory:' },
    models, storeKind: 'memory',
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  return s;
}

async function shutdown(s) {
  s.server.closeAllConnections?.();
  await new Promise((r) => s.server.close(r));
}

const snapOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
const ledgerOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/ledger`)).body;

async function waitFor(fn, ms = 15000, step = 30) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(step); }
  return false;
}

async function waitEnd(port, id, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await snapOf(port, id);
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(40);
  }
  return null;
}

const seqsOf = (frames) => [...new Set(frames.map((f) => f.seq))].sort((a, b) => a - b);
const contiguous = (seqs) => seqs.every((s, i) => s === i + 1);

async function test(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - t0, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - t0}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 900));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - t0, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name} -> ${e.message}`);
  }
}

async function main() {
  const mock = await startMock(0);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });

  /* ================================================================= M1 */
  await test('M1 主链路：建会(IDLE/零上游) → 启动 → 并发 → 2 轮 → 插话加轮 → COMPLETED', async () => {
    const s = await boot(mock.url, models);
    const p = s.server.address().port;

    const before = mock.requestCount();
    const c = await api(p, 'POST', '/api/meetings', { topic: 'M3 主链路', participantIds: ['mockA', 'mockB'], maxRounds: 2 });
    const afterCreate = mock.requestCount();
    const id = c.body.meetingId;
    const snap0 = await snapOf(p, id);

    const start = await api(p, 'POST', `/api/meetings/${id}/start`);
    // 从 0 回放：collector 连上之前发出的事件也要拿到，否则 seq 会从中间开始
    const col = sseCollector(p, `/api/meetings/${id}/events?lastEventId=0&mode=replay`);

    // 并发：第一轮的两次 turn_start 间隔（skew）
    await waitFor(() => col.frames.filter((f) => f.type === 'turn_start').length >= 2, 8000);
    const r1 = col.frames.filter((f) => f.type === 'turn_start' && f.round === 1);
    const skewMs = r1.length >= 2 ? Math.abs(r1[1].at - r1[0].at) : null;

    // 等第 2 轮开始，再插话（插话只在轮间被消费）
    await waitFor(() => col.frames.some((f) => f.type === 'round_start' && f.round === 2), 12000);
    const interject = await api(p, 'POST', `/api/meetings/${id}/interject`, { text: '请补一句结论' });

    const snap = await waitEnd(p, id);
    await sleep(150);
    const ledger = await ledgerOf(p, id);
    const endEvent = col.frames.filter((f) => f.type === 'meeting_end').at(-1) ?? null;
    const seqs = seqsOf(col.frames);
    col.stop();
    await shutdown(s);

    const rounds = [...new Set(col.frames.filter((f) => f.type === 'round_start').map((f) => f.round))].sort();
    const userMsg = col.frames.find((f) => f.type === 'user_message');
    const turns = ledger?.turns ?? [];
    return {
      pass: c.status === 201 && snap0?.status === 'IDLE' && snap0?.seq === 0
        && afterCreate === before                       // 建会零上游
        && start.status === 200
        && skewMs != null && skewMs < 500
        && interject.status === 200 && Boolean(userMsg)
        && snap?.status === 'COMPLETED'
        && rounds.join(',') === '1,2,3'                 // 2 轮 + 插话加 1 轮
        && turns.length === 6 && turns.every((t) => t.status === 'done' && (t.usage?.outputTokens ?? 0) > 0)
        && Boolean(endEvent) && endEvent.doneTurns === 6 && endEvent.blockedTurns === 0
        && contiguous(seqs)
        && snap?.projection?.complete !== false,
      create: { http: c.status, status: snap0?.status, seq: snap0?.seq, upstream: afterCreate - before },
      start: start.status, skewMs, rounds,
      interject: { http: interject.status, queued: interject.body?.queued ?? null },
      interjectionEvent: userMsg ? { text: userMsg.text, seq: userMsg.seq } : null,
      status: snap?.status,
      turns: turns.length, turnStatuses: [...new Set(turns.map((t) => t.status))],
      meetingEnd: endEvent ? { doneTurns: endEvent.doneTurns, abortedTurns: endEvent.abortedTurns, blockedTurns: endEvent.blockedTurns } : null,
      seqRange: [seqs[0], seqs.at(-1)], contiguous: contiguous(seqs),
      projection: snap?.projection ?? null,
    };
  });

  /* ================================================================= M2 */
  await test('M2 暂停/恢复 + skip：暂停期间不起新 Turn；恢复后第 2 轮只有未被 skip 的人发言', async () => {
    const s = await boot(mock.url, models);
    const p = s.server.address().port;

    const c = await api(p, 'POST', '/api/meetings', { topic: 'M3 暂停恢复', participantIds: ['mockA', 'mockB'], maxRounds: 3 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    // 从 0 回放：collector 连上之前发出的事件也要拿到，否则 seq 会从中间开始
    const col = sseCollector(p, `/api/meetings/${id}/events?lastEventId=0&mode=replay`);

    await waitFor(() => col.frames.filter((f) => f.type === 'turn_start' && f.round === 1).length >= 2, 8000);
    const pause = await api(p, 'POST', `/api/meetings/${id}/meeting/pause`);
    const pausedSnap = await snapOf(p, id);
    const pausedCount = col.frames.filter((f) => f.type === 'turn_start').length;

    // 等在飞 Turn 收尾（mockB 慢流），再确认暂停期间没有新 Turn
    await sleep(1900);
    const idleCount = col.frames.filter((f) => f.type === 'turn_start').length;

    const skip = await api(p, 'POST', `/api/meetings/${id}/agent/mockA/skip`);
    const resume = await api(p, 'POST', `/api/meetings/${id}/meeting/resume`);
    // 等 resumed 事件到达再取断言值：HTTP 200 与事件到达之间有一个很小的窗口
    await waitFor(() => col.frames.some((f) => f.type === 'meeting_resumed'), 5000);
    await waitFor(() => col.frames.some((f) => f.type === 'agent_skipped' && f.agentId === 'mockA'), 8000);
    const skipped = col.frames.find((f) => f.type === 'agent_skipped' && f.agentId === 'mockA');
    const pausedEvent = col.frames.find((f) => f.type === 'meeting_paused');
    const resumedEvent = col.frames.find((f) => f.type === 'meeting_resumed');

    const snap = await waitEnd(p, id);
    const ledger = await ledgerOf(p, id);
    col.stop();
    await shutdown(s);

    const round2 = (ledger?.turns ?? []).filter((t) => t.round === 2);
    return {
      pass: pause.status === 200 && pause.body?.ok === true
        && pausedSnap?.status === 'PAUSED' && Boolean(pausedEvent)
        && pausedCount === idleCount                    // 暂停后没有新 Turn
        && skip.status === 200 && skip.body?.scope === 'next_round'
        && resume.status === 200 && (resume.body?.restoredStatus ?? resumedEvent?.restoredStatus) === 'DISCUSSING'
        && skipped?.reason === 'user_skip' && skipped?.round === 2
        // 第 2 轮只有 mockB 真的跑过
        && round2.length === 1 && round2[0].agentId === 'mockB'
        && snap?.status === 'COMPLETED',
      pause: { http: pause.status, status: pausedSnap?.status, event: Boolean(pausedEvent) },
      noNewTurnWhilePaused: { atPause: pausedCount, afterSettle: idleCount },
      skip: { http: skip.status, code: skip.body?.code ?? null, round: skip.body?.round ?? null, scope: skip.body?.scope ?? null },
      skipEvent: skipped ? { agentId: skipped.agentId, round: skipped.round, reason: skipped.reason } : null,
      resume: { http: resume.status, restoredStatus: resume.body?.restoredStatus ?? resumedEvent?.restoredStatus ?? null },
      round2Turns: round2.map((t) => ({ agentId: t.agentId, status: t.status })),
      status: snap?.status,
    };
  });

  /* ================================================================= M3 */
  await test('M3 单条停止 + 结束：/stop 只中止一条，另一条照常；会议继续并正常收尾', async () => {
    const s = await boot(mock.url, models);
    const p = s.server.address().port;

    const c = await api(p, 'POST', '/api/meetings', { topic: 'M3 单条停止', participantIds: ['mockA', 'mockB'], maxRounds: 2 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    // 从 0 回放：collector 连上之前发出的事件也要拿到，否则 seq 会从中间开始
    const col = sseCollector(p, `/api/meetings/${id}/events?lastEventId=0&mode=replay`);

    await waitFor(() => col.frames.filter((f) => f.type === 'turn_start' && f.round === 1).length >= 2, 8000);
    const stop = await api(p, 'POST', `/api/meetings/${id}/stop`, { agentId: 'mockB' });
    const stopTurnId = stop.body?.turnId ?? null;

    const snap = await waitEnd(p, id);
    const ledger = await ledgerOf(p, id);
    const seqs = seqsOf(col.frames);
    col.stop();
    await shutdown(s);

    const turns = ledger?.turns ?? [];
    const r1b = turns.find((t) => t.round === 1 && t.agentId === 'mockB');
    const r1a = turns.find((t) => t.round === 1 && t.agentId === 'mockA');
    const r2 = turns.filter((t) => t.round === 2);
    return {
      pass: stop.status === 200 && /^trn_/.test(stopTurnId ?? '')
        && r1b?.status === 'aborted' && r1b?.turnId === stopTurnId
        && r1a?.status === 'done'                       // 同一轮的另一条不受影响
        && r2.length === 2 && r2.every((t) => t.status === 'done')   // 后续轮次照常
        && snap?.status === 'COMPLETED'
        && contiguous(seqs)
        && snap?.projection?.complete !== false
        // 只有那一条是 aborted，没有连带
        && turns.filter((t) => t.status === 'aborted').length === 1,
      stop: { http: stop.status, turnId: stopTurnId },
      round1: { mockA: r1a?.status ?? null, mockB: r1b?.status ?? null, mockB_turnId: r1b?.turnId ?? null },
      round2: r2.map((t) => ({ agentId: t.agentId, status: t.status })),
      abortedTotal: turns.filter((t) => t.status === 'aborted').length,
      status: snap?.status, seqContiguous: contiguous(seqs), projection: snap?.projection ?? null,
    };
  });

  mock.close();
  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'm3-mainline.json'), JSON.stringify({
    runAt: new Date().toISOString(), suite: 'm3-mainline',
    total: results.length, passed: results.length - failed, failed, results,
    upstream: 'mock-upstream（不是厂商 API）',
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
