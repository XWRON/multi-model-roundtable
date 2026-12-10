// 控制端点专属测试：POST /end 与 POST /stop（含 /agent/{id}/stop 别名）
//
// 为什么单独一个套件：这两个端点是「会话真值」的直接写入者——
// /end 决定 meeting_end 与 stop.reason，/stop 决定某条 Turn 以 aborted 收场而不是伪造 done。
// 之前它们只被顺带覆盖（I7 验证"受损会议改不动"、skip 矩阵验证别的端点），
// 契约冻结后按终审要求补专属断言。
//
//   E1 /end：200 → COMPLETED + stop.reason=user_end + meeting_end（含 blockedTurns）+ 在飞 Turn 收 aborted
//   E2 /end 幂等：重复调用 409 meeting_finished；不再发第二条 meeting_end；seq 不变
//   E3 /stop：200 带 turnId；该 Turn 收 aborted；事件与账本 turnId 一致；上游 socket 真被断开
//   E4 /stop 边界：未知参与者 404 / 缺 agentId 404 / 无在飞 Turn 409 / 已结束 409
//   E5 /agent/{id}/stop 别名：与 /stop 同语义、同错误码
//
// 用法：node tests/v111-controls.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8875;
const BASE_PORT = 8876;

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

async function boot(dbFile, port, models) {
  const s = createServer({
    env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, ROUNDTABLE_DB: dbFile },
    models, storeKind: 'sqlite',
  });
  await new Promise((r) => s.server.listen(port, '127.0.0.1', r));
  return s;
}

async function shutdown(s) {
  await s.close();
}

const snapOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
const ledgerOf = async (port, id) => (await api(port, 'GET', `/api/meetings/${id}/ledger`)).body;

/** 等到没有 running 的参与者（end/stop 之后 Turn 收尾是异步的） */
async function settle(port, id, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await snapOf(port, id);
    if (s?.agents?.every((a) => a.status !== 'running')) return s;
    await sleep(30);
  }
  return await snapOf(port, id);
}

async function probe() {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: MOCK_PORT, path: '/__probe', agent: false }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch { resolve({ closes: [], requests: 0 }); } });
    }).on('error', reject);
  });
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

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const dir = path.join(ROOT, '.tmp', `v111-controls-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  let portSeq = 0;
  const port = () => BASE_PORT + (portSeq++);

  /* ================================================================= E1 */
  await test('E1 /end：200 → COMPLETED + stop.reason=user_end + meeting_end（含 blockedTurns）+ 在飞 Turn 收 aborted', async () => {
    const p = port();
    const s = await boot(path.join(dir, 'e1.db'), p, models);

    // mockB 是慢流（26 chunk × 55ms），保证 /end 时确实有在飞 Turn
    const c = await api(p, 'POST', '/api/meetings', { topic: 'E1 用户结束', participantIds: ['mockB'], maxRounds: 3 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(260);

    const before = await snapOf(p, id);
    const runningBefore = before?.agents?.filter((a) => a.status === 'running').length ?? 0;

    const r = await api(p, 'POST', `/api/meetings/${id}/end`);
    const afterSettle = await settle(p, id);
    const ledger = await ledgerOf(p, id);
    const ended = collector.frames.filter((f) => f.type === 'meeting_end');
    const seqAfterEnd = (await snapOf(p, id))?.seq;
    await sleep(120);
    const seqLater = (await snapOf(p, id))?.seq;
    collector.stop();
    await shutdown(s);

    // 事件信封是扁平的：emit(type, payload) 会把 payload 并进信封，没有 payload 字段
    const evEnd = ended[0] ?? {};
    const turns = ledger?.turns ?? [];
    return {
      pass: r.status === 200 && r.body?.ok === true
        && runningBefore >= 1                       // 场景成立：确实有在飞 Turn
        && afterSettle?.status === 'COMPLETED'
        && afterSettle?.stop?.reason === 'user_end'
        && afterSettle?.stop?.code === 'user_end'
        && ended.length === 1
        && evEnd?.stop?.reason === 'user_end'
        && typeof evEnd?.blockedTurns === 'number'
        // 在飞 Turn 以 aborted 收场，没有被伪造成 done
        && turns.length >= 1
        && turns.every((t) => t.status !== 'done')
        && turns.some((t) => t.status === 'aborted')
        && afterSettle?.agents?.every((a) => a.status !== 'running')
        // end 之后 seq 不再自己长（没有残留调度）
        && seqAfterEnd === seqLater,
      runningBefore, endResponse: { status: r.status, body: r.body },
      status: afterSettle?.status, stop: afterSettle?.stop,
      meetingEnd: { count: ended.length, stop: evEnd?.stop, blockedTurns: evEnd?.blockedTurns, keys: Object.keys(evEnd) },
      ledgerTurns: turns.map((t) => ({ turnId: t.turnId, status: t.status })),
      seqAfterEnd, seqLater,
      agents: afterSettle?.agents?.map((a) => ({ id: a.id, status: a.status })),
      persistence: afterSettle?.persistence,
    };
  });

  /* ================================================================= E2 */
  await test('E2 /end 幂等：重复调用 409 meeting_finished，不再发 meeting_end，seq 不变', async () => {
    const p = port();
    const s = await boot(path.join(dir, 'e2.db'), p, models);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'E2 重复结束', participantIds: ['mockB'], maxRounds: 2 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(200);

    const first = await api(p, 'POST', `/api/meetings/${id}/end`);
    await settle(p, id);
    const seq1 = (await snapOf(p, id))?.seq;
    const second = await api(p, 'POST', `/api/meetings/${id}/end`);
    const third = await api(p, 'POST', `/api/meetings/${id}/end`);
    await sleep(250);
    const seq2 = (await snapOf(p, id))?.seq;
    const ledger1 = await ledgerOf(p, id);
    const ended = collector.frames.filter((f) => f.type === 'meeting_end');
    const stopEvents = collector.frames.filter((f) => f.type === 'stop_reason');
    collector.stop();
    await shutdown(s);

    return {
      pass: first.status === 200 && first.body?.ok === true
        && second.status === 409 && second.body?.code === 'meeting_finished'
        && third.status === 409 && third.body?.code === 'meeting_finished'
        && ended.length === 1
        && stopEvents.length === 1                    // stop_reason 也不重复发
        && seq1 === seq2
        && ledger1?.status === 'COMPLETED',
      first: first.status, second: { status: second.status, code: second.body?.code },
      third: { status: third.status, code: third.body?.code },
      meetingEndCount: ended.length, stopReasonCount: stopEvents.length,
      seq1, seq2, ledgerStatus: ledger1?.status,
    };
  });

  /* ================================================================= E3 */
  await test('E3 /stop：200 带 turnId → 该 Turn aborted、事件与账本一致、上游 socket 真被断开', async () => {
    const p = port();
    const s = await boot(path.join(dir, 'e3.db'), p, models);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'E3 停止单条', participantIds: ['mockB'], maxRounds: 3 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    const collector = sseCollector(p, `/api/meetings/${id}/events`);
    await sleep(240);

    const closesBefore = (await probe()).closes.length;
    const r = await api(p, 'POST', `/api/meetings/${id}/stop`, { agentId: 'mockB' });
    // 只等「这一条 Turn」收尾：/stop 只停一条，会议本身还会继续往下跑，
    // 不能等「所有 agent 空闲」——那会等于等整场会议结束。
    let ledger = null;
    for (let i = 0; i < 100; i += 1) {
      ledger = await ledgerOf(p, id);
      if ((ledger?.turns ?? []).some((t) => t.turnId === r.body?.turnId)) break;
      await sleep(30);
    }
    await sleep(120);
    const closesAfter = (await probe()).closes.length;
    const afterStop = await snapOf(p, id);

    const aborts = collector.frames.filter((f) => f.type === 'agent_aborted');
    const dones = collector.frames.filter((f) => f.type === 'agent_done');
    collector.stop();
    await shutdown(s);

    const turn = (ledger?.turns ?? []).find((t) => t.turnId === r.body?.turnId);
    return {
      pass: r.status === 200 && r.body?.ok === true
        && /^trn_/.test(r.body?.turnId ?? '')
        && r.body?.agentId === 'mockB'
        && typeof r.body?.requestedAt === 'number'
        // 收尾为 aborted，且没有被伪造成 done
        && aborts.some((f) => f.turnId === r.body.turnId)
        && !dones.some((f) => f.turnId === r.body.turnId)
        // 账本里同一条 turnId 也是 aborted（会议可以继续跑别的 Turn，但这一条必须是 aborted）
        && turn?.status === 'aborted'
        // 上游 socket 真的被断开（不是只改内存标志）
        && closesAfter > closesBefore,
      response: { status: r.status, body: r.body },
      abortedEvents: aborts.map((f) => ({ turnId: f.turnId, latency: f.abortLatencyMs })),
      agentStatusRightAfterStop: afterStop?.agents?.find((a) => a.id === 'mockB')?.status,
      ledgerTurn: turn ? { turnId: turn.turnId, status: turn.status, cost: turn.cost ?? null } : null,
      upstreamCloses: { before: closesBefore, after: closesAfter },
    };
  });

  /* ================================================================= E4 */
  await test('E4 /stop 边界：未知参与者 404 / 缺 agentId 404 / 无在飞 Turn 409 / 已结束 409', async () => {
    const p = port();
    const s = await boot(path.join(dir, 'e4.db'), p, models);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'E4 边界', participantIds: ['mockB'], maxRounds: 2 });
    const id = c.body.meetingId;

    // 还没 start：任何 agent 都没有在飞 Turn
    const beforeStart = await api(p, 'POST', `/api/meetings/${id}/stop`, { agentId: 'mockB' });
    const ghost = await api(p, 'POST', `/api/meetings/${id}/stop`, { agentId: 'ghost' });
    const missing = await api(p, 'POST', `/api/meetings/${id}/stop`, {});

    await api(p, 'POST', `/api/meetings/${id}/start`);
    await sleep(200);
    await api(p, 'POST', `/api/meetings/${id}/end`);
    await settle(p, id);
    const onFinished = await api(p, 'POST', `/api/meetings/${id}/stop`, { agentId: 'mockB' });
    await shutdown(s);

    return {
      pass: beforeStart.status === 409 && beforeStart.body?.code === 'no_active_turn'
        && ghost.status === 404 && ghost.body?.code === 'participant_not_found'
        && missing.status === 404 && missing.body?.code === 'participant_not_found'
        && onFinished.status === 409 && onFinished.body?.code === 'meeting_finished',
      beforeStart: { status: beforeStart.status, code: beforeStart.body?.code },
      unknownAgent: { status: ghost.status, code: ghost.body?.code },
      missingAgentId: { status: missing.status, code: missing.body?.code },
      onFinished: { status: onFinished.status, code: onFinished.body?.code },
    };
  });

  /* ================================================================= E5 */
  await test('E5 /agent/{id}/stop 别名：与 /stop 同语义、同错误码，turnId 一致', async () => {
    const p = port();
    const s = await boot(path.join(dir, 'e5.db'), p, models);

    const c = await api(p, 'POST', '/api/meetings', { topic: 'E5 别名', participantIds: ['mockB'], maxRounds: 3 });
    const id = c.body.meetingId;
    await api(p, 'POST', `/api/meetings/${id}/start`);
    await sleep(240);

    const viaAlias = await api(p, 'POST', `/api/meetings/${id}/agent/mockB/stop`);
    const ghost = await api(p, 'POST', `/api/meetings/${id}/agent/ghost/stop`);
    // 停掉一条之后会议会继续跑下一轮，所以「再停一次」仍可能命中新的在飞 Turn；
    // 要测的终态语义就先把会议结束，再打别名。
    await api(p, 'POST', `/api/meetings/${id}/end`);
    await settle(p, id);
    const again = await api(p, 'POST', `/api/meetings/${id}/agent/mockB/stop`);
    const ledger = await ledgerOf(p, id);
    await shutdown(s);

    const turn = (ledger?.turns ?? []).find((t) => t.turnId === viaAlias.body?.turnId);
    return {
      pass: viaAlias.status === 200 && viaAlias.body?.ok === true
        && /^trn_/.test(viaAlias.body?.turnId ?? '')
        && again.status === 409 && again.body?.code === 'meeting_finished'
        && ghost.status === 404 && ghost.body?.code === 'participant_not_found'
        && turn?.status === 'aborted',
      alias: { status: viaAlias.status, keys: Object.keys(viaAlias.body ?? {}), turnId: viaAlias.body?.turnId },
      again: { status: again.status, code: again.body?.code },
      ghost: { status: ghost.status, code: ghost.body?.code },
      ledgerTurnStatus: turn?.status ?? null,
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-controls.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-controls',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-controls.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
