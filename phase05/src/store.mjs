// 仓储层（P1）：业务逻辑只认这一个接口，不认 SQLite 方言。
//
// 两个实现，同签名：
//   MemoryStore  —— 测试与「不想落盘」的场景（默认）
//   SqliteStore  —— 阶段 1 的生产存储（node:sqlite，零第三方依赖）
//
// 为什么保留接口而不是直接调 SQL：迁移 PostgreSQL 时只需实现同一组方法。
// 为此这里刻意不用任何 PG 不兼容/难迁移的东西：
//   主键是 TEXT，不是自增整数；JSON 存 TEXT（不用 JSONB）；不用 RETURNING；
//   不用数组类型；不用 LISTEN/NOTIFY；时间存 ISO 字符串或用整数 seq/at。
//   upsert 只用 `ON CONFLICT ... DO UPDATE`（PG 同样支持）。
//
// 表的意义（与冻结稿 4.7 对应）：
//   meetings  —— 会议行：身份、状态、预算、停止原因、两个暂停开关
//   events    —— (meeting_id, seq) 主键：重放就是 seq > ? 的范围扫描
//   turns     —— 逐轮调用明细（M7 聚合用；账本仍以 ledgers 里的整份为准）
//   ledgers   —— 整份账本快照（含 turns 的对外形态），重启后必须逐字一致
//   snapshots —— 对账快照缓存：重启后 GET /snapshot 不必重放全部事件

import fs from 'node:fs';
import path from 'node:path';

/** 会议列表项的成本摘要：只按币种分列，未知费用单独计轮次，不做汇率折算。 */
function costOf(ledger) {
  const byCurrency = {};
  for (const currency of ['USD', 'CNY']) {
    const row = ledger?.byCurrency?.[currency];
    if (row) byCurrency[currency] = row.knownCost;
  }
  return { byCurrency, unknownTurns: ledger?.unknown?.turns ?? 0 };
}

function listItemOf(rec, ledger) {
  const participants = Array.isArray(rec.participantIds)
    ? rec.participantIds
    : (() => { try { return JSON.parse(rec.participantIds ?? '[]'); } catch { return []; } })();
  return {
    meetingId: rec.meetingId ?? rec.meeting_id,
    topic: rec.topic,
    status: rec.status,
    createdAt: rec.createdAt ?? rec.created_at,
    completedAt: rec.completedAt ?? rec.completed_at ?? null,
    participantCount: participants.length,
    rounds: rec.maxRounds ?? rec.max_rounds,
    cost: costOf(ledger),
  };
}

/** 内存实现：接口与 SQLite 完全一致，用于测试与无落盘模式。 */
export class MemoryStore {
  constructor() {
    this.meetings = new Map();
    this.events = new Map();
    this.ledgers = new Map();
    this.snapshots = new Map();
    this.turns = new Map();
    this.providerTurns = new Map();
    this.recoveredStarts = new Set();
  }

  saveMeeting(rec) {
    const previous = this.meetings.get(rec.meetingId);
    if (rec.status === 'IDLE' && previous
        && (previous.status !== 'IDLE' || previous.startedAt != null || this.recoveredStarts.has(rec.meetingId))) {
      throw new Error('Cannot replace a started meeting with IDLE');
    }
    this.meetings.set(rec.meetingId, structuredClone(rec));
  }
  /**
   * 健康状态的两份一起写（会议行 + 快照）。
   * 内存实现没有磁盘事务，但仍按「全成或全不成」写：先克隆两份，克隆失败就一份都不动，
   * 避免出现「会议行改了、快照没改」的同一类 torn state。签名与 SQLite 保持一致。
   */
  saveHealth(rec, snap) {
    const nextSnap = structuredClone(snap);
    this.saveMeeting(rec);
    this.snapshots.set(rec.meetingId, nextSnap);
  }
  loadMeeting(id) { return this.meetings.get(id) ?? null; }
  hasMeeting(id) { return this.meetings.has(id); }
  meetingIds() { return [...this.meetings.keys()]; }

  /** v1.1.3 会议列表：按创建时间倒序分页，费用只读账本摘要。 */
  listMeetingSummaries({ limit = 50, offset = 0 } = {}) {
    const records = [...this.meetings.values()]
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
        || String(b.meetingId).localeCompare(String(a.meetingId)));
    const slice = records.slice(offset, offset + limit);
    return {
      items: slice.map((rec) => listItemOf(rec, this.ledgers.get(rec.meetingId))),
      hasMore: records.length > offset + limit,
    };
  }

  hasRecoveredStartClaim(id) { return this.recoveredStarts.has(id); }

  claimStart(id, startedAt, snapshot, ledger) {
    const rec = this.meetings.get(id);
    if (this.recoveredStarts.has(id) || rec?.status !== 'IDLE'
        || rec.startedAt != null || rec.completedAt != null || rec.seq > snapshot.seq) return false;
    const nextSnapshot = structuredClone(snapshot);
    const nextLedger = structuredClone(ledger);
    this.saveMeeting({ ...rec, status: 'INITIALIZING', startedAt, seq: snapshot.seq });
    this.snapshots.set(id, nextSnapshot);
    this.ledgers.set(id, nextLedger);
    this.recoveredStarts.add(id);
    return true;
  }

  saveCheckpoint(rec, snapshot, ledger, turns, { ownsStart = false } = {}) {
    if (!ownsStart && this.hasRecoveredStartClaim(rec.meetingId)) throw new Error('会议已由另一个执行对象启动');
    this.saveRecovery(rec, snapshot, ledger, turns);
  }

  saveRecovery(rec, snapshot, ledger, turns) {
    const copies = structuredClone([rec, snapshot, ledger, turns]);
    this.saveMeeting(copies[0]);
    this.snapshots.set(rec.meetingId, copies[1]);
    this.ledgers.set(rec.meetingId, copies[2]);
    this.turns.set(rec.meetingId, copies[3]);
  }

  saveCompletedSummary(id, snapshot, ledger, turns) {
    const record = this.loadMeeting(id);
    if (record?.status !== 'COMPLETED' || record.seq !== snapshot.seq) throw new Error('会议终态已变化');
    const [summary, budget, summaryLedger, summaryTurns] = structuredClone([snapshot.summary, snapshot.budget, ledger, turns]);
    this.snapshots.set(id, { ...this.loadSnapshot(id), summary, budget });
    this.ledgers.set(id, summaryLedger);
    this.turns.set(id, summaryTurns);
  }

  appendEvent(meetingId, ev) {
    const arr = this.events.get(meetingId) ?? [];
    const i = arr.findIndex((e) => e.seq === ev.seq);
    if (i >= 0) arr[i] = structuredClone(ev); else arr.push(structuredClone(ev));
    this.events.set(meetingId, arr);
  }
  /**
   * 批量补写（降级恢复用）。
   * 语义要求：**全成或全不成**——补一半会让「事件序列无缺口」这个前提变成假的。
   * 内存实现天然原子（单线程、无失败点），但仍按批次校验一次。
   */
  appendEvents(meetingId, list) {
    const arr = list ?? [];
    if (arr.length && !arr.every((e) => typeof e?.seq === 'number')) {
      throw new Error('appendEvents: 批量事件缺少 seq');
    }
    for (const ev of arr) this.appendEvent(meetingId, ev);
    return arr.length;
  }
  eventsSince(meetingId, seq) {
    return (this.events.get(meetingId) ?? []).filter((e) => e.seq > seq).sort((a, b) => a.seq - b.seq);
  }
  earliestSeq(meetingId) {
    const a = this.events.get(meetingId) ?? [];
    return a.length ? a.reduce((m, e) => Math.min(m, e.seq), Infinity) : null;
  }

  saveSnapshot(meetingId, snap) { this.snapshots.set(meetingId, structuredClone(snap)); }
  loadSnapshot(meetingId) { return this.snapshots.get(meetingId) ?? null; }

  saveLedger(meetingId, ledger) { this.ledgers.set(meetingId, structuredClone(ledger)); }
  loadLedger(meetingId) { return this.ledgers.get(meetingId) ?? null; }

  saveTurns(meetingId, turns) { this.turns.set(meetingId, structuredClone(turns)); }
  loadTurns(meetingId) { return this.turns.get(meetingId) ?? []; }

  // 建会失败回滚用：一次删掉这场会议的全部痕迹
  deleteMeeting(meetingId) {
    this.providerTurns.delete(meetingId);
    this.recoveredStarts.delete(meetingId);
    this.meetings.delete(meetingId);
    this.events.delete(meetingId);
    this.ledgers.delete(meetingId);
    this.snapshots.delete(meetingId);
    this.turns.delete(meetingId);
  }

  saveProviderTurn(meetingId, turn) {
    let records = this.providerTurns.get(meetingId);
    if (!records) this.providerTurns.set(meetingId, records = new Map());
    const previous = records.get(turn.turnId);
    if (previous?.terminal || (previous && !turn.terminal)) return false;
    records.set(turn.turnId, structuredClone(turn));
    return true;
  }

  loadProviderTurns(meetingId) {
    const records = this.providerTurns.get(meetingId);
    return records ? structuredClone([...records.values()]) : [];
  }

  close() {}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meetings (
  meeting_id      TEXT PRIMARY KEY,
  topic           TEXT NOT NULL,
  status          TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  completed_at    TEXT,
  max_rounds      INTEGER NOT NULL,
  participant_ids TEXT NOT NULL,
  budget_json     TEXT NOT NULL,
  stop_json       TEXT,
  display_held    INTEGER NOT NULL DEFAULT 0,
  meeting_paused  INTEGER NOT NULL DEFAULT 0,
  seq             INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recovered_starts (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(meeting_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS events (
  meeting_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  type       TEXT NOT NULL,
  at         INTEGER NOT NULL,
  payload    TEXT NOT NULL,
  PRIMARY KEY (meeting_id, seq)
);
CREATE TABLE IF NOT EXISTS turns (
  meeting_id   TEXT NOT NULL,
  turn_id      TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  round        INTEGER NOT NULL,
  status       TEXT NOT NULL,
  usage_json   TEXT,
  cost         REAL,
  cost_currency TEXT,
  cost_reason  TEXT,
  ord          INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, turn_id)
);
CREATE TABLE IF NOT EXISTS provider_turns (
  meeting_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  terminal INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (meeting_id, turn_id)
);
CREATE TABLE IF NOT EXISTS ledgers (
  meeting_id  TEXT PRIMARY KEY,
  ledger_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  meeting_id    TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
`;

export class SqliteStore {
  constructor(file = ':memory:') {
    // 延迟 require：没有用到落盘时不该拉起 SQLite（也避免无谓的实验性告警）
    const { DatabaseSync } = require_sqlite();
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);

    this.sql = {
      upsertMeeting: this.db.prepare(`
        INSERT INTO meetings (meeting_id, topic, status, created_at, started_at, completed_at,
                              max_rounds, participant_ids, budget_json, stop_json,
                              display_held, meeting_paused, seq)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(meeting_id) DO UPDATE SET
          topic=excluded.topic, status=excluded.status, started_at=excluded.started_at,
          completed_at=excluded.completed_at, max_rounds=excluded.max_rounds,
          participant_ids=excluded.participant_ids, budget_json=excluded.budget_json,
          stop_json=excluded.stop_json, display_held=excluded.display_held,
          meeting_paused=excluded.meeting_paused, seq=excluded.seq
        WHERE excluded.status <> 'IDLE' OR (
          meetings.status = 'IDLE' AND meetings.started_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM recovered_starts WHERE meeting_id = meetings.meeting_id
          )
        )`),
      getMeeting: this.db.prepare('SELECT * FROM meetings WHERE meeting_id = ?'),
      getRecoveredStart: this.db.prepare('SELECT 1 FROM recovered_starts WHERE meeting_id = ?'),
      putRecoveredStart: this.db.prepare(`
        INSERT INTO recovered_starts (meeting_id)
        SELECT meeting_id FROM meetings
        WHERE meeting_id = ? AND status = 'IDLE' AND started_at IS NULL AND completed_at IS NULL
        ON CONFLICT(meeting_id) DO NOTHING`),
      listMeetings: this.db.prepare('SELECT meeting_id FROM meetings'),
      insertEvent: this.db.prepare(`
        INSERT INTO events (meeting_id, seq, type, at, payload) VALUES (?,?,?,?,?)
        ON CONFLICT(meeting_id, seq) DO UPDATE SET type=excluded.type, at=excluded.at, payload=excluded.payload`),
      eventsSince: this.db.prepare('SELECT payload FROM events WHERE meeting_id = ? AND seq > ? ORDER BY seq ASC'),
      earliest: this.db.prepare('SELECT MIN(seq) AS m FROM events WHERE meeting_id = ?'),
      upsertLedger: this.db.prepare(`
        INSERT INTO ledgers (meeting_id, ledger_json, updated_at) VALUES (?,?,?)
        ON CONFLICT(meeting_id) DO UPDATE SET ledger_json=excluded.ledger_json, updated_at=excluded.updated_at`),
      getLedger: this.db.prepare('SELECT ledger_json FROM ledgers WHERE meeting_id = ?'),
      upsertSnapshot: this.db.prepare(`
        INSERT INTO snapshots (meeting_id, snapshot_json, updated_at) VALUES (?,?,?)
        ON CONFLICT(meeting_id) DO UPDATE SET snapshot_json=excluded.snapshot_json, updated_at=excluded.updated_at`),
      getSnapshot: this.db.prepare('SELECT snapshot_json FROM snapshots WHERE meeting_id = ?'),
      delTurns: this.db.prepare('DELETE FROM turns WHERE meeting_id = ?'),
      delMeeting: this.db.prepare('DELETE FROM meetings WHERE meeting_id = ?'),
      delEvents: this.db.prepare('DELETE FROM events WHERE meeting_id = ?'),
      delLedger: this.db.prepare('DELETE FROM ledgers WHERE meeting_id = ?'),
      delSnapshot: this.db.prepare('DELETE FROM snapshots WHERE meeting_id = ?'),
      insTurn: this.db.prepare(`
        INSERT INTO turns (meeting_id, turn_id, agent_id, round, status, usage_json,
                           cost, cost_currency, cost_reason, ord)
        VALUES (?,?,?,?,?,?,?,?,?,?)`),
      getTurns: this.db.prepare('SELECT * FROM turns WHERE meeting_id = ? ORDER BY ord ASC'),
      insertPendingProviderTurn: this.db.prepare(`
        INSERT INTO provider_turns (meeting_id, turn_id, terminal, payload) VALUES (?, ?, 0, ?)
        ON CONFLICT(meeting_id, turn_id) DO NOTHING`),
      putProviderTurn: this.db.prepare(`
        INSERT INTO provider_turns (meeting_id, turn_id, terminal, payload) VALUES (?, ?, ?, ?)
        ON CONFLICT(meeting_id, turn_id) DO UPDATE SET terminal=excluded.terminal, payload=excluded.payload
        WHERE provider_turns.terminal=0`),
      getProviderTurns: this.db.prepare('SELECT payload FROM provider_turns WHERE meeting_id = ? ORDER BY rowid'),
      delProviderTurns: this.db.prepare('DELETE FROM provider_turns WHERE meeting_id = ?'),
    };
  }

  _upsertMeetingRow(rec) {
    const result = this.sql.upsertMeeting.run(
      rec.meetingId, rec.topic, rec.status, rec.createdAt,
      rec.startedAt ?? null, rec.completedAt ?? null, rec.maxRounds,
      JSON.stringify(rec.participantIds ?? []), JSON.stringify(rec.budget ?? {}),
      rec.stop ? JSON.stringify(rec.stop) : null,
      rec.displayHeld ? 1 : 0, rec.meetingPaused ? 1 : 0, rec.seq ?? 0,
    );
    if (result.changes !== 1) throw new Error('Cannot replace a started meeting with IDLE');
  }

  saveMeeting(rec) { this._upsertMeetingRow(rec); }

  hasRecoveredStartClaim(id) { return Boolean(this.sql.getRecoveredStart.get(id)); }

  meetingIds() { return this.sql.listMeetings.all().map((row) => row.meeting_id); }

  /** v1.1.3 会议列表：一次查询会议行 + 账本摘要，按创建时间倒序。 */
  listMeetingSummaries({ limit = 50, offset = 0 } = {}) {
    const rows = this.db.prepare(`
      SELECT m.meeting_id, m.topic, m.status, m.created_at, m.completed_at,
             m.max_rounds, m.participant_ids, l.ledger_json
      FROM meetings m LEFT JOIN ledgers l ON l.meeting_id = m.meeting_id
      ORDER BY m.created_at DESC, m.meeting_id DESC
      LIMIT ? OFFSET ?
    `).all(limit + 1, offset);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => {
      let ledger = null;
      if (row.ledger_json) { try { ledger = JSON.parse(row.ledger_json); } catch { ledger = null; } }
      return listItemOf({
        meetingId: row.meeting_id, topic: row.topic, status: row.status,
        createdAt: row.created_at, completedAt: row.completed_at,
        maxRounds: row.max_rounds, participantIds: row.participant_ids,
      }, ledger);
    });
    return { items, hasMore };
  }

  _transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* COMMIT may already have ended the transaction. */ }
      throw error;
    }
  }

  claimStart(id, startedAt, snapshot, ledger) {
    return this._transaction(() => {
      const rec = this.loadMeeting(id);
      if (!rec || rec.seq > snapshot.seq || this.sql.putRecoveredStart.run(id).changes !== 1) return false;
      this.saveMeeting({ ...rec, status: 'INITIALIZING', startedAt, seq: snapshot.seq });
      this.saveSnapshot(id, snapshot);
      this.saveLedger(id, ledger);
      return true;
    });
  }

  saveCheckpoint(rec, snapshot, ledger, turns, { ownsStart = false } = {}) {
    this._transaction(() => {
      if (!ownsStart && this.hasRecoveredStartClaim(rec.meetingId)) throw new Error('会议已由另一个执行对象启动');
      this._writeCheckpoint(rec, snapshot, ledger, turns);
    });
  }

  saveRecovery(rec, snapshot, ledger, turns) {
    this._transaction(() => this._writeCheckpoint(rec, snapshot, ledger, turns));
  }

  saveCompletedSummary(id, snapshot, ledger, turns) {
    this._transaction(() => {
      const record = this.loadMeeting(id);
      if (record?.status !== 'COMPLETED' || record.seq !== snapshot.seq) throw new Error('会议终态已变化');
      this.saveSnapshot(id, { ...this.loadSnapshot(id), summary: snapshot.summary, budget: snapshot.budget });
      this.saveLedger(id, ledger);
      this._writeTurns(id, turns);
    });
  }

  _writeCheckpoint(rec, snapshot, ledger, turns) {
    this.saveMeeting(rec);
    this.saveSnapshot(rec.meetingId, snapshot);
    this.saveLedger(rec.meetingId, ledger);
    this._writeTurns(rec.meetingId, turns);
  }

  /**
   * 健康状态提交：会议行 + 快照必须在**同一个事务**里。
   *
   * 为什么不能各写各的：SQLite 默认每条语句自动提交，两次独立写会留下 torn state——
   * 会议行已经是新状态，快照还是旧的 `degraded=true`。重启时 `recover()` 以快照里的
   * persistence 为准（并拿会议行的 seq 对账），于是得到「内存说恢复了、库说还没好」的
   * 两份矛盾历史。宣告恢复之前的那次提交，必须是原子的。
   *
   * 失败 ROLLBACK 并抛出，让 `_persistHealth()` 返回 `{ok:false}`，调用方据此不宣告恢复。
   */
  saveHealth(rec, snap) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._upsertMeetingRow(rec);
      this.sql.upsertSnapshot.run(rec.meetingId, JSON.stringify(snap), new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* 事务可能已自行终止 */ }
      throw e;
    }
  }

  loadMeeting(id) {
    const r = this.sql.getMeeting.get(id);
    if (!r) return null;
    return {
      meetingId: r.meeting_id, topic: r.topic, status: r.status,
      createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at,
      maxRounds: r.max_rounds,
      participantIds: JSON.parse(r.participant_ids),
      budget: JSON.parse(r.budget_json),
      stop: r.stop_json ? JSON.parse(r.stop_json) : null,
      displayHeld: r.display_held === 1, meetingPaused: r.meeting_paused === 1,
      seq: r.seq,
    };
  }

  hasMeeting(id) { return Boolean(this.sql.getMeeting.get(id)); }

  appendEvent(meetingId, ev) {
    this.sql.insertEvent.run(meetingId, ev.seq, ev.type, ev.at, JSON.stringify(ev));
  }

  /**
   * 批量补写：单个事务（BEGIN IMMEDIATE / COMMIT）。
   *
   * 为什么必须是事务：`persist_recovered` 只有在「补写已提交且事后校验无缺口」之后才允许发出，
   * 逐条自动提交会让「提交了一半」的状态无法与「没提交」区分——那正是降级恢复最怕的中间态。
   * 失败直接 ROLLBACK 并抛出，让调用方保持 degraded。
   */
  appendEvents(meetingId, list) {
    const arr = list ?? [];
    if (!arr.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of arr) this.sql.insertEvent.run(meetingId, ev.seq, ev.type, ev.at, JSON.stringify(ev));
      this.db.exec('COMMIT');
      return arr.length;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* 事务可能已自行终止 */ }
      throw e;
    }
  }

  eventsSince(meetingId, seq) {
    return this.sql.eventsSince.all(meetingId, seq).map((r) => JSON.parse(r.payload));
  }

  earliestSeq(meetingId) {
    const r = this.sql.earliest.get(meetingId);
    return r?.m ?? null;
  }

  saveSnapshot(meetingId, snap) {
    this.sql.upsertSnapshot.run(meetingId, JSON.stringify(snap), new Date().toISOString());
  }
  loadSnapshot(meetingId) {
    const r = this.sql.getSnapshot.get(meetingId);
    return r ? JSON.parse(r.snapshot_json) : null;
  }

  saveLedger(meetingId, ledger) {
    this.sql.upsertLedger.run(meetingId, JSON.stringify(ledger), new Date().toISOString());
  }
  loadLedger(meetingId) {
    const r = this.sql.getLedger.get(meetingId);
    return r ? JSON.parse(r.ledger_json) : null;
  }

  saveTurns(meetingId, turns) {
    this._transaction(() => this._writeTurns(meetingId, turns));
  }

  _writeTurns(meetingId, turns) {
    this.sql.delTurns.run(meetingId);
    (turns ?? []).forEach((t, i) => {
      this.sql.insTurn.run(
        meetingId, t.turnId ?? `${meetingId}_${t.agentId}_${t.round}_${i}`, t.agentId, t.round,
        t.status, t.usage ? JSON.stringify(t.usage) : null,
        t.cost ?? null, t.costCurrency ?? null, t.costReason ?? null, i,
      );
    });
  }

  loadTurns(meetingId) {
    return this.sql.getTurns.all(meetingId).map((r) => ({
      turnId: r.turn_id, agentId: r.agent_id, round: r.round, status: r.status,
      usage: r.usage_json ? JSON.parse(r.usage_json) : null,
      cost: r.cost, costCurrency: r.cost_currency, costReason: r.cost_reason,
    }));
  }

  saveProviderTurn(meetingId, turn) {
    const payload = JSON.stringify(turn);
    const result = turn.terminal
      ? this.sql.putProviderTurn.run(meetingId, turn.turnId, 1, payload)
      : this.sql.insertPendingProviderTurn.run(meetingId, turn.turnId, payload);
    return result.changes === 1;
  }

  loadProviderTurns(meetingId) {
    return this.sql.getProviderTurns.all(meetingId).map((row) => JSON.parse(row.payload));
  }

  /** 建会失败回滚：单事务删除这场会议的所有行，避免留下「半场会议」。 */
  deleteMeeting(meetingId) {
    this.db.exec('BEGIN');
    try {
      this.sql.delEvents.run(meetingId);
      this.sql.delProviderTurns.run(meetingId);
      this.sql.delTurns.run(meetingId);
      this.sql.delLedger.run(meetingId);
      this.sql.delSnapshot.run(meetingId);
      this.sql.delMeeting.run(meetingId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}

function require_sqlite() {
  // 用 process.getBuiltinModule 而不是 import：只在真正落盘时才拉起 SQLite
  const get = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule : null;
  if (!get) throw new Error('当前 Node 不支持 node:sqlite（需要 22.5+）；请改用 memory 仓储');
  return get('node:sqlite');
}

export function createStore({ kind = 'memory', file = ':memory:' } = {}) {
  if (kind === 'sqlite') return new SqliteStore(file);
  return new MemoryStore();
}
