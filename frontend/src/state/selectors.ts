/**
 * 派生判断。全部只读状态，不改状态。
 *
 * 受损判定严格按任务书 §2.12：只看 projection.complete、status、stop.reason 三样，
 * **绝不用 persistence.degraded**（重启后它一定是 false）。
 */
import type { Ledger, MeetingSnapshot, Stage1ReachableStatus } from '@contract/roundtable.types';
import type { AgentView, MeetingState } from './types';

export function firstRoundTurn(agent: AgentView) {
  // A delta or terminal frame after a merged snapshot does not prove the full turn.
  return agent.turns.find((turn) => turn.round === 1 && turn.startedAt !== undefined);
}

const STAGE1_REACHABLE: readonly Stage1ReachableStatus[] = [
  'IDLE',
  'INITIALIZING',
  'DISCUSSING',
  'PAUSED',
  'COMPLETED',
  'ERROR',
];

/** 阶段 1 可达白名单；不在白名单里的状态一律走默认分支（不写 UI）。 */
export function reachableStatus(status: MeetingState['status']): Stage1ReachableStatus | null {
  if (!status) return null;
  return (STAGE1_REACHABLE as readonly string[]).includes(status)
    ? (status as Stage1ReachableStatus)
    : null;
}

export function isTerminal(state: MeetingState): boolean {
  return state.status === 'COMPLETED' || state.status === 'ERROR';
}

/** 投影不完整（快照自证为残片）。 */
export function projectionIncomplete(state: MeetingState): boolean {
  return state.projection?.complete === false;
}

/** 受损会议：投影不完整，或 ERROR 且 stop.reason ∈ {process_restart, persistence_degraded}。 */
export function isDamaged(state: MeetingState): boolean {
  if (projectionIncomplete(state)) return true;
  if (state.status !== 'ERROR') return false;
  const reason = state.stop?.reason ?? state.stopReasonEvent?.reason ?? null;
  return reason === 'process_restart' || reason === 'persistence_degraded';
}

export function isSnapshotView(state: MeetingState): boolean {
  return state.connection === "snapshot-only" || state.connection === "offline-snapshot";
}

/** 受损记录和仅快照视图均禁用会议写操作。 */
export function isReadonly(state: MeetingState): boolean {
  return isDamaged(state) || isSnapshotView(state);
}

/** 存储降级（运行中，进程内）：警示条常驻。 */
export function isDegraded(state: MeetingState): boolean {
  return state.persistence?.degraded === true;
}

/** 在飞 Turn（用 turnId 判断，不用 agentId 猜）。 */
export function inFlightTurns(state: MeetingState): Array<{ agentId: string; turnId: string }> {
  return state.agents
    .filter((a) => a.inFlightTurnId !== null && a.status === 'running')
    .map((a) => ({ agentId: a.id, turnId: a.inFlightTurnId as string }));
}

export function hasInFlight(state: MeetingState): boolean {
  return inFlightTurns(state).length > 0;
}

/**
 * skip 可用性：唯一主路径是「暂停会议 → 本轮收尾 → 选参与者跳过下一轮 → 恢复会议」。
 * 目标轮由服务端返回的 round/scope 决定，这里**不推断目标轮**。
 */
export function canSkip(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  if (!state.meetingPaused) return false;
  if (hasInFlight(state)) return false; // 本轮还没收尾
  return true;
}

export function skipDisabledReason(state: MeetingState): string | null {
  if (isSnapshotView(state)) return '实时更新不可用，当前仅可查看快照';
  if (isReadonly(state)) return '记录不完整，已进入只读';
  if (isTerminal(state)) return '会议已结束';
  if (!state.meetingPaused) return '先暂停会议，再选择下一轮要跳过的参与者';
  if (hasInFlight(state)) return '本轮收尾中，收尾后即可选择';
  return null;
}

/** 「停止这条」：必须有一个已知的在飞 turnId。 */
export function canStopAgent(state: MeetingState, agentId: string): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  const a = state.agents.find((x) => x.id === agentId);
  return !!a && a.inFlightTurnId !== null && a.status === 'running';
}

export function canPauseMeeting(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  return state.status === 'DISCUSSING' || state.status === 'INITIALIZING';
}

export function canResumeMeeting(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  return state.meetingPaused;
}

export function canHoldDisplay(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  return !state.displayHeld;
}

export function canReleaseDisplay(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  return state.displayHeld;
}

export function canInterject(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state) || state.summary?.status === 'running') return false;
  return state.status === 'DISCUSSING' || state.status === 'PAUSED' || state.status === 'INITIALIZING';
}

export function canEnd(state: MeetingState): boolean {
  if (isReadonly(state) || isTerminal(state)) return false;
  return state.status !== 'IDLE';
}

/* ------------------------------------------------------------------ *
 * 结束态文案
 * ------------------------------------------------------------------ */

export function stopReasonCopy(state: MeetingState): { title: string; detail: string } | null {
  const reason = state.stop?.reason ?? state.stopReasonEvent?.reason ?? null;
  if (!reason) return null;
  switch (reason) {
    case 'process_restart':
      return {
        title: '会议在服务重启时中断',
        detail: '会议在服务重启时中断，已保留已完成的内容与已花费用',
      };
    case 'persistence_degraded': {
      const n = state.persistence?.blockedTurns ?? state.endCounts?.blockedTurns ?? 0;
      return {
        title: '存储故障导致会议中止',
        detail: `存储故障导致 ${n} 个回合未能开始，已完成的内容已保留`,
      };
    }
    case 'budget_exceeded':
      return {
        title: '预算闸门生效',
        detail: '到达预算后不再启动新发言，但最后一条已开始的回答会跑完，可能超出预算',
      };
    case 'user_end':
      return { title: '会议已结束', detail: '由你手动结束' };
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ *
 * 账本视图模型：分币种分行 + 未知单独一行。**跨币种永不相加**。
 * ------------------------------------------------------------------ */

export interface LedgerRow {
  kind: 'currency' | 'unknown';
  currency: 'USD' | 'CNY' | null;
  /** 已格式化金额（带币种符号）；未知行为 null。 */
  amountText: string | null;
  turns: number;
  budgetText: string | null;
  remainingText: string | null;
}

const SYMBOL: Record<'USD' | 'CNY', string> = { USD: '$', CNY: '¥' };

/** 金额不做四舍五入：服务端保留 8 位，前端原样展示。 */
export function formatMoney(amount: number | null, currency: 'USD' | 'CNY' | null): string | null {
  if (amount === null || currency === null) return null;
  return `${SYMBOL[currency]}${String(amount)}`;
}

export function ledgerRows(ledger: Ledger | null): LedgerRow[] {
  if (!ledger) return [];
  const rows: LedgerRow[] = [];
  for (const currency of ['USD', 'CNY'] as const) {
    const c = ledger.byCurrency?.[currency];
    if (!c) continue;
    rows.push({
      kind: 'currency',
      currency,
      amountText: formatMoney(c.knownCost, currency),
      turns: c.turns,
      budgetText: formatMoney(c.budget, currency),
      remainingText: formatMoney(c.remaining, currency),
    });
  }
  rows.push({
    kind: 'unknown',
    currency: null,
    amountText: null,
    turns: ledger.unknown.turns,
    budgetText: null,
    remainingText: null,
  });
  return rows;
}

/** 诊断浮层里展示的 projection 摘要（原始枚举，不逐条翻译）。 */
export function projectionSummary(state: MeetingState): {
  appliedSeq: number | null;
  reasons: string[];
  unappliedCount: number;
  missingSeqs: number[];
  mergedTurns: number | null;
} {
  const p = state.projection;
  return {
    appliedSeq: p?.appliedSeq ?? null,
    reasons: p?.reasons ?? [],
    unappliedCount: p?.unapplied.length ?? 0,
    missingSeqs: p?.missingSeqs ?? [],
    mergedTurns: p?.mergedTurns ?? null,
  };
}

export function snapshotModelName(snapshot: MeetingSnapshot, agentId: string): string {
  return snapshot.models.find((m) => m.id === agentId)?.name ?? agentId;
}
