/**
 * fixtures 传输层（ROUNDTABLE_MOCK=1 时启用）。
 *
 * 规则：
 * - 只存在于 services 层；组件里不允许出现 `if (mock)`。
 * - 从 contract/fixtures 读取响应。与当前请求相关的字段使用回放场景的值。
 * - 端点行为（终态守卫、幂等 no-op）按 contract.json 的 behaviors 与任务书 §2.9 的实测结论。
 */
import type {
  CancelTurnResponse,
  DisplayHoldResponse,
  DisplayReleaseResponse,
  EndMeetingResponse,
  InterjectResponse,
  MeetingPauseResponse,
  MeetingResumeResponse,
  SkipResponse,
} from '@contract/roundtable.types';
import type { HttpMethod, JsonClient } from '../../api/endpoints';
import { ApiError } from '../../api/http';
import { SseConnectError } from '../../api/sse';
import type { SseFrame } from '@contract/roundtable.types';
import {
  fixtureEarliestSeq,
  fixtureEvents,
  fixtureLedger,
  fixtureModels,
  fixtureControls,
  fixtureReplayUnavailable,
  fixtureSkipRejections,
  fixtureSkipSuccess,
  fixtureCreateMeeting,
  fixtureStartMeeting,
} from './fixtures';
import type { Scenario } from './scenarios';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 契约样本里不存在的端点：如实报缺口，不造数据。 */
export class MockGapError extends Error {
  readonly endpoint: string;
  constructor(endpoint: string, why: string) {
    super(`mock 无样本：${endpoint} —— ${why}`);
    this.name = 'MockGapError';
    this.endpoint = endpoint;
  }
}

export interface FixtureClientOptions {
  scenario: Scenario;
  /** 每帧之间的模拟延迟（毫秒），用于演示流式；测试里传 0。 */
  frameDelayMs?: number;
}

export function createFixtureClient({ scenario }: FixtureClientOptions): JsonClient {
  const terminal = scenario.snapshot.status === 'COMPLETED' || scenario.snapshot.status === 'ERROR';

  const control = <T>(path: string, build: () => T): T => {
    if (terminal) {
      // 终态守卫（契约 behaviors + 任务书 §2.9 实测 I7）：一律 409 meeting_finished。
      const body = fixtureSkipRejections.meeting_finished?.body ?? { ok: false, code: 'meeting_finished' };
      throw new ApiError(409, body);
    }
    void path;
    return build();
  };

  return {
    async request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
      // ---- 只读端点 ----
      if (method === 'GET' && path === '/api/models') {
        return fixtureModels as unknown as T;
      }
      if (method === 'GET' && /\/api\/meetings\/[^/]+\/snapshot$/.test(path)) {
        return scenario.snapshot as unknown as T;
      }
      if (method === 'GET' && /\/api\/meetings\/[^/]+\/ledger$/.test(path)) {
        return fixtureLedger as unknown as T;
      }

      // ---- 两步建会 ----
      if (method === 'POST' && path === '/api/meetings') {
        if (scenario.createFails500) {
          // 注入：样本里没有 persist_failed，按契约错误信封构造（500 里没有 meetingId）。
          throw new ApiError(500, { ok: false, code: 'persist_failed' });
        }
        return fixtureCreateMeeting as unknown as T;
      }
      if (method === 'POST' && /\/api\/meetings\/[^/]+\/start$/.test(path)) {
        if (scenario.startFails500) {
          throw new ApiError(500, { ok: false, code: 'persist_failed' });
        }
        return fixtureStartMeeting as unknown as T;
      }

      // ---- 控制端点 ----
      if (method === 'POST' && /\/display\/hold$/.test(path)) {
        const res = fixtureControls['display/hold'].success.body as DisplayHoldResponse;
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/display\/release$/.test(path)) {
        // 未冻结时是纯 no-op：200 + {already:true, code:'display_not_held'}（任务书 §2.9 实测）。
        const res = fixtureControls['display/release'].repeat.body as DisplayReleaseResponse;
        return res as unknown as T;
      }
      if (method === 'POST' && /\/meeting\/pause$/.test(path)) {
        const res = fixtureControls['meeting/pause'].success.body as MeetingPauseResponse;
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/meeting\/resume$/.test(path)) {
        const res = fixtureControls['meeting/resume'].success.body as MeetingResumeResponse;
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/end$/.test(path)) {
        const res = fixtureControls.end.success.body as EndMeetingResponse;
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/agent\/[^/]+\/stop$/.test(path)) {
        const agentId = decodeURIComponent(path.split('/agent/')[1].replace(/\/stop$/, ''));
        // turnId 取回放事件流里对应参与者的 turn_start。
        const turn = fixtureEvents.find((e) => e.type === 'turn_start' && e.agentId === agentId);
        const res: CancelTurnResponse = {
          ...(fixtureControls.stop.success.body as CancelTurnResponse),
          agentId,
          turnId: turn && turn.type === 'turn_start' ? turn.turnId : '',
          requestedAt: Date.now(),
        };
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/agent\/[^/]+\/skip$/.test(path)) {
        const res = fixtureSkipSuccess.body as SkipResponse;
        return control(path, () => res) as unknown as T;
      }
      if (method === 'POST' && /\/interject$/.test(path)) {
        const text = (body as { text?: string } | undefined)?.text ?? '';
        if (!text.trim()) {
          const { http, body: error } = fixtureControls.interject.empty;
          throw new ApiError(http, error);
        }
        const recorded = fixtureControls.interject.success.body as InterjectResponse;
        const res: InterjectResponse = { ...recorded, wasBusy: false };
        return control(path, () => res) as unknown as T;
      }

      // 契约里标 contract_only 的端点（participants / 列表 / 历史 / 导出 / web-tasks）：后端必须 404。
      throw new ApiError(404, { ok: false, code: 'not_found' });
    },
  };
}

/* ------------------------------------------------------------------ *
 * 事件流（fixtures 回放）
 * ------------------------------------------------------------------ */

export interface FixtureEventsOptions {
  scenario: Scenario;
  frameDelayMs?: number;
}

export function createFixtureEvents({ scenario, frameDelayMs = 0 }: FixtureEventsOptions) {
  return {
    async connect(opts: {
      meetingId: string;
      cursor: number | null;
      onFrame: (frame: SseFrame) => void;
      signal: AbortSignal;
    }): Promise<void> {
      if (opts.signal.aborted) return;

      if (scenario.forceReplayUnavailable) {
        throw new SseConnectError(
          409,
          'replay_unavailable',
          null,
          fixtureReplayUnavailable.explicitZero.body,
        );
      }

      // 显式游标早于保留窗口 → 409（样本原样回放）。
      if (opts.cursor !== null && opts.cursor < fixtureEarliestSeq - 1) {
        throw new SseConnectError(
          409,
          'replay_unavailable',
          null,
          fixtureReplayUnavailable.explicitZero.body,
        );
      }

      if (opts.cursor === null) {
        // 首次连接不带游标 → 服务端回 event: snapshot 首帧。
        opts.onFrame({ kind: 'snapshot', snapshot: scenario.snapshot });
        await sleep(frameDelayMs);
        if (scenario.injectGhostFrame) {
          // 注入：一帧 seq > appliedSeq，客户端必须丢弃并上报。
          const base = fixtureEvents[0];
          opts.onFrame({
            kind: 'event',
            event: {
              ...base,
              seq: scenario.snapshot.projection.appliedSeq + 1,
              eventId: `${base.eventId}_ghost`,
            } as typeof base,
          });
        }
        return;
      }

      // 从该 seq 之后重放；游标超前 → 200 + 0 帧（不 409、不伪造）。
      const rest = fixtureEvents.filter((e) => e.seq > (opts.cursor as number));
      for (const ev of rest) {
        if (opts.signal.aborted) return;
        opts.onFrame({ kind: 'event', event: ev });
        await sleep(frameDelayMs);
      }
    },
  };
}
