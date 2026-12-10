// M1 双存储对照：MemoryStore 与 SqliteStore 跑同一套断言。
//
// 目的不是"再测一遍 SQLite"（那已有 8 个套件），而是防止**两条实现悄悄分叉**：
// 引擎只认端口方法，一旦某个方法只在 SQLite 里正确，内存模式（测试与无落盘模式）就会给出不同结论。
//
//   T1 五类数据往返一致（会议行 / 快照 / 账本 / Turn / 事件）
//   T2 eventsSince 的排序与边界（>seq、不含 seq 本身）
//   T3 appendEvents 原子性：批量里有一条非法 → 一条都不写
//   T4 saveHealth 原子性：快照写失败 → 会议行也不能改
//   T5 saveTurns 是"整体替换"，不是"追加"
//   T6 deleteMeeting 清干净（会议/事件/快照/账本/Turn）
//   T7 SQLite WAL：关闭后重开，数据仍在且 seq 有序
//
// 用法：node tests/m1-store.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(ROOT, '.tmp', `m1-${Date.now()}`);
fs.mkdirSync(dir, { recursive: true });

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - t0, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - t0}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 700));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - t0, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name} -> ${e.message}`);
  }
}

const MEETING = (id) => ({
  meetingId: id, topic: 'M1 对照', status: 'DISCUSSING', createdAt: '2026-12-06T00:00:00.000Z',
  startedAt: '2026-12-06T00:00:01.000Z', completedAt: null, maxRounds: 2,
  participantIds: ['a', 'b'], budget: { amount: 1, currency: 'USD' }, stop: null,
  displayHeld: false, meetingPaused: false, seq: 3,
});
const EV = (seq, type = 'agent_delta') => ({
  seq, eventId: `evt_x_${seq}`, meetingId: 'm1', type, at: 1000 + seq, agentId: 'a', text: `t${seq}`,
});
const SNAP = (degraded = false) => ({
  meetingId: 'm1', seq: 3, status: 'DISCUSSING',
  persistence: { degraded, failures: 0, lastError: null, lastFailureAt: null, recoveredAt: null, episodes: 0, blockedTurns: 0 },
});
const LEDGER = () => ({ meetingId: 'm1', status: 'DISCUSSING', byCurrency: { USD: { knownCost: 0.01, turns: 1 } }, turns: [] });
const TURNS = (n) => Array.from({ length: n }, (_, i) => ({
  turnId: `trn_m1_a_${i + 1}`, agentId: 'a', round: 1, status: 'done', usage: { inputTokens: 1, outputTokens: 2 }, cost: 0.001,
}));

const backends = [
  ['MemoryStore', () => createStore({ kind: 'memory' })],
  ['SqliteStore', () => createStore({ kind: 'sqlite', file: path.join(dir, `t-${Math.random().toString(36).slice(2)}.db`) })],
];

async function main() {
  /* ---------------------------------------------------------------- T1 */
  await test('T1 五类数据往返一致（会议 / 快照 / 账本 / Turn / 事件）', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      s.saveMeeting(MEETING('m1'));
      s.saveSnapshot('m1', SNAP());
      s.saveLedger('m1', LEDGER());
      s.saveTurns('m1', TURNS(2));
      s.appendEvents('m1', [EV(1), EV(2), EV(3)]);
      const got = {
        meeting: s.loadMeeting('m1'),
        snapshot: s.loadSnapshot('m1'),
        ledger: s.loadLedger('m1'),
        turns: s.loadTurns('m1'),
        events: s.eventsSince('m1', 0).map((e) => e.seq),
      };
      detail[name] = {
        meetingTopic: got.meeting?.topic, seq: got.meeting?.seq,
        snapshotSeq: got.snapshot?.seq, ledgerTurns: got.ledger?.byCurrency?.USD?.turns,
        turns: got.turns?.length, events: got.events,
      };
      ok = ok && got.meeting?.topic === 'M1 对照' && got.meeting?.seq === 3
        && got.snapshot?.seq === 3 && got.ledger?.byCurrency?.USD?.turns === 1
        && got.turns?.length === 2 && got.events.join(',') === '1,2,3';
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T2 */
  await test('T2 eventsSince 边界：严格大于 seq、按 seq 升序、seq=0 返回全部', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      s.appendEvent('m1', EV(2));
      s.appendEvent('m1', EV(1));
      s.appendEvent('m1', EV(3));
      const all = s.eventsSince('m1', 0).map((e) => e.seq);
      const after1 = s.eventsSince('m1', 1).map((e) => e.seq);
      const after3 = s.eventsSince('m1', 3).map((e) => e.seq);
      const earliest = s.earliestSeq('m1');
      detail[name] = { all, after1, after3, earliest };
      ok = ok && all.join(',') === '1,2,3' && after1.join(',') === '2,3'
        && after3.length === 0 && earliest === 1;
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T3 */
  await test('T3 appendEvents 原子性：批量里有一条非法 → 一条都不写（两种实现都抛错）', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      let threw = null;
      try {
        s.appendEvents('m1', [EV(1), { ...EV(2), seq: null }, EV(3)]);
      } catch (e) { threw = String(e.message || e); }
      const left = s.eventsSince('m1', 0).map((e) => e.seq);
      detail[name] = { threw: Boolean(threw), left };
      ok = ok && threw && left.length === 0;
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T4 */
  await test('T4 saveHealth 原子性：快照写失败 → 会议行必须一起回滚（两种实现）', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      s.saveMeeting(MEETING('m1'));
      s.saveSnapshot('m1', SNAP(true));
      const before = { status: s.loadMeeting('m1').status, seq: s.loadMeeting('m1').seq, snap: s.loadSnapshot('m1') };

      // 选一个该后端**必然**失败的载荷：
      //   SQLite 走 JSON.stringify → 循环引用会抛；
      //   Memory 走 structuredClone → 函数不可克隆会抛。
      const bad = name === 'SqliteStore'
        ? (() => { const o = { ...SNAP(false) }; o.self = o; return o; })()
        : { ...SNAP(false), fn: () => 1 };

      let threw = null;
      try {
        s.saveHealth({ ...MEETING('m1'), status: 'ERROR', seq: 99 }, bad);
      } catch (e) { threw = String(e.message || e); }

      const after = { status: s.loadMeeting('m1').status, seq: s.loadMeeting('m1').seq, snap: s.loadSnapshot('m1') };
      const unchanged = after.status === before.status && after.seq === before.seq
        && JSON.stringify(after.snap) === JSON.stringify(before.snap);

      // 再用合法载荷写一次：两份必须同时更新
      s.saveHealth({ ...MEETING('m1'), status: 'ERROR', seq: 9 }, SNAP(false));
      const good = { status: s.loadMeeting('m1').status, seq: s.loadMeeting('m1').seq, degraded: s.loadSnapshot('m1').persistence.degraded };

      detail[name] = { threw: Boolean(threw), unchanged, good };
      ok = ok && Boolean(threw) && unchanged && good.status === 'ERROR' && good.seq === 9 && good.degraded === false;
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T5 */
  await test('T5 saveTurns 是整体替换：先 3 条，再写 1 条 → 只剩 1 条', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      s.saveTurns('m1', TURNS(3));
      s.saveTurns('m1', TURNS(1));
      const turns = s.loadTurns('m1');
      detail[name] = { count: turns.length, id: turns[0]?.turnId };
      ok = ok && turns.length === 1 && turns[0].turnId === 'trn_m1_a_1';
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T6 */
  await test('T6 deleteMeeting 清干净：会议/快照/账本/Turn/事件全部读不到', async () => {
    const detail = {};
    let ok = true;
    for (const [name, mk] of backends) {
      const s = mk();
      s.saveMeeting(MEETING('m1'));
      s.saveSnapshot('m1', SNAP());
      s.saveLedger('m1', LEDGER());
      s.saveTurns('m1', TURNS(1));
      s.appendEvent('m1', EV(1));
      s.deleteMeeting('m1');
      const left = {
        meeting: s.loadMeeting('m1'), snapshot: s.loadSnapshot('m1'), ledger: s.loadLedger('m1'),
        turns: s.loadTurns('m1').length, events: s.eventsSince('m1', 0).length,
      };
      detail[name] = {
        meeting: left.meeting, snapshot: left.snapshot, ledger: left.ledger,
        turns: left.turns, events: left.events,
      };
      ok = ok && !left.meeting && !left.snapshot && !left.ledger && left.turns === 0 && left.events === 0;
      s.close();
    }
    return { pass: ok, ...detail };
  });

  /* ---------------------------------------------------------------- T7 */
  await test('T7 SQLite WAL：关闭后重开同一文件，事件仍在且 seq 有序', async () => {
    const file = path.join(dir, 'wal.db');
    const a = createStore({ kind: 'sqlite', file });
    a.saveMeeting(MEETING('m1'));
    a.appendEvents('m1', [EV(5), EV(6)]);
    a.close();

    const b = createStore({ kind: 'sqlite', file });
    const seqs = b.eventsSince('m1', 0).map((e) => e.seq);
    const topic = b.loadMeeting('m1')?.topic;
    const journal = b.db ? b.db.prepare('PRAGMA journal_mode').get() : null;
    b.close();
    return {
      pass: seqs.join(',') === '5,6' && topic === 'M1 对照',
      seqs, topic, journalMode: journal?.journal_mode ?? null,
    };
  });

  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'm1-store.json'), JSON.stringify({
    runAt: new Date().toISOString(), suite: 'm1-store',
    total: results.length, passed: results.length - failed, failed, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
