/**
 * 会议视图状态。
 *
 * 这里只做「把契约事件投影成 UI 状态」，不做任何调度判断，也不发明字段：
 * 所有字段名与取值都来自 contract/roundtable.types.ts。
 */
import type {
  BudgetSummary,
  BudgetWarning,
  CostReason,
  MeetingSnapshot,
  MeetingStatus,
  ParticipantRunStatus,
  PersistenceState,
  SkipScope,
  SnapshotProjection,
  StopReason,
  Usage,
} from '@contract/roundtable.types';

export type EpochMs = number;

export interface TurnView {
  turnId: string;
  agentId: string;
  round: number | null;
  startedAt?: EpochMs;
  /** 该次发言的正文（按 turnId 归属，同一参与者多轮必须分开）。 */
  text: string;
  status: ParticipantRunStatus;
  chars: number | null;
  ttftMs: number | null;
  totalMs: number | null;
  abortLatencyMs: number | null;
  usage: Usage | null;
  cost: number | null;
  costReason: CostReason | null;
  costCurrency: 'USD' | 'CNY' | null;
  error: { code: string; message: string } | null;
  skipReason: string | null;
  skipScope: SkipScope | null;
  /** 终态事件是否已到（用于「停止这条」是否还可用）。 */
  settled: boolean;
}

export interface AgentView {
  id: string;
  name: string;
  status: ParticipantRunStatus;
  /** 卡片上显示的正文。快照重建后以快照为准；事件流只往后追加。 */
  text: string;
  snapshotText?: string;
  /** 当前在飞 Turn；没有则为 null。「停止这条」只能用它寻址。 */
  inFlightTurnId: string | null;
  currentRound: number | null;
  /** 冻结显示期间积压的未推送字数（只显示字数，不追加正文）。 */
  heldChars: number;
  usage: Usage | null;
  cost: number | null;
  costReason: CostReason | null;
  costCurrency: 'USD' | 'CNY' | null;
  turnCount: number;
  turns: TurnView[];
  /** 被跳过时展示的原因（user_skip / 预算闸门 / persistence_degraded ...）。 */
  skippedReason: string | null;
  /** 最近一次错误（agent_error）。 */
  lastError: { code: string; message: string } | null;
}

export type TimelineItem =
  | { kind: 'round_start'; round: number; at: EpochMs }
  | { kind: 'round_end'; round: number; at: EpochMs }
  | { kind: 'user_message'; text: string; target: string | null; at: EpochMs }
  | { kind: 'turn_gated'; waiting: number; at: EpochMs }
  | { kind: 'notice'; text: string; at: EpochMs };

export interface Anomaly {
  kind:
    | 'seq_regression'
    | 'seq_beyond_applied'
    | 'delta_while_held'
    | 'snapshot_seq_mismatch'
    | 'unparsable_frame'
    | 'unknown_event_type';
  detail: string;
  at: EpochMs;
}

/** meeting_end 的四个计数：**按可选读**（任务书 §6-22：删字段的 fixture 也不能崩）。 */
export interface EndCounts {
  doneTurns?: number;
  abortedTurns?: number;
  errorTurns?: number;
  blockedTurns?: number;
  costUnknownTurns?: number;
}

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'rebuilding'
  | 'snapshot-only'
  | 'offline-snapshot'
  | 'closed'
  | 'failed';

export interface MeetingState {
  meetingId: string | null;
  connection: ConnectionState;
  /** 原始状态值（可能含阶段 1 不可达的值；UI 分支只认 Stage1ReachableStatus）。 */
  status: MeetingStatus | null;
  topic: string;
  createdAt: string | null;
  maxRounds: number;
  interjections: number;
  displayHeld: boolean;
  meetingPaused: boolean;
  stop: { reason: StopReason; code: string | null; at: EpochMs; detail: unknown } | null;
  budget: BudgetSummary | null;
  persistence: PersistenceState | null;
  projection: SnapshotProjection | null;
  // 快照里的参与者元信息；v1.1.3 起服务端附带能力声明（imageInput），用于附件提示。
  models: (MeetingSnapshot['models'][number] & {
    capabilities?: { imageInput?: { value: boolean | null; status: string } } | null;
  })[];
  agents: AgentView[];
  summary: NonNullable<MeetingSnapshot['summary']> | null;
  /** v1.1.2：会议附件元信息（不含正文）。 */
  attachments: NonNullable<MeetingSnapshot['attachments']>;
  timeline: TimelineItem[];
  budgetWarnings: BudgetWarning[];
  /** 已应用的最大 seq；null = 还没收到任何快照/事件。 */
  lastSeq: number | null;
  /** projection.complete=false 时，appliedSeq 是可信前缀的上界。 */
  appliedSeqCeiling: number | null;
  seenEventIds: Set<string>;
  unknownTypeCount: number;
  unknownTypes: string[];
  anomalies: Anomaly[];
  /** meeting_end 的计数快照（只用于收尾动作，不读金额）。 */
  endCounts: EndCounts | null;
  /** 收到过 meeting_end（注意：重启收尾的会议不会补发它）。 */
  sawMeetingEnd: boolean;
  /** seq 出现回退：必须走 snapshot 重建，不许继续拼接。 */
  needsSnapshotRebuild: boolean;
  /** 闸门等待数（turn_gated）。 */
  gatedWaiting: number;
  /** 最近一次 stop_reason 事件。 */
  stopReasonEvent: { reason: StopReason; code: string | null; stoppedAt: EpochMs } | null;
  /** 整场失败兜底（meeting_error）。 */
  meetingError: { code: string; message: string } | null;
}

export const initialMeetingState: MeetingState = {
  meetingId: null,
  connection: 'idle',
  status: null,
  topic: '',
  createdAt: null,
  maxRounds: 1,
  interjections: 0,
  displayHeld: false,
  meetingPaused: false,
  stop: null,
  budget: null,
  persistence: null,
  projection: null,
  models: [],
  agents: [],
  summary: null,
  attachments: [],
  timeline: [],
  budgetWarnings: [],
  lastSeq: null,
  appliedSeqCeiling: null,
  seenEventIds: new Set<string>(),
  unknownTypeCount: 0,
  unknownTypes: [],
  anomalies: [],
  endCounts: null,
  sawMeetingEnd: false,
  needsSnapshotRebuild: false,
  gatedWaiting: 0,
  stopReasonEvent: null,
  meetingError: null,
};
