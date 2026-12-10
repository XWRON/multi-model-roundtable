// 契约 v1.1 新增条款的验收（P1–P4 的代码落点，全部打真实服务器）
//
// 覆盖：
//   C1  两步建会：创建只落库（IDLE、seq=0、上游请求数=0）；start 后才有模型调用
//   C2  重复 start → 409 meeting_already_started（防重复扣费）
//   C3  创建阶段校验：未知参与者 / 空选 / 缺凭据 都在花钱前 400
//   S1–S7 skip 语义矩阵：IDLE / 在飞 / 已完成 / 暂停下一轮 / 幂等 / 未知 / 已结束
//   R1  replay_unavailable：过旧 lastEventId → 409，且 snapshot 可整屏重建
//   P1  SQLite 仓储：重启后 /snapshot 与 /ledger 逐字一致，事件可重放
//   W1  WAITING_USER 阶段 1 不可达（源码零赋值 + 运行期未出现）
//   B1> P3 金额预算闸门：最后一个已启动 Turn 会超支，给出实测倍数供前端写文案
//
// 用法：node tests/contract-v11.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';
import { createStore } from '../src/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_PORT = 8805;
const results = [];
const t0 = Date.now();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(port, method, p, body, base = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const target = base ? new URL(base + p) : null;
    const rq = http.request({
      hostname: target ? target.hostname : '127.0.0.1',
      port: target ? target.port : port,
      path: target ? target.pathname + target.search : p,
      method,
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

/** SSE 客户端：lastEventId=0 + mode=replay，保证连上之前的事件也能收到 */
function connect(port, meetingId, lastEventId = 0) {
  const events = [];
  const rq = http.get(`http://127.0.0.1:${port}/api/meetings/${meetingId}/events?lastEventId=${lastEventId}&mode=replay`, (res) => {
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

/** SSE 端点不能用等完整响应体的 api()：拿到状态码就断开 */
function sseStatus(port, p) {
  return new Promise((resolve, reject) => {
    const rq = http.get({ hostname: '127.0.0.1', port, path: p, agent: false }, (res) => {
      const code = res.statusCode;
      res.destroy();
      resolve(code);
    });
    rq.on('error', reject);
  });
}

async function waitFor(pred, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(25);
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
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 500));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e), stack: String(e.stack).split('\n').slice(0, 3) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

const PORT_A = 8815;
const PORT_B = 8816;

/** 找第一处不一致，用来解释「快照为什么不是逐字相等」 */
function firstDiff(a, b, p = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null) return { path: p || '<root>', a, b };
  if (typeof a !== 'object') return { path: p, a, b };
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const d = firstDiff(a[k], b[k], Array.isArray(a) ? `${p}[${k}]` : `${p}.${k}`);
    if (d) return d;
  }
  return null;
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const env = { MOCK_BASE_URL: mock.url };
  const models = buildRegistry(env, { includeMock: true });
  const byId = (id) => models.find((m) => m.id === id);
  const servers = [];
  const boot = async (port, opts = {}) => {
    const s = createServer({ env: { ...env, ...(opts.env ?? {}) }, models: opts.models ?? models, priceTable: opts.priceTable, store: opts.store });
    await new Promise((r) => s.server.listen(port, '127.0.0.1', r));
    servers.push(s);
    return s;
  };
  const kill = async (s) => { s.server.closeAllConnections?.(); await s.close(); };
  const started = async (port, body) => {
    const c = await api(port, 'POST', '/api/meetings', body);
    if (!c.body?.meetingId) return c;
    const s = await api(port, 'POST', `/api/meetings/${c.body.meetingId}/start`);
    return { create: c.body, start: s, meetingId: c.body.meetingId };
  };

  await boot(PORT_A);

  // ---------------------------------------------------------------- C1
  await test('C1 两步建会：创建只落库（IDLE / seq=0 / 上游请求 0）', async () => {
    const before = mock.requestCount();
    const c = await api(PORT_A, 'POST', '/api/meetings', {
      topic: '两步建会', participantIds: ['mockA', 'mockB'], maxRounds: 1,
    });
    await sleep(600);   // 给「偷偷启动」留足暴露时间

    const snap = await api(PORT_A, 'GET', `/api/meetings/${c.body.meetingId}/snapshot`);
    const probe = await api(0, 'GET', '/__probe', null, mock.url);
    const body = c.body;

    return {
      pass: c.status === 201 && body.status === 'IDLE'
        && Array.isArray(body.warnings) && body.budget && Array.isArray(body.participantIds)
        && body.participantIds.length === 2
        && !('agents' in body)                     // v1.0 的 agents 字段不应再出现，避免两端各认一套
        && snap.body.status === 'IDLE' && snap.body.seq === 0
        && probe.body.requests === before
        && snap.body.agents.every((a) => a.status === 'idle' && a.text === '' && a.turnCount === 0),
      http: c.status, status: body.status, seq: snap.body.seq,
      upstreamRequests: probe.body.requests - before,
      warnings: body.warnings.map((w) => w.code),
      budgetEcho: { amount: body.budget.amount, currency: body.budget.currency, inScope: body.budget.inScope },
    };
  });

  // ---------------------------------------------------------------- C2
  await test('C2 /start 才产生上游调用；重复 start 409（防重复扣费）', async () => {
    const before = mock.requestCount();
    const c = await api(PORT_A, 'POST', '/api/meetings', {
      topic: '重复启动', participantIds: ['mockA'], maxRounds: 1,
    });
    const id = c.body.meetingId;
    const s1 = await api(PORT_A, 'POST', `/api/meetings/${id}/start`);
    const s2 = await api(PORT_A, 'POST', `/api/meetings/${id}/start`);

    const gotRequest = await waitFor(() => mock.requestCount() > before, 5000);
    const cli = connect(PORT_A, id);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();
    const s3 = await api(PORT_A, 'POST', `/api/meetings/${id}/start`);
    const doneTurns = cli.events.filter((e) => e.type === 'turn_start').length;

    return {
      pass: s1.status === 200 && s1.body.ok === true && s1.body.status === 'INITIALIZING'
        && s2.status === 409 && s2.body.code === 'meeting_already_started'
        && s3.status === 409 && gotRequest
        && doneTurns === 1
        && mock.requestCount() - before === 1,   // 单模型单轮：只应该打一次上游
      start1: s1.body.status, start2: s2.status, start2Code: s2.body.code,
      startAfterFinish: s3.status, upstreamRequests: mock.requestCount() - before, turnStarts: doneTurns,
    };
  });

  // ---------------------------------------------------------------- C3
  await test('C3 创建阶段校验：未知参与者 / 空选 / 缺凭据，均在花钱前 400', async () => {
    const before = mock.requestCount();
    const unknown = await api(PORT_A, 'POST', '/api/meetings', {
      topic: 'x', participantIds: ['mockA', 'not-exist'], maxRounds: 1,
    });
    const empty = await api(PORT_A, 'POST', '/api/meetings', { topic: 'x', participantIds: [], maxRounds: 1 });
    const noTopic = await api(PORT_A, 'POST', '/api/meetings', { participantIds: ['mockA'] });

    const needKey = [{ ...byId('mockA'), id: 'needsKey', apiKeyEnv: 'NOT_CONFIGURED_KEY' }];
    const s2 = await boot(PORT_B, { models: needKey });
    const noCred = await api(PORT_B, 'POST', '/api/meetings', { topic: 'x', participantIds: ['needsKey'], maxRounds: 1 });
    await kill(s2);

    const after = mock.requestCount();
    return {
      pass: unknown.status === 400 && unknown.body.code === 'unknown_participant'
        && JSON.stringify(unknown.body.unknown) === JSON.stringify(['not-exist'])
        && empty.status === 400 && empty.body.code === 'no_model_selected'
        && noTopic.status === 400 && noTopic.body.code === 'invalid_request'
        && noCred.status === 400 && noCred.body.code === 'missing_credential'
        && after === before,
      unknown: { http: unknown.status, code: unknown.body.code, list: unknown.body.unknown },
      empty: { http: empty.status, code: empty.body.code },
      noTopic: { http: noTopic.status, code: noTopic.body.code },
      noCredential: { http: noCred.status, code: noCred.body.code, affected: noCred.body.affected },
      upstreamRequestsDuringValidation: after - before,
    };
  });

  // ---------------------------------------------------------------- S1/S7 前置：IDLE 与已结束
  await test('S1 skip 在 IDLE（未启动）→ 409 meeting_not_started', async () => {
    const c = await api(PORT_A, 'POST', '/api/meetings', { topic: 'idle-skip', participantIds: ['mockA'], maxRounds: 1 });
    const r = await api(PORT_A, 'POST', `/api/meetings/${c.body.meetingId}/agent/mockA/skip`);
    const snap = await api(PORT_A, 'GET', `/api/meetings/${c.body.meetingId}/snapshot`);
    return {
      pass: r.status === 409 && r.body.code === 'meeting_not_started' && snap.body.status === 'IDLE' && snap.body.seq === 0,
      http: r.status, code: r.body.code, statusAfter: snap.body.status,
    };
  });

  // ---------------------------------------------------------------- S2–S6 主矩阵
  await test('S2–S6 skip 语义矩阵：在飞拒绝、已完成拒绝、暂停时作用于下一轮、幂等', async () => {
    const { meetingId: id } = await started(PORT_A, {
      topic: 'skip 矩阵', participantIds: ['mockA', 'mockB'], maxRounds: 2,
    });
    const cli = connect(PORT_A, id);

    // 1) 等两边都真的开跑
    const bothRunning = await waitFor(
      () => ['mockA', 'mockB'].every((x) => cli.events.some((e) => e.type === 'turn_start' && e.agentId === x)), 10000);

    // 2) 在飞 skip → 409，且绝不能把在飞 turn 打断
    const rInflight = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/mockB/skip`);

    // 3) 暂停（mockB 仍在飞，mockA 会先跑完）
    const pause = await api(PORT_A, 'POST', `/api/meetings/${id}/meeting/pause`);

    // 4) mockA 本轮已完成 → skip 409 turn_already_completed
    const aDone = await waitFor(() => cli.events.some((e) => e.type === 'agent_done' && e.agentId === 'mockA' && e.round === 1), 10000);
    const rDone = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/mockA/skip`);

    // 5) 等本轮收尾：此时会议 PAUSED，下一轮被闸门挡住 → skip 作用于下一轮
    const round1End = await waitFor(() => cli.events.some((e) => e.type === 'round_end' && e.round === 1), 15000);
    const bDoneWhilePaused = cli.events.some((e) => e.type === 'agent_done' && e.agentId === 'mockB' && e.round === 1);
    const rNext = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/mockB/skip`);
    const rDup = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/mockB/skip`);
    const rGhost = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/ghost/skip`);

    // 6) 恢复 → 第二轮 mockB 不得启动
    const resume = await api(PORT_A, 'POST', `/api/meetings/${id}/meeting/resume`);
    const round2End = await waitFor(() => cli.events.some((e) => e.type === 'round_end' && e.round === 2), 15000);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();

    const round2Starts = cli.events.filter((e) => e.type === 'turn_start' && e.round === 2).map((e) => e.agentId);
    const skipEvents = cli.events.filter((e) => e.type === 'agent_skipped' && e.reason === 'user_skip');
    const ledger = (await api(PORT_A, 'GET', `/api/meetings/${id}/ledger`)).body;
    const bRound2Turn = ledger.turns.some((t) => t.agentId === 'mockB' && t.round === 2);
    const snap = (await api(PORT_A, 'GET', `/api/meetings/${id}/snapshot`)).body;

    return {
      pass: bothRunning && aDone && round1End && round2End
        && rInflight.status === 409 && rInflight.body.code === 'turn_in_flight'
        && bDoneWhilePaused                      // 在飞 turn 没有被 skip 打断
        && pause.body.ok === true
        && rDone.status === 409 && rDone.body.code === 'turn_already_completed'
        && rNext.status === 200 && rNext.body.ok === true && rNext.body.already === false
        && rNext.body.round === 2 && rNext.body.scope === 'next_round'
        && rDup.status === 200 && rDup.body.already === true && rDup.body.code === 'already_skipped'
        && rGhost.status === 404 && rGhost.body.code === 'participant_not_found'
        && resume.body.ok === true
        && round2Starts.length === 1 && round2Starts[0] === 'mockA'
        && skipEvents.length === 1 && skipEvents[0].agentId === 'mockB' && skipEvents[0].round === 2
        && !bRound2Turn && ledger.calls.mockB === 1
        && snap.agents.find((a) => a.id === 'mockB').status === 'skipped',
      inFlight: { http: rInflight.status, code: rInflight.body.code, turnId: rInflight.body.turnId },
      inFlightTurnCompleted: bDoneWhilePaused,
      completed: { http: rDone.status, code: rDone.body.code },
      nextRound: { http: rNext.status, ...rNext.body },
      duplicate: { http: rDup.status, already: rDup.body.already, code: rDup.body.code },
      unknownAgent: { http: rGhost.status, code: rGhost.body.code },
      round2Starts, skipEvents: skipEvents.map((e) => ({ agent: e.agentId, round: e.round, scope: e.scope })),
      ledgerCalls: ledger.calls, mockBStatusInSnapshot: snap.agents.find((a) => a.id === 'mockB').status,
    };
  });

  await test('S7 skip 在已结束会议 → 409 meeting_finished', async () => {
    const { meetingId: id } = await started(PORT_A, { topic: 'finished-skip', participantIds: ['mockA'], maxRounds: 1 });
    const cli = connect(PORT_A, id);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 15000);
    cli.close();
    const r = await api(PORT_A, 'POST', `/api/meetings/${id}/agent/mockA/skip`);
    return { pass: r.status === 409 && r.body.code === 'meeting_finished', http: r.status, code: r.body.code };
  });

  // ---------------------------------------------------------------- R1 重放窗口
  await test('R1 replay_unavailable：过旧 lastEventId → 409（含 earliestSeq/snapshotSeq），snapshot 可整屏重建', async () => {
    // 把保留窗口调到 40 条，让一场普通会议就能溢出，不必造 4 万条事件
    const s = await boot(PORT_B, { env: { EVENT_LOG_LIMIT: '40', EVENT_LOG_TRIM: '25' } });
    const { meetingId: id } = await started(PORT_B, { topic: '重放窗口', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
    const cli = connect(PORT_B, id);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();

    const snap = (await api(PORT_B, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const total = snap.seq;
    const r = await api(PORT_B, 'GET', `/api/meetings/${id}/events?lastEventId=1&mode=replay`);

    // 客户端按契约回落：取 snapshot，然后从 snapshot.seq 续连，必须一条不补（无缺口）
    const cli2 = connect(PORT_B, id, snap.seq);
    await sleep(400);
    cli2.close();
    const glued = cli2.events.filter((e) => e.seq > snap.seq).length;

    // 边界：恰好等于 earliestSeq-1 的 lastEventId 不应被拒（说明拒绝条件没有放宽成「一刀切」）
    const okBoundary = await sseStatus(PORT_B, `/api/meetings/${id}/events?lastEventId=${r.body.earliestSeq - 1}&mode=replay`);
    const okLatest = await sseStatus(PORT_B, `/api/meetings/${id}/events?lastEventId=${snap.seq}&mode=replay`);
    await kill(s);

    return {
      pass: r.status === 409 && r.body.code === 'replay_unavailable'
        && typeof r.body.earliestSeq === 'number' && r.body.earliestSeq > 1
        && r.body.snapshotSeq === total
        && r.body.lastEventId === 1
        && glued === 0
        && okBoundary === 200 && okLatest === 200,
      totalSeq: total, http: r.status, code: r.body.code,
      earliestSeq: r.body.earliestSeq, snapshotSeq: r.body.snapshotSeq,
      gapAfterSnapshotResume: glued,
      boundaryStatus: { atEarliestMinus1: okBoundary, atSnapshotSeq: okLatest },
    };
  });

  // ---------------------------------------------------------------- P1 SQLite 重启一致性
  await test('P1 SQLite 仓储：重启后 /snapshot 与 /ledger 逐字一致，事件可重放', async () => {
    const dir = fs.mkdtempSync(path.join(ROOT, '.tmp', 'db-'));
    const file = path.join(dir, 'roundtable.db');
    const storeA = createStore({ kind: 'sqlite', file });

    const sA = await boot(PORT_B, { store: storeA });
    const { meetingId: id } = await started(PORT_B, { topic: '重启一致性', participantIds: ['mockA', 'mockB'], maxRounds: 2 });
    const cli = connect(PORT_B, id);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 30000);
    cli.close();

    const snapBefore = (await api(PORT_B, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const ledgerBefore = (await api(PORT_B, 'GET', `/api/meetings/${id}/ledger`)).body;
    await kill(sA);
    storeA.close();          // 真正落盘

    const storeB = createStore({ kind: 'sqlite', file });
    const sB = await boot(PORT_B, { store: storeB });

    const snapAfter = (await api(PORT_B, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const ledgerAfter = (await api(PORT_B, 'GET', `/api/meetings/${id}/ledger`)).body;

    // 事件重放：从 0 全量重放，按 agent_delta 拼出的文本必须与快照逐字相等
    const replayed = {};
    let replayedEvents = 0;
    let lastReplayedSeq = 0;
    const c2 = http.get(`http://127.0.0.1:${PORT_B}/api/meetings/${id}/events?lastEventId=0&mode=replay`, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, i); buf = buf.slice(i + 2);
          const d = raw.split('\n').find((l) => l.startsWith('data:'));
          if (!d) continue;
          try {
            const ev = JSON.parse(d.slice(5).trim());
            replayedEvents += 1;
            lastReplayedSeq = ev.seq;
            if (ev.type === 'agent_delta') replayed[ev.agentId] = (replayed[ev.agentId] || '') + ev.text;
          } catch { /* 心跳 */ }
        }
      });
    });
    await sleep(700);
    c2.destroy();

    const textMatches = snapAfter.agents.every((a) => replayed[a.id] === a.text);
    const snapEqual = JSON.stringify(snapBefore) === JSON.stringify(snapAfter);
    const ledgerEqual = JSON.stringify(ledgerBefore) === JSON.stringify(ledgerAfter);
    const replayOk = replayedEvents === snapAfter.seq && lastReplayedSeq === snapAfter.seq;

    // 重启后仍能开新会（仓储不是只读缓存）；等它跑完再关库，否则 persist 会撞上已关闭的语句
    const fresh = await started(PORT_B, { topic: '重启后新会', participantIds: ['mockA'], maxRounds: 1 });
    const freshOk = fresh.start?.status === 200;
    if (freshOk) {
      for (let i = 0; i < 60; i++) {
        const s = (await api(PORT_B, 'GET', `/api/meetings/${fresh.meetingId}/snapshot`)).body;
        if (s.status === 'COMPLETED' || s.status === 'ERROR') break;
        await sleep(100);
      }
      await sleep(200);
    }

    await kill(sB);
    storeB.close();
    fs.rmSync(dir, { recursive: true, force: true });

    return {
      pass: snapEqual && ledgerEqual && textMatches && replayOk && freshOk
        && snapAfter.status === 'COMPLETED' && snapAfter.seq === snapBefore.seq
        && ledgerAfter.turns.length === ledgerBefore.turns.length
        && ledgerAfter.turns.length === 4,
      dbFile: path.basename(file),
      snapshotIdentical: snapEqual, ledgerIdentical: ledgerEqual,
      seq: { before: snapBefore.seq, after: snapAfter.seq },
      turns: { before: ledgerBefore.turns.length, after: ledgerAfter.turns.length },
      replayedTextEqualsSnapshot: textMatches,
      replay: { events: replayedEvents, lastSeq: lastReplayedSeq, matchesSnapshotSeq: replayOk },
      newMeetingAfterRestart: freshOk,
      firstDiff: firstDiff(snapBefore, snapAfter),
      diffHint: snapEqual ? null : { beforeAgents: snapBefore.agents.map((a) => [a.id, a.status, a.text.length]), afterAgents: snapAfter.agents.map((a) => [a.id, a.status, a.text.length]) },
    };
  });

  // ---------------------------------------------------------------- W1 WAITING_USER
  await test('W1 WAITING_USER 阶段 1 不可达（源码零赋值 + 运行期未出现）', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'meeting.mjs'), 'utf8');
    const srcServer = fs.readFileSync(path.join(ROOT, 'src', 'server.mjs'), 'utf8');
    const assign = [
      ...src.matchAll(/status\s*=\s*(STATUS\.)?['"]?WAITING_USER['"]?/g),
      ...srcServer.matchAll(/status\s*=\s*(STATUS\.)?['"]?WAITING_USER['"]?/g),
    ].map((m) => m[0]);

    // 运行期再确认一次：带插话的会议，状态只应在 INITIALIZING/DISCUSSING/PAUSED/COMPLETED 里
    const { meetingId: id } = await started(PORT_A, { topic: '不进入 WAITING_USER', participantIds: ['mockB'], maxRounds: 1 });
    const seen = new Set();
    const cli = connect(PORT_A, id);
    const poll = (async () => {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        const s = (await api(PORT_A, 'GET', `/api/meetings/${id}/snapshot`)).body;
        if (s.status) seen.add(s.status);
        if (seen.has('COMPLETED') || seen.has('ERROR')) break;
        await sleep(60);
      }
    })();
    await api(PORT_A, 'POST', `/api/meetings/${id}/interject`, { text: '插一句' });
    await poll;
    cli.close();

    return {
      pass: assign.length === 0 && !seen.has('WAITING_USER'),
      assignmentsFound: assign,
      statusesObserved: [...seen],
      note: '插话走队列，会议保持 DISCUSSING；契约里保留枚举只为类型完整，前端不得依赖',
    };
  });

  // ---------------------------------------------------------------- B1 P3 闸门超支实测
  await test('B1 金额预算闸门：最后一个已启动 Turn 会超支（给出前端文案所需倍数）', async () => {
    const TEST_PRICES = {
      'mock-a': { currency: 'USD', per: 1_000_000, inputMiss: 1, inputHit: 0.1, output: 2, peakMultiplier: 1, source: 'test' },
    };
    const priced = [{ ...byId('mockA'), billing: { currency: 'USD', priceStatus: 'verified', source: 'test-price-table' } }];
    const s = await boot(PORT_B, { models: priced, priceTable: TEST_PRICES });
    const budget = 0.0001;
    const { meetingId: id } = await started(PORT_B, {
      topic: '闸门语义', participantIds: ['mockA'], maxRounds: 3, budget: { amount: budget, currency: 'USD' },
    });
    const cli = connect(PORT_B, id);
    await waitFor(() => cli.events.some((e) => e.type === 'meeting_end'), 20000);
    cli.close();
    const ledger = (await api(PORT_B, 'GET', `/api/meetings/${id}/ledger`)).body;
    const usd = ledger.byCurrency.USD;
    const overshoot = usd.knownCost / budget;
    await kill(s);

    return {
      pass: usd.knownCost > budget && ledger.budget.active === true
        && ledger.stop?.reason === 'budget_exceeded' && !('total' in ledger)
        && cli.events.filter((e) => e.type === 'turn_start').length === 1,
      budgetAmount: budget, spent: usd.knownCost, overshootRatio: Number(overshoot.toFixed(2)),
      startedTurns: cli.events.filter((e) => e.type === 'turn_start').length,
      stop: ledger.stop, hasTotalField: 'total' in ledger,
    };
  });

  for (const s of servers) {
    try { s.server.closeAllConnections?.(); await s.close(); } catch { /* 已关闭 */ }
  }
  await mock.close();

  const failed = results.filter((r) => r.pass === false).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'contract-v11.json'), JSON.stringify({
    runId: new Date().toISOString(), totalMs: Date.now() - t0, node: process.version, results,
  }, null, 2));
  console.log(`\n${results.length} 项：通过 ${results.filter((r) => r.pass === true).length} · 失败 ${failed}`);
  console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s · 摘要 test/contract-v11.json`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
