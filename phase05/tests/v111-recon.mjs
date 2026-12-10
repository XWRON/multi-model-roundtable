// 终审复审 P1 · 快照重建与 seq 对账（全部打真实 HTTP + 真实 SQLite 文件）
//
// 回答四个问题，每个问题都有可复现的「人为构造」场景：
//   R0 干净重启：投影完整、seq = 事件最大 seq、文本逐字相等（基线，证明 complete 不是恒 false）
//   R1 旧快照撒谎 + 会议行 seq 超前：seq 不得跟着撒谎，文本必须从事件流重建
//   R2 事件表缺一条：不得声称完整（missingSeqs + complete=false），但不得丢失其余内容
//   R3 存在无法应用的事件：投影立即停止，seq 停在前一条，绝不跳过它继续拼「完整快照」
//   R4 账本落后于事件：Turn 从事件补出（mergedTurns），内容不丢
//
// 用法：node tests/v111-recon.mjs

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
const MOCK_PORT = 8845;
const BASE_PORT = 8846;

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

/** 连一小段 SSE，返回解析出的事件（心跳的 `:` 行不算事件） */
function sseEvents(port, p, ms = 260) {
  const events = [];
  const rq = http.get({ hostname: '127.0.0.1', port, path: p, agent: false }, (res) => {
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
  return sleep(ms).then(() => { rq.destroy(); return events; });
}

function rawDb(file) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  return new DatabaseSync(file);
}

function withRaw(file, fn) {
  const db = rawDb(file);
  try { fn(db); } finally { db.close(); }
}

const textOf = (events, agentId, { maxSeq = Infinity } = {}) => events
  .filter((e) => e.type === 'agent_delta' && e.agentId === agentId && e.seq <= maxSeq)
  .map((e) => e.text)
  .join('');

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

async function waitEnd(port, id, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(40);
  }
  return null;
}

/** 跑完一场真实会议并把事件/快照留在数据库里，然后彻底关掉进程与连接 */
async function runMeeting(dbFile, port, models, { topic, participantIds, maxRounds }) {
  const s = await boot(dbFile, port, models);
  const c = await api(port, 'POST', '/api/meetings', { topic, participantIds, maxRounds });
  const id = c.body.meetingId;
  await api(port, 'POST', `/api/meetings/${id}/start`);
  const snap = await waitEnd(port, id);
  const ledger = (await api(port, 'GET', `/api/meetings/${id}/ledger`)).body;
  const events = s.store.eventsSince(id, 0);
  await shutdown(s);
  return { id, snap, ledger, events, maxEventSeq: events.length ? events.at(-1).seq : 0 };
}

/** 用同一份库重新起服务，只读一次快照与账本 */
async function readBack(dbFile, port, models, id) {
  const s = await boot(dbFile, port, models);
  const snap = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
  const ledger = (await api(port, 'GET', `/api/meetings/${id}/ledger`)).body;
  return { snap, ledger, s };
}

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 800));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const dir = path.join(ROOT, '.tmp', `v111-recon-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  let seq = 0;
  const dbFile = (name) => path.join(dir, `${name}.db`);
  const port = () => BASE_PORT + (seq++);

  const CASE = { topic: '快照对账', participantIds: ['mockA'], maxRounds: 1 };

  /* ---------------------------------------------------------------- R0 */
  await test('R0 干净重启：complete=true、seq=事件最大 seq、文本逐字相等', async () => {
    const db = dbFile('r0');
    const run = await runMeeting(db, port(), models, { ...CASE, topic: 'R0 干净重启' });
    const { snap, s } = await readBack(db, port(), models, run.id);
    await shutdown(s);

    const expected = textOf(run.events, 'mockA');
    const actual = snap.agents.find((a) => a.id === 'mockA')?.text ?? '';
    return {
      pass: snap.status === 'COMPLETED'
        && snap.seq === run.maxEventSeq
        && snap.projection?.appliedSeq === snap.seq
        && snap.projection?.complete === true
        && snap.projection?.missingSeqs?.length === 0
        && snap.projection?.unapplied?.length === 0
        && actual === expected && expected.length > 0,
      status: snap.status,
      seq: snap.seq, maxEventSeq: run.maxEventSeq,
      projection: snap.projection,
      textEqual: actual === expected, chars: actual.length,
    };
  });

  /* ---------------------------------------------------------------- R1 */
  await test('R1 旧快照 seq=999 + 正文被清空：seq 不得跟着撒谎，正文从事件重建', async () => {
    const db = dbFile('r1');
    const run = await runMeeting(db, port(), models, { ...CASE, topic: 'R1 撒谎的快照' });

    // 人为制造「快照说 999，事件只到 N」并且快照正文全是空
    withRaw(db, (raw) => {
      const row = raw.prepare('SELECT snapshot_json FROM snapshots WHERE meeting_id = ?').get(run.id);
      const forged = JSON.parse(row.snapshot_json);
      forged.seq = 999;
      forged.agents = forged.agents.map((a) => ({ ...a, text: '', status: 'idle', usage: null, cost: null }));
      raw.prepare('UPDATE snapshots SET snapshot_json = ? WHERE meeting_id = ?').run(JSON.stringify(forged), run.id);
      raw.prepare('UPDATE meetings SET seq = 999 WHERE meeting_id = ?').run(run.id);
    });

    const readPort = port();
    const { snap, s } = await readBack(db, readPort, models, run.id);
    const resumed = await sseEvents(readPort, `/api/meetings/${run.id}/events?lastEventId=${snap.seq}`, 240);
    await shutdown(s);

    const expected = textOf(run.events, 'mockA');
    const actual = snap.agents.find((a) => a.id === 'mockA')?.text ?? '';
    return {
      pass: snap.seq === run.maxEventSeq && snap.seq !== 999
        && snap.projection?.appliedSeq === snap.seq
        && snap.projection?.complete === false
        && snap.projection?.reasons?.includes('record_ahead_of_events')
        && actual === expected && expected.length > 0
        && resumed.length === 0,
      seq: snap.seq, forgedSeq: 999, maxEventSeq: run.maxEventSeq,
      projection: snap.projection,
      textEqual: actual === expected, chars: actual.length,
      eventsAfterResume: resumed.length,
    };
  });

  /* ---------------------------------------------------------------- R2 */
  await test('R2 事件表缺一条 delta：complete=false + missingSeqs，其余内容不得丢', async () => {
    const db = dbFile('r2');
    const run = await runMeeting(db, port(), models, { ...CASE, topic: 'R2 事件缺口' });

    const deltas = run.events.filter((e) => e.type === 'agent_delta');
    const victim = deltas[Math.floor(deltas.length / 2)];
    withRaw(db, (raw) => {
      raw.prepare('DELETE FROM events WHERE meeting_id = ? AND seq = ?').run(run.id, victim.seq);
    });

    const { snap, s } = await readBack(db, port(), models, run.id);
    await shutdown(s);

    const expected = run.events
      .filter((e) => e.type === 'agent_delta' && e.seq !== victim.seq)
      .map((e) => e.text).join('');
    const actual = snap.agents.find((a) => a.id === 'mockA')?.text ?? '';
    return {
      pass: snap.seq === run.maxEventSeq
        && snap.projection?.complete === false
        && snap.projection?.missingSeqs?.includes(victim.seq)
        && snap.projection?.reasons?.includes('event_gap')
        && actual === expected
        && actual.length === textOf(run.events, 'mockA').length - victim.text.length,
      deletedSeq: victim.seq, deletedText: victim.text,
      missingSeqs: snap.projection?.missingSeqs,
      seq: snap.seq, maxEventSeq: run.maxEventSeq,
      textEqual: actual === expected, chars: actual.length,
    };
  });

  /* ---------------------------------------------------------------- R3 */
  await test('R3 无法应用的事件（agentId 不存在）：投影停在前一条，绝不跳过继续', async () => {
    const db = dbFile('r3');
    const run = await runMeeting(db, port(), models, { ...CASE, topic: 'R3 无法应用的事件' });

    const deltas = run.events.filter((e) => e.type === 'agent_delta');
    const victim = deltas[3];   // 取中间偏前的一条，确保后面还有内容
    withRaw(db, (raw) => {
      raw.prepare('UPDATE events SET payload = ? WHERE meeting_id = ? AND seq = ?')
        .run(JSON.stringify({ ...victim, agentId: 'ghost' }), run.id, victim.seq);
    });

    const { snap, s } = await readBack(db, port(), models, run.id);
    await shutdown(s);

    const expected = textOf(run.events, 'mockA', { maxSeq: victim.seq - 1 });
    const actual = snap.agents.find((a) => a.id === 'mockA')?.text ?? '';
    const unapplied = snap.projection?.unapplied ?? [];
    return {
      pass: snap.seq === victim.seq - 1
        && snap.projection?.appliedSeq === snap.seq
        && snap.projection?.complete === false
        && snap.projection?.reasons?.includes('unknown_agent')
        && unapplied.length === 1 && unapplied[0].seq === victim.seq
        && unapplied[0].reason === 'unknown_agent'
        && actual === expected
        && snap.seq < run.maxEventSeq,
      ghostSeq: victim.seq, seq: snap.seq, maxEventSeq: run.maxEventSeq,
      projection: snap.projection,
      textEqual: actual === expected, chars: actual.length,
      // 关键：即使后面还有 10+ 条可应用的事件，也一个字都不许拼进来
      droppedLaterChars: textOf(run.events, 'mockA').length - actual.length,
    };
  });

  /* ---------------------------------------------------------------- R4 */
  await test('R4 账本落后（turns 被清空）：Turn 从事件补出，mergedTurns 可见且不丢内容', async () => {
    const db = dbFile('r4');
    const run = await runMeeting(db, port(), models, { ...CASE, topic: 'R4 账本落后' });

    withRaw(db, (raw) => {
      raw.prepare('DELETE FROM turns WHERE meeting_id = ?').run(run.id);
      const lrow = raw.prepare('SELECT ledger_json FROM ledgers WHERE meeting_id = ?').get(run.id);
      const forged = JSON.parse(lrow.ledger_json);
      forged.turns = [];
      raw.prepare('UPDATE ledgers SET ledger_json = ? WHERE meeting_id = ?').run(JSON.stringify(forged), run.id);
    });

    const { snap, ledger, s } = await readBack(db, port(), models, run.id);
    await shutdown(s);

    const expected = textOf(run.events, 'mockA');
    const actual = snap.agents.find((a) => a.id === 'mockA')?.text ?? '';
    return {
      pass: snap.projection?.mergedTurns === 1
        && ledger.turns.length === 1
        && ledger.turns[0].status === 'done'
        && ledger.turns[0].agentId === 'mockA'
        && actual === expected
        && snap.seq === run.maxEventSeq,
      mergedTurns: snap.projection?.mergedTurns,
      ledgerTurns: ledger.turns.map((t) => ({ agentId: t.agentId, round: t.round, status: t.status, cost: t.cost })),
      textEqual: actual === expected,
      projectionComplete: snap.projection?.complete,
    };
  });

  /* ---------------------------------------------------------------- R5 */
  await test('R5 不变量：所有快照的 seq 都等于 projection.appliedSeq，且不超过事件最大值', async () => {
    // R0–R4 的断言里已逐条检查；这里做一次源码级防回归：不允许出现「用 record.seq 直接当快照 seq」
    const src = fs.readFileSync(path.join(HERE, '..', 'src', 'meeting.mjs'), 'utf8');
    const badPatterns = [
      /mt\.seq\s*=\s*Math\.max\(record\.seq/,
      /mt\.seq\s*=\s*record\.seq/,
    ].filter((re) => re.test(src));
    return {
      pass: badPatterns.length === 0 && src.includes('mt.seq = proj.appliedSeq'),
      forbiddenPatterns: badPatterns.map(String),
      seqAssignment: (src.match(/mt\.seq = [^\n]+/g) ?? []),
    };
  });

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-recon.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-recon',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-recon.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
