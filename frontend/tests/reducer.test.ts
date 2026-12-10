import { describe, expect, it } from 'vitest';
import type { MeetingEvent, MeetingSnapshot } from '@contract/roundtable.types';
import { meetingReducer } from '../src/state/reducer';
import { initialMeetingState } from '../src/state/types';
import { fixtureSnapshot } from '../src/services/mock/fixtures';
import { SCENARIOS } from '../src/services/mock/scenarios';

const ev = (over: Partial<MeetingEvent> & { type: string; seq: number; eventId: string }) =>
  ({ meetingId: 'm1', at: 1, ...over }) as MeetingEvent;

function base(): ReturnType<typeof meetingReducer> {
  return meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
}

describe('快照整屏重建', () => {
  it('lastSeq = snapshot.seq，且丢弃此前拼接的时间线', () => {
    let s = base();
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'round_start', seq: fixtureSnapshot.seq + 1, eventId: 'r1', round: 1 } as never),
    });
    expect(s.timeline.length).toBeGreaterThan(0);
    s = meetingReducer(s, { type: 'snapshot', snapshot: fixtureSnapshot });
    expect(s.lastSeq).toBe(fixtureSnapshot.seq);
    expect(s.timeline).toHaveLength(0);
  });

  it('snapshot.seq !== projection.appliedSeq 时上报 bug，而不是静默兼容', () => {
    const bad = { ...fixtureSnapshot, seq: fixtureSnapshot.projection.appliedSeq + 1 } as MeetingSnapshot;
    const s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: bad });
    expect(s.anomalies.some((a) => a.kind === 'snapshot_seq_mismatch')).toBe(true);
  });

  it('complete=false 时记录 appliedSeq 上界', () => {
    const s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: SCENARIOS['l2-damaged'].snapshot,
    });
    expect(s.appliedSeqCeiling).toBe(SCENARIOS['l2-damaged'].snapshot.projection.appliedSeq);
  });
});

describe('事件消费规则', () => {
  it('已连接的待启动会议随轮次和暂停事件更新状态，冻结画面独立保留', () => {
    let state: ReturnType<typeof meetingReducer> = { ...initialMeetingState, status: 'IDLE', meetingId: 'm1' };
    const events = [
      ev({ type: 'round_start', seq: 1, eventId: 'r1', round: 1 }),
      ev({ type: 'display_held', seq: 2, eventId: 'd1' }),
      ev({ type: 'meeting_paused', seq: 3, eventId: 'p1', inFlight: [], waiting: 0, note: '' }),
      ev({ type: 'meeting_resumed', seq: 4, eventId: 'p2', restoredStatus: 'DISCUSSING', released: 0 }),
    ];
    const statuses = ['DISCUSSING', 'DISCUSSING', 'PAUSED', 'DISCUSSING'];
    events.forEach((event, index) => {
      state = meetingReducer(state, { type: 'event', event });
      expect(state.status).toBe(statuses[index]);
    });
    expect(state.displayHeld).toBe(true);
    expect(state.meetingPaused).toBe(false);
  });

  it('去重键 eventId：同一事件重复投递只应用一次', () => {
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
    const e = ev({ type: 'round_start', seq: 999, eventId: 'e1', round: 9 } as never);
    s = meetingReducer(s, { type: 'event', event: e });
    const after1 = s.timeline.length;
    s = meetingReducer(s, { type: 'event', event: e });
    expect(s.timeline.length).toBe(after1);
  });

  it('seq 必须严格递增：回退不应用，并标记走 snapshot', () => {
    let s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: { ...fixtureSnapshot, seq: 0, projection: { ...fixtureSnapshot.projection, appliedSeq: 0 } },
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'round_start', seq: 3, eventId: 'x1', round: 1 } as never),
    });
    expect(s.needsSnapshotRebuild).toBe(false);
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'round_start', seq: 2, eventId: 'x2', round: 1 } as never),
    });
    expect(s.needsSnapshotRebuild).toBe(true);
    expect(s.anomalies.some((a) => a.kind === 'seq_regression')).toBe(true);
    // 回退的那一帧没有被应用
    expect(s.timeline.filter((t) => t.kind === 'round_start')).toHaveLength(1);
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'round_start', seq: 4, eventId: 'x3', round: 2 } as never),
    });
    expect(s.lastSeq).toBe(3);
  });

  it('未知 type：忽略并计数，不抛异常', () => {
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
    expect(() => {
      s = meetingReducer(s, {
        type: 'event',
        event: ev({ type: 'brand_new_type', seq: 900, eventId: 'u1' } as never),
      });
    }).not.toThrow();
    expect(s.unknownTypeCount).toBe(1);
    expect(s.unknownTypes).toContain('brand_new_type');
  });

  it('agent_delta 只追加到对应 agentId，并按 turnId 归属', () => {
    let s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: { ...fixtureSnapshot, seq: 0, agents: fixtureSnapshot.agents.map((a) => ({ ...a, text: '', turnCount: 0 })) },
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'turn_start', seq: 1, eventId: 't1', agentId: 'mockA', turnId: 'trn_1', round: 1, turnCount: 1 } as never),
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'agent_delta', seq: 2, eventId: 'd1', agentId: 'mockA', turnId: 'trn_1', text: '甲' } as never),
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'agent_delta', seq: 3, eventId: 'd2', agentId: 'mockA', turnId: 'trn_1', text: '乙' } as never),
    });
    const a = s.agents.find((x) => x.id === 'mockA')!;
    const b = s.agents.find((x) => x.id === 'mockB')!;
    expect(a.text).toBe('甲乙');
    expect(b.text).toBe('');
    expect(a.turns).toHaveLength(1);
    expect(a.turns[0].text).toBe('甲乙');
  });

  it('同一参与者多轮：turnId 不同则分成两次发言', () => {
    let s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: { ...fixtureSnapshot, seq: 0, agents: fixtureSnapshot.agents.map((a) => ({ ...a, text: '' })) },
    });
    for (const [round, turnId, text] of [
      [1, 'trn_1', 'A'],
      [2, 'trn_2', 'B'],
    ] as const) {
      s = meetingReducer(s, {
        type: 'event',
        event: ev({ type: 'turn_start', seq: 2 * round - 1, eventId: `ts${round}`, agentId: 'mockA', turnId, round, turnCount: round } as never),
      });
      s = meetingReducer(s, {
        type: 'event',
        event: ev({ type: 'agent_delta', seq: 2 * round, eventId: `d${round}`, agentId: 'mockA', turnId, text } as never),
      });
    }
    const a = s.agents.find((x) => x.id === 'mockA')!;
    expect(a.turns.map((t) => t.turnId)).toEqual(['trn_1', 'trn_2']);
    expect(a.turns.map((t) => t.text)).toEqual(['A', 'B']);
  });

  it('冻结显示期间不追加正文，只累计待补字数并上报', () => {
    let s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: { ...fixtureSnapshot, seq: 0, displayHeld: true, agents: fixtureSnapshot.agents.map((a) => ({ ...a, text: '' })) },
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'agent_delta', seq: 1, eventId: 'h1', agentId: 'mockA', turnId: null, text: '不该上屏' } as never),
    });
    const a = s.agents.find((x) => x.id === 'mockA')!;
    expect(a.text).toBe('');
    expect(a.heldChars).toBe('不该上屏'.length);
    expect(s.anomalies.some((x) => x.kind === 'delta_while_held')).toBe(true);
  });

  it('agent_progress 只有字数，没有文本', () => {
    let s = meetingReducer(initialMeetingState, {
      type: 'snapshot',
      snapshot: { ...fixtureSnapshot, seq: 0, displayHeld: true, agents: fixtureSnapshot.agents.map((a) => ({ ...a, text: '原文' })) },
    });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'agent_progress', seq: 1, eventId: 'p1', agentId: 'mockA', turnId: 'trn_1', heldChars: 42, displayHeld: true } as never),
    });
    const a = s.agents.find((x) => x.id === 'mockA')!;
    expect(a.heldChars).toBe(42);
    expect(a.text).toBe('原文');
  });

  it('受损模式下 seq > appliedSeq 的帧被丢弃并上报', () => {
    const snap = SCENARIOS['l2-damaged'].snapshot;
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: snap });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'round_start', seq: snap.projection.appliedSeq + 1, eventId: 'ghost', round: 2 } as never),
    });
    expect(s.anomalies.some((a) => a.kind === 'seq_beyond_applied')).toBe(true);
    expect(s.timeline).toHaveLength(0);
  });

  it('meeting_end 的四个计数缺失也不崩（按可选读）', () => {
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
    const partial = {
      eventId: 'me1',
      seq: fixtureSnapshot.seq + 1,
      meetingId: 'm1',
      type: 'meeting_end',
      at: 1,
      status: 'COMPLETED',
      stop: null,
      ledger: fixtureSnapshot.budget as never,
    } as unknown as MeetingEvent;
    expect(() => {
      s = meetingReducer(s, { type: 'event', event: partial });
    }).not.toThrow();
    expect(s.sawMeetingEnd).toBe(true);
    expect(s.endCounts?.doneTurns).toBeUndefined();
  });

  it('persist_error 切降级、persist_recovered 撤降级（只做状态切换）', () => {
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'persist_error', seq: 900, eventId: 'pe', message: '写入失败', failures: 3, degraded: true } as never),
    });
    expect(s.persistence?.degraded).toBe(true);
    expect(s.persistence?.failures).toBe(3);
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'persist_recovered', seq: 901, eventId: 'pr', failures: 3, repairedEvents: 12, fromSeq: 1, recoveredAt: 99 } as never),
    });
    expect(s.persistence?.degraded).toBe(false);
    expect(s.persistence?.recoveredAt).toBe(99);
  });

  it('agent_skipped{persistence_degraded} 不是错误：只标 skipped，不写 lastError', () => {
    let s = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: fixtureSnapshot });
    s = meetingReducer(s, {
      type: 'event',
      event: ev({ type: 'agent_skipped', seq: 900, eventId: 'sk', agentId: 'mockA', round: 2, reason: 'persistence_degraded' } as never),
    });
    const a = s.agents.find((x) => x.id === 'mockA')!;
    expect(a.status).toBe('skipped');
    expect(a.skippedReason).toBe('persistence_degraded');
    expect(a.lastError).toBeNull();
  });
});
