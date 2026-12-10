// 终审复审 P3 · turnId 唯一性与「事件 ↔ 账本」一一对应
//
// 复审要求的四条，逐条用真实会议验证（3 参与者 × 2 轮，全部并发启动）：
//   T1 同一会议同一轮三个参与者并发启动 → 三个 turnId 互不相同；同一参与者跨轮 → 也不同
//   T2 每个 turn_start 的 turnId 有且只有一条终态事件（agent_done / agent_error / agent_aborted）
//   T3 账本 turns 的 turnId 集合与事件终态 turnId 集合一致（agentId / round 也一致）
//   T4 进程重启后历史 turnId 逐字不变，不重建、不冲突（turns 表主键不报 UNIQUE）
//
// 背景：v1.1.1 复审发现旧 turnId 是 `trn_{meetingId}_{turnCount}`，同轮多参与者直接撞
// `turns` 表主键 UNIQUE(meeting_id, turn_id)。这条测试就是那个缺陷的回归防线。
//
// 用法：node tests/v111-turnid.mjs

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

const TERMINAL = new Set(['agent_done', 'agent_error', 'agent_aborted']);

async function main() {
  const mock = await startMock(MOCK_PORT);
  const base = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const mockA = base.find((m) => m.id === 'mockA');
  // 第三个参与者：复用 mockA 的完整定义（含 capability/billing），只换 id，
  // 避免为了测试去动生产注册表。
  const models = [...base, { ...mockA, id: 'mockC', name: 'Mock-丙' }];

  const dir = path.join(ROOT, '.tmp', `v111-turnid-${Date.now()}`)
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'turnid.db');
  const port = BASE_PORT;

  // ---- 跑一场 3 参与者 × 2 轮的会议，全部并发启动 ----
  const s1 = await boot(dbFile, port, models);
  const c = await api(port, 'POST', '/api/meetings', {
    topic: 'turnId 唯一性', participantIds: ['mockA', 'mockB', 'mockC'], maxRounds: 2,
  });
  const id = c.body.meetingId;
  const tStart = Date.now();
  await api(port, 'POST', `/api/meetings/${id}/start`);
  const finalSnap = await waitEnd(port, id);
  const runMs = Date.now() - tStart;

  const events = s1.store.eventsSince(id, 0);
  const ledger = (await api(port, 'GET', `/api/meetings/${id}/ledger`)).body;
  const storedTurns = s1.store.loadTurns(id);

  const turnStarts = events.filter((e) => e.type === 'turn_start');
  const terminals = events.filter((e) => TERMINAL.has(e.type));
  const byRound = new Map();
  for (const e of turnStarts) {
    if (!byRound.has(e.round)) byRound.set(e.round, []);
    byRound.get(e.round).push(e.turnId);
  }
  const uniq = (a) => new Set(a).size === a.length;
  const allIds = turnStarts.map((e) => e.turnId);
  const perAgent = new Map();
  for (const e of turnStarts) {
    if (!perAgent.has(e.agentId)) perAgent.set(e.agentId, []);
    perAgent.get(e.agentId).push(e.turnId);
  }
  const fmt = new RegExp(`^trn_${id}_(mockA|mockB|mockC)_[0-9]+$`);

  /* ---------------------------------------------------------------- T1 */
  await test('T1 同轮三参与者并发：三个 turnId 互不相同；同一参与者跨轮也不同', async () => {
    const rounds = [...byRound.keys()].sort((a, b) => a - b);
    return {
      pass: finalSnap?.status === 'COMPLETED'
        && rounds.length === 2
        && rounds.every((r) => byRound.get(r).length === 3 && uniq(byRound.get(r)))
        && uniq(allIds)
        && allIds.length === 6
        && [...perAgent.values()].every((v) => v.length === 2 && uniq(v))
        && allIds.every((x) => fmt.test(x)),
      rounds: rounds.map((r) => ({ round: r, turnIds: byRound.get(r) })),
      allUnique: uniq(allIds), total: allIds.length, runMs,
      perAgent: Object.fromEntries([...perAgent].map(([k, v]) => [k, v])),
      formatOk: allIds.every((x) => fmt.test(x)),
    };
  });

  /* ---------------------------------------------------------------- T2 */
  await test('T2 每个 turn_start 恰好对应一条终态事件（同 turnId，不重不漏）', async () => {
    const startIds = allIds.slice().sort();
    const termIds = terminals.map((e) => e.turnId).sort();
    const dupes = termIds.filter((x, i) => i > 0 && termIds[i - 1] === x);
    // 事件里出现的 turnId 必须都是本场 turn_start 里有的（不得凭空造）
    const orphans = [...new Set(terminals.map((e) => e.turnId))].filter((x) => !startIds.includes(x));
    return {
      pass: JSON.stringify(startIds) === JSON.stringify(termIds) && dupes.length === 0
        && orphans.length === 0 && terminals.every((e) => TERMINAL.has(e.type))
        && terminals.every((e) => e.agentId && e.round),
      starts: startIds.length, terminals: termIds.length,
      duplicated: dupes, orphanTerminals: orphans,
      byType: terminals.reduce((m, e) => ({ ...m, [e.type]: (m[e.type] ?? 0) + 1 }), {}),
    };
  });

  /* ---------------------------------------------------------------- T3 */
  await test('T3 账本 turns 的 turnId 与事件终态一一对应（agentId / round 也一致）', async () => {
    const evBy = new Map(terminals.map((e) => [e.turnId, e]));
    const ledgerIds = (ledger.turns ?? []).map((t) => t.turnId);
    const missing = (ledger.turns ?? []).filter((t) => !evBy.has(t.turnId));
    const mismatch = (ledger.turns ?? []).filter((t) => {
      const e = evBy.get(t.turnId);
      return !e || e.agentId !== t.agentId || e.round !== t.round;
    });
    const noTurnId = (ledger.turns ?? []).filter((t) => !t.turnId).length;
    return {
      pass: ledgerIds.length === 6
        && new Set(ledgerIds).size === 6
        && missing.length === 0 && mismatch.length === 0 && noTurnId === 0
        && new Set(ledgerIds).size === new Set(terminals.map((e) => e.turnId)).size,
      ledgerTurns: ledgerIds.length, noTurnId,
      notInEvents: missing.map((t) => t.turnId), mismatched: mismatch.map((t) => t.turnId),
      sample: (ledger.turns ?? []).slice(0, 3).map((t) => ({ turnId: t.turnId, agentId: t.agentId, round: t.round, status: t.status })),
    };
  });

  /* ---------------------------------------------------------------- T4 */
  await test('T4 重启后历史 turnId 逐字不变、不重建、不冲突（turns 主键不报 UNIQUE）', async () => {
    const before = storedTurns.map((t) => t.turnId).sort();
    const seqBefore = finalSnap?.seq;
    await shutdown(s1);

    // 用同一份库重启：如果 turnId 会重建或撞主键，这里会直接抛错或数量变化
    const s2 = await boot(dbFile, port, models);
    const snap = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const after = s2.store.loadTurns(id).map((t) => t.turnId).sort();
    const eventsAfter = s2.store.eventsSince(id, 0);
    const startsAfter = eventsAfter.filter((e) => e.type === 'turn_start').map((e) => e.turnId).sort();
    await shutdown(s2);

    return {
      pass: JSON.stringify(before) === JSON.stringify(after)
        && JSON.stringify(allIds.slice().sort()) === JSON.stringify(startsAfter)
        && snap?.seq === seqBefore
        && snap?.projection?.complete === true,
      turnsBefore: before.length, turnsAfter: after.length,
      identical: JSON.stringify(before) === JSON.stringify(after),
      eventsUnchanged: JSON.stringify(allIds.slice().sort()) === JSON.stringify(startsAfter),
      seqBefore, seqAfter: snap?.seq,
      projection: snap?.projection,
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-turnid.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-turnid',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-turnid.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
