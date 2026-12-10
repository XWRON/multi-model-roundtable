/**
 * 场景注入（仅用于验收项的边界覆盖）。
 *
 * 严格区分两类数据：
 * - **契约样本**：contract/fixtures/*.json，原样使用（见 fixtures.ts）。
 * - **注入变体**：本文件。每个场景都标明「哪些字段来自哪份真实记录、哪些是注入的」。
 *   凡是契约样本里没有的形状（例如 500 persist_failed、seq > appliedSeq 的幽灵帧），
 *   都必须在这里显式登记，不允许在组件或 api 层偷偷造数据。
 */
import type { MeetingSnapshot, PersistenceState, SnapshotProjection } from '@contract/roundtable.types';
import lifecycleRecord from '../../../../phase05/test/v111-restart-lifecycle.json';
import { fixtureSnapshot } from './fixtures';

type LifecycleResults = Array<{ name: string; detail: Record<string, unknown> }>;

function lifecycleCase(prefix: string): Record<string, unknown> {
  const results = (lifecycleRecord as unknown as { results: LifecycleResults }).results;
  const hit = results.find((r) => r.name.startsWith(prefix));
  if (!hit) throw new Error(`phase05/test/v111-restart-lifecycle.json 里找不到 ${prefix}`);
  return hit.detail;
}

function persistenceFrom(v: unknown): PersistenceState {
  const p = v as PersistenceState;
  return {
    degraded: p.degraded,
    failures: p.failures,
    lastError: p.lastError,
    lastFailureAt: p.lastFailureAt,
    recoveredAt: p.recoveredAt,
    episodes: p.episodes,
    blockedTurns: p.blockedTurns,
  };
}

function projectionFrom(v: unknown): SnapshotProjection {
  const p = v as SnapshotProjection;
  return {
    complete: p.complete,
    appliedSeq: p.appliedSeq,
    missingSeqs: p.missingSeqs,
    unapplied: p.unapplied,
    reasons: p.reasons,
    mergedTurns: p.mergedTurns,
  };
}

export interface Scenario {
  name: string;
  /** 给用户看的说明（会显示在页面顶部的「上游说明」里）。 */
  description: string;
  /** 数据来源声明。 */
  provenance: string;
  snapshot: MeetingSnapshot;
  /** 建会是否注入 500 persist_failed。 */
  createFails500?: boolean;
  /** 启动是否注入 500 persist_failed。 */
  startFails500?: boolean;
  /** 事件流是否注入一帧 seq > appliedSeq 的幽灵帧（验收 15）。 */
  injectGhostFrame?: boolean;
  /** 事件流连接是否直接回放 409 replay_unavailable。 */
  forceReplayUnavailable?: boolean;
}

const recorded: Scenario = {
  name: 'recorded',
  description: '契约样本原样回放：一场已结束（COMPLETED）的会议。',
  provenance: 'contract/fixtures/snapshot.response.json + events.sample.jsonl + ledger.response.json',
  snapshot: fixtureSnapshot,
};

function l2Damaged(): Scenario {
  const d = lifecycleCase('L2');
  const stop = d.stopAfterRestart as MeetingSnapshot['stop'];
  return {
    name: 'l2-damaged',
    description:
      '受损记录（只读）：persistence 全零 + projection.complete=false + status=ERROR + stop.reason=process_restart。',
    provenance:
      'projection / status / stop / persistence 取自 phase05/test/v111-restart-lifecycle.json 的 L2 记录；' +
      '正文与参与者沿用 contract/fixtures/snapshot.response.json（不同会议，仅用于验证字段组合下的 UI 行为）。',
    snapshot: {
      ...fixtureSnapshot,
      status: 'ERROR',
      stop,
      persistence: persistenceFrom(d.apiAfterRestart),
      projection: projectionFrom(d.projection),
      // 快照 seq 必须等于 appliedSeq（L2 记录里两者都是 17）。
      seq: (d.projection as SnapshotProjection).appliedSeq,
    },
  };
}

function degraded(): Scenario {
  const d = lifecycleCase('L1');
  return {
    name: 'degraded',
    description: '存储降级运行中：persistence.degraded=true，警示条必须常驻。',
    provenance:
      'persistence 取自 phase05/test/v111-restart-lifecycle.json 的 L1 inProcess.degraded 记录；' +
      '其余字段沿用 contract/fixtures/snapshot.response.json。',
    snapshot: {
      ...fixtureSnapshot,
      status: 'DISCUSSING',
      stop: null,
      persistence: persistenceFrom(d.inProcess && (d.inProcess as Record<string, unknown>).degraded),
    },
  };
}

function blocked(): Scenario {
  const d = lifecycleCase('L3');
  return {
    name: 'blocked-turns',
    description: '降级收场：blockedTurns>0 + status=ERROR + stop.reason=persistence_degraded。',
    provenance:
      'persistence / stop / projection 取自 phase05/test/v111-restart-lifecycle.json 的 L3 记录；' +
      '其余字段沿用 contract/fixtures/snapshot.response.json。',
    snapshot: {
      ...fixtureSnapshot,
      status: 'ERROR',
      stop: {
        reason: 'persistence_degraded',
        code: 'persistence_degraded',
        at: Date.now(),
        detail: { note: '存储降级期间拒绝启动新 Turn' },
      },
      persistence: persistenceFrom(d.inProcessPersistence),
      projection: projectionFrom(d.projectionAfterRestart),
      seq: (d.projectionAfterRestart as SnapshotProjection).appliedSeq,
    },
  };
}

export const SCENARIOS: Record<string, Scenario> = {
  recorded,
  'l2-damaged': l2Damaged(),
  degraded: degraded(),
  'blocked-turns': blocked(),
  'create-500': {
    ...recorded,
    name: 'create-500',
    description: '建会返回 500 persist_failed：不许跳转、不许显示「已创建」。',
    provenance: '注入：contract/fixtures 没有 persist_failed 样本，响应体按契约错误信封 {ok:false, code} 构造。',
    createFails500: true,
  },
  'start-500': {
    ...recorded,
    name: 'start-500',
    description: '启动返回 500 persist_failed：留在配置页，按钮恢复可点。',
    provenance: '注入：同上。',
    startFails500: true,
  },
  'ghost-frame': {
    ...l2Damaged(),
    name: 'ghost-frame',
    description: '受损模式下注入一帧 seq > appliedSeq：必须被丢弃并上报。',
    provenance: '注入：帧体取自 contract/fixtures/events.sample.jsonl 的第一条，seq 改成 appliedSeq+1。',
    injectGhostFrame: true,
  },
  'sse-409': {
    ...recorded,
    name: 'sse-409',
    description: '事件流连接直接回放 409 replay_unavailable：必须走 snapshot 整屏重建。',
    provenance: 'contract/fixtures/replay-unavailable.response.json 原样回放。',
    forceReplayUnavailable: true,
  },
};

export const DEFAULT_SCENARIO = 'recorded';

export function getScenario(name: string | null | undefined): Scenario {
  if (!name) return SCENARIOS[DEFAULT_SCENARIO];
  return SCENARIOS[name] ?? SCENARIOS[DEFAULT_SCENARIO];
}
