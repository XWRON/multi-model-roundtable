/**
 * 事件 → 视图状态 的投影。
 *
 * 硬规则（任务书 §5、§2.9、§6）：
 * - 去重键 eventId，排序键 seq；seq 必须严格递增，出现回退说明重建了流 → 不应用，标记走 snapshot。
 * - 未知 type：忽略并计数，不抛异常、不渲染。
 * - agent_delta 只追加到对应 agentId，并按 turnId 归属到某一次发言。
 * - 冻结显示期间不追加正文，只累计待补字数。
 * - projection.complete=false 时，seq > appliedSeq 的帧必须丢弃并上报。
 */
import type {
  AgentDeltaEvent,
  AgentProgressEvent,
  MeetingEvent,
  MeetingSnapshot,
  PersistenceState,
  TurnResultPayload,
} from '@contract/roundtable.types';
import type { AgentView, Anomaly, MeetingState, TurnView } from './types';
import { initialMeetingState } from './types';

export type MeetingAction =
  | { type: 'reset' }
  | { type: 'snapshot'; snapshot: MeetingSnapshot }
  | { type: 'summary_snapshot'; snapshot: MeetingSnapshot }
  | { type: 'event'; event: MeetingEvent }
  | { type: 'connection'; connection: MeetingState['connection'] }
  | { type: 'unparsable_frame'; detail: string };

const KNOWN_EVENT_TYPES = new Set<string>([
  'meeting_created',
  'budget_warning',
  'round_start',
  'round_end',
  'turn_start',
  'agent_delta',
  'agent_progress',
  'agent_done',
  'agent_aborted',
  'agent_error',
  'agent_skipped',
  'display_held',
  'display_released',
  'meeting_paused',
  'meeting_resumed',
  'turn_gated',
  'user_message',
  'stop_reason',
  'meeting_end',
  'meeting_error',
  'persist_error',
  'persist_recovered',
]);

function anomaly(kind: Anomaly['kind'], detail: string, at: number): Anomaly {
  return { kind, detail, at };
}

function findAgent(state: MeetingState, agentId: string): AgentView | undefined {
  return state.agents.find((x) => x.id === agentId);
}

function patchAgent(
  state: MeetingState,
  agentId: string,
  patch: (a: AgentView) => AgentView,
): MeetingState {
  let hit = false;
  const agents = state.agents.map((a) => {
    if (a.id !== agentId) return a;
    hit = true;
    return patch(a);
  });
  return hit ? { ...state, agents } : state;
}

function upsertTurn(agent: AgentView, turnId: string, patch: (t: TurnView) => TurnView): AgentView {
  const idx = agent.turns.findIndex((t) => t.turnId === turnId);
  if (idx < 0) {
    const created: TurnView = {
      turnId,
      agentId: agent.id,
      round: agent.currentRound,
      text: '',
      status: 'running',
      chars: null,
      ttftMs: null,
      totalMs: null,
      abortLatencyMs: null,
      usage: null,
      cost: null,
      costReason: null,
      costCurrency: null,
      error: null,
      skipReason: null,
      skipScope: null,
      settled: false,
    };
    return { ...agent, turns: [...agent.turns, patch(created)] };
  }
  const turns = agent.turns.slice();
  turns[idx] = patch(turns[idx]);
  return { ...agent, turns };
}

/** 快照整屏重建：正文以快照为准，丢弃此前拼接的一切。 */
function applySnapshot(state: MeetingState, snapshot: MeetingSnapshot): MeetingState {
  const anomalies = state.anomalies.slice();
  const proj = snapshot.projection;
  // 验收 11：seq !== appliedSeq 是服务端 bug，必须上报，不许静默兼容。
  if (proj && snapshot.seq !== proj.appliedSeq) {
    anomalies.push(
      anomaly(
        'snapshot_seq_mismatch',
        `snapshot.seq=${snapshot.seq} 与 projection.appliedSeq=${proj.appliedSeq} 不相等`,
        Date.now(),
      ),
    );
  }
  const ceiling = proj && proj.complete === false ? Math.min(snapshot.seq, proj.appliedSeq) : null;

  const agents: AgentView[] = snapshot.agents.map((a) => ({
    id: a.id,
    name: a.name,
    status: a.status,
    text: a.text,
    snapshotText: a.text,
    inFlightTurnId: a.turnId,
    currentRound: a.currentRound,
    heldChars: a.heldChars,
    usage: a.usage,
    cost: a.cost,
    costReason: a.costReason,
    costCurrency: a.costCurrency,
    turnCount: a.turnCount,
    // 快照不给每次发言的边界，正文以 text 为准；turns 留给事件流重建。
    turns: [],
    skippedReason: a.status === 'skipped' ? null : null,
    lastError: null,
  }));

  return {
    ...state,
    meetingId: snapshot.meetingId,
    status: snapshot.status,
    topic: snapshot.topic,
    createdAt: snapshot.createdAt,
    maxRounds: snapshot.maxRounds,
    interjections: snapshot.interjections,
    displayHeld: snapshot.displayHeld,
    meetingPaused: snapshot.meetingPaused,
    stop: snapshot.stop,
    budget: snapshot.budget,
    persistence: snapshot.persistence,
    projection: snapshot.projection,
    models: snapshot.models,
    agents,
    summary: snapshot.summary ?? null,
    attachments: snapshot.attachments ?? [],
    // 整屏重建：时间线与事件派生状态全部丢弃，不许拿旧 buffer 继续拼。
    timeline: [],
    budgetWarnings: state.budgetWarnings,
    lastSeq: snapshot.seq,
    appliedSeqCeiling: ceiling,
    seenEventIds: new Set<string>(),
    unknownTypeCount: 0,
    unknownTypes: [],
    anomalies,
    endCounts: null,
    sawMeetingEnd: false,
    needsSnapshotRebuild: false,
    gatedWaiting: 0,
    stopReasonEvent: null,
    meetingError: null,
  };
}

function appendDelta(state: MeetingState, ev: AgentDeltaEvent): MeetingState {
  const target = findAgent(state, ev.agentId);
  if (!target) return state;

  // 冻结显示期间不得追加正文（否则「暂停显示」就没有意义）。
  if (state.displayHeld) {
    return {
      ...patchAgent(state, ev.agentId, (a) => ({ ...a, heldChars: a.heldChars + ev.text.length })),
      anomalies: [
        ...state.anomalies,
        anomaly('delta_while_held', `冻结期间收到 agent_delta（agent=${ev.agentId}, seq=${ev.seq}）`, ev.at),
      ],
    };
  }

  return patchAgent(state, ev.agentId, (a) => {
    const next = { ...a, text: a.text + ev.text };
    if (!ev.turnId) return next;
    return {
      ...next,
      turns: upsertTurn(next, ev.turnId, (t) => ({
        ...t,
        text: t.text + ev.text,
        round: ev.round ?? t.round,
      })).turns,
    };
  });
}

function applyProgress(state: MeetingState, ev: AgentProgressEvent): MeetingState {
  // 只有字数，没有文本：绝不渲染正文。
  return patchAgent(state, ev.agentId, (a) => ({
    ...a,
    heldChars: ev.heldChars,
    inFlightTurnId: ev.turnId ?? a.inFlightTurnId,
  }));
}

function settleTurn(
  state: MeetingState,
  p: TurnResultPayload,
  status: 'done' | 'aborted',
): MeetingState {
  return patchAgent(state, p.agentId, (a) => {
    const next: AgentView = {
      ...a,
      status,
      usage: p.usage,
      cost: p.cost,
      costReason: p.costReason,
      costCurrency: p.costCurrency,
      inFlightTurnId: a.inFlightTurnId === p.turnId ? null : a.inFlightTurnId,
      heldChars: status === 'done' ? 0 : a.heldChars,
    };
    return {
      ...next,
      turns: upsertTurn(next, p.turnId, (t) => ({
        ...t,
        status,
        chars: p.chars,
        ttftMs: p.ttftMs,
        totalMs: p.totalMs,
        abortLatencyMs: p.abortLatencyMs,
        usage: p.usage,
        cost: p.cost,
        costReason: p.costReason,
        costCurrency: p.costCurrency,
        round: p.round,
        settled: true,
      })).turns,
    };
  });
}

function applyEvent(state: MeetingState, ev: MeetingEvent): MeetingState {
  const summary = state.summary;
  if (ev.type === 'turn_start' && ev.purpose === 'summary') {
    return summary ? {
      ...state, summary: { ...summary, turnId: ev.turnId, status: 'running' },
    } : state;
  }
  if (summary?.turnId && 'turnId' in ev && ev.turnId === summary.turnId) {
    switch (ev.type) {
      case 'agent_delta':
        // The final snapshot supplies held output, including content a reload already saw.
        return state.displayHeld ? state : { ...state, summary: { ...summary, text: summary.text + ev.text } };
      case 'agent_done':
        return { ...state, summary: { ...summary, status: 'completed' } };
      case 'agent_aborted':
        return { ...state, summary: { ...summary, status: 'cancelled' } };
      case 'agent_error':
        return { ...state, summary: { ...summary, status: 'failed', error: { code: ev.code, message: ev.message } } };
      case 'agent_progress':
        return state;
    }
  }
  switch (ev.type) {
    case 'meeting_created': {
      const existing = new Set(state.agents.map((a) => a.id));
      const added: AgentView[] = ev.agents
        .filter((id) => !existing.has(id))
        .map((id) => ({
          id,
          name: id,
          status: 'idle',
          text: '',
          inFlightTurnId: null,
          currentRound: null,
          heldChars: 0,
          usage: null,
          cost: null,
          costReason: null,
          costCurrency: null,
          turnCount: 0,
          turns: [],
          skippedReason: null,
          lastError: null,
        }));
      return {
        ...state,
        topic: ev.topic,
        maxRounds: ev.maxRounds,
        budget: ev.budget,
        agents: [...state.agents, ...added],
      };
    }

    case 'budget_warning': {
      const dup = state.budgetWarnings.some((w) => w.code === ev.code && w.message === ev.message);
      if (dup) return state;
      const { eventId: _e, seq: _s, meetingId: _m, type: _t, at: _a, ...warning } = ev;
      return { ...state, budgetWarnings: [...state.budgetWarnings, warning] };
    }

    case 'round_start':
      return {
        ...state,
        status: state.status === 'IDLE' || state.status === 'INITIALIZING' ? 'DISCUSSING' : state.status,
        timeline: [...state.timeline, { kind: 'round_start', round: ev.round, at: ev.at }],
      };

    case 'round_end':
      return { ...state, timeline: [...state.timeline, { kind: 'round_end', round: ev.round, at: ev.at }] };

    case 'turn_start':
      return patchAgent(state, ev.agentId, (a) => {
        const next: AgentView = {
          ...a,
          status: 'running',
          inFlightTurnId: ev.turnId,
          currentRound: ev.round,
          turnCount: ev.turnCount,
        };
        return {
          ...next,
          turns: upsertTurn(next, ev.turnId, (t) => ({ ...t, round: ev.round, startedAt: ev.at, status: 'running' })).turns,
        };
      });

    case 'agent_delta':
      return appendDelta(state, ev);

    case 'agent_progress':
      return applyProgress(state, ev);

    case 'agent_done':
      return settleTurn(state, ev, 'done');

    case 'agent_aborted':
      return settleTurn(state, ev, 'aborted');

    case 'agent_error':
      return patchAgent(state, ev.agentId, (a) => {
        const next: AgentView = {
          ...a,
          status: 'error',
          lastError: { code: ev.code, message: ev.message },
          inFlightTurnId: a.inFlightTurnId === ev.turnId ? null : a.inFlightTurnId,
        };
        return {
          ...next,
          turns: upsertTurn(next, ev.turnId, (t) => ({
            ...t,
            status: 'error',
            error: { code: ev.code, message: ev.message },
            round: ev.round,
            settled: true,
          })).turns,
        };
      });

    case 'agent_skipped':
      // skip 没有 Turn，也不产生 turnId；只标记参与者与原因。
      return patchAgent(state, ev.agentId, (a) => ({
        ...a,
        status: 'skipped',
        skippedReason: ev.reason,
        inFlightTurnId: null,
      }));

    case 'display_held':
      return { ...state, displayHeld: true };

    case 'display_released':
      return {
        ...state,
        displayHeld: false,
        agents: state.agents.map((a) => ({ ...a, heldChars: 0 })),
      };

    case 'meeting_paused':
      return {
        ...state,
        status: 'PAUSED',
        meetingPaused: true,
        timeline: [...state.timeline, { kind: 'notice', text: ev.note, at: ev.at }],
      };

    case 'meeting_resumed':
      return { ...state, meetingPaused: false, status: ev.restoredStatus, gatedWaiting: 0 };

    case 'turn_gated':
      return {
        ...state,
        gatedWaiting: ev.waiting,
        timeline: [...state.timeline, { kind: 'turn_gated', waiting: ev.waiting, at: ev.at }],
      };

    case 'user_message':
      return {
        ...state,
        interjections: state.interjections + 1,
        timeline: [
          ...state.timeline,
          { kind: 'user_message', text: ev.text, target: ev.target, at: ev.at },
        ],
      };

    case 'stop_reason':
      return {
        ...state,
        stopReasonEvent: { reason: ev.reason, code: ev.code, stoppedAt: ev.stoppedAt },
        stop: { reason: ev.reason, code: ev.code, at: ev.stoppedAt, detail: ev.detail },
      };

    case 'meeting_end':
      // 只做收尾动作：切状态、停止计时。**不读金额**（金额一律走 GET /ledger）。
      // 四个计数按可选读，缺失不崩（验收 22）。
      return {
        ...state,
        status: ev.status,
        stop: ev.stop ?? state.stop,
        sawMeetingEnd: true,
        endCounts: {
          doneTurns: ev.doneTurns,
          abortedTurns: ev.abortedTurns,
          errorTurns: ev.errorTurns,
          blockedTurns: ev.blockedTurns,
          costUnknownTurns: ev.costUnknownTurns,
        },
      };

    case 'meeting_error':
      return { ...state, meetingError: { code: ev.code, message: ev.message } };

    case 'persist_error': {
      // 只做状态切换：不弹 modal、不打断阅读。
      const base: PersistenceState = state.persistence ?? {
        degraded: false,
        failures: 0,
        lastError: null,
        lastFailureAt: null,
        recoveredAt: null,
        episodes: 0,
        blockedTurns: 0,
      };
      return {
        ...state,
        persistence: { ...base, degraded: true, failures: ev.failures, lastError: ev.message },
      };
    }

    case 'persist_recovered': {
      const base: PersistenceState = state.persistence ?? {
        degraded: false,
        failures: 0,
        lastError: null,
        lastFailureAt: null,
        recoveredAt: null,
        episodes: 0,
        blockedTurns: 0,
      };
      return {
        ...state,
        persistence: {
          ...base,
          degraded: false,
          failures: ev.failures,
          recoveredAt: ev.recoveredAt,
        },
      };
    }

    default:
      return state;
  }
}

export function meetingReducer(state: MeetingState, action: MeetingAction): MeetingState {
  switch (action.type) {
    case 'reset':
      return { ...initialMeetingState, seenEventIds: new Set<string>() };

    case 'connection':
      return { ...state, connection: action.connection };

    case 'unparsable_frame':
      return {
        ...state,
        anomalies: [...state.anomalies, anomaly('unparsable_frame', action.detail, Date.now())],
      };

    case 'snapshot':
      return applySnapshot(state, action.snapshot);

    case 'summary_snapshot':
      if (action.snapshot.meetingId !== state.meetingId || action.snapshot.seq < (state.lastSeq ?? 0)) return state;
      return { ...state, summary: action.snapshot.summary ?? null };

    case 'event': {
      const ev = action.event;
      if (state.needsSnapshotRebuild) return state;

      // 去重：eventId 见过就丢弃。
      if (state.seenEventIds.has(ev.eventId)) return state;

      // 受损记录模式：seq > appliedSeq 的帧必须丢弃并上报（防御自家 mock / 代理缓存）。
      if (state.appliedSeqCeiling !== null && ev.seq > state.appliedSeqCeiling) {
        return {
          ...state,
          anomalies: [
            ...state.anomalies,
            anomaly(
              'seq_beyond_applied',
              `丢弃 seq=${ev.seq}（> appliedSeq=${state.appliedSeqCeiling}，type=${ev.type}）`,
              ev.at,
            ),
          ],
        };
      }

      // seq 必须严格递增；回退说明流被重建 → 走 snapshot，不应用这一帧。
      if (state.lastSeq !== null && ev.seq <= state.lastSeq) {
        return {
          ...state,
          needsSnapshotRebuild: true,
          anomalies: [
            ...state.anomalies,
            anomaly('seq_regression', `seq=${ev.seq} 不大于 lastSeq=${state.lastSeq}（type=${ev.type}）`, ev.at),
          ],
        };
      }

      // 未知 type：忽略并计数。
      if (!KNOWN_EVENT_TYPES.has(ev.type)) {
        const unknownTypes = state.unknownTypes.includes(ev.type)
          ? state.unknownTypes
          : [...state.unknownTypes, ev.type];
        return {
          ...state,
          lastSeq: ev.seq,
          seenEventIds: new Set(state.seenEventIds).add(ev.eventId),
          unknownTypeCount: state.unknownTypeCount + 1,
          unknownTypes,
          anomalies: [
            ...state.anomalies,
            anomaly('unknown_event_type', `忽略未知事件类型 ${ev.type}（seq=${ev.seq}）`, ev.at),
          ],
        };
      }

      const seen = new Set(state.seenEventIds);
      seen.add(ev.eventId);
      const next = applyEvent({ ...state, lastSeq: ev.seq, seenEventIds: seen }, ev);
      return next;
    }

    default:
      return state;
  }
}
