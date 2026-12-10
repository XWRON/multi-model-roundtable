/**
 * 会议页控制器：连接、重连、快照重建、控制指令、账本。
 *
 * 关键规则落点：
 * - §2.1 首次连接不带游标；重连只发 Last-Event-ID 头（游标只发一处）。
 * - §2.1 任何非 200 的 SSE 失败 / seq 回退 → GET /snapshot 整屏重建，lastSeq = snapshot.seq，
 *   再从该 seq 续连；**禁止**继续拼接旧 buffer。
 * - §2.9 同一份不完整快照最多自动重连 1 次，之后只给手动「重新加载」。
 * - §2.13 终态以快照 status/stop 为准，不 await meeting_end；账本明细只从 GET /ledger 取。
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Ledger, MeetingEvent, MeetingSnapshot, SkipResponse } from '@contract/roundtable.types';
import { api, eventStream } from '../services';
import { ApiError } from '../api/http';
import { SseConnectError } from '../api/sse';
import { describeError, type ErrorActionDescriptor } from '../api/errors';
import { meetingReducer } from './reducer';
import { initialMeetingState } from './types';
import { isDamaged, isReadonly, isTerminal } from './selectors';

export interface ControlNotice {
  id: number;
  /** 触发这次提示的动作名（停止 / 跳过 / 插话 …）。 */
  source: string;
  code: string;
  descriptor: ErrorActionDescriptor;
  /** 409 turn_in_flight 的 turnId、skip 拒绝的 round 等。 */
  turnId: string | null;
  round: number | null;
  /** 受损模式下控制端点返回 409 meeting_finished 时的专用文案。 */
  readonlyHint: boolean;
}

const MAX_CONSECUTIVE_FAILURES = 5;
const RECONNECT_DELAY_MS = 600;

export function useMeeting(meetingId: string | null) {
  const [state, dispatch] = useReducer(meetingReducer, initialMeetingState);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [notice, setNotice] = useState<ControlNotice | null>(null);
  const [manualReloadRequired, setManualReloadRequired] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const snapshotWriteBlocked = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;

  const abortRef = useRef<AbortController | null>(null);
  const activeStream = useRef<AbortController | null>(null);
  const noticeId = useRef(0);
  const ledgerFetching = useRef(false);

  const pushNotice = useCallback(
    (source: string, err: unknown, extra?: Partial<ControlNotice>) => {
      const code = err instanceof ApiError ? err.code : 'network_error';
      const http = err instanceof ApiError ? err.http : 0;
      const descriptor = describeError(code, http);
      noticeId.current += 1;
      setNotice({
        id: noticeId.current,
        source,
        code,
        descriptor,
        turnId: err instanceof ApiError ? err.turnId : null,
        round: err instanceof ApiError ? err.round : null,
        readonlyHint: false,
        ...extra,
      });
      return descriptor;
    },
    [],
  );

  const refreshLedger = useCallback(async () => {
    if (!meetingId || ledgerFetching.current) return;
    ledgerFetching.current = true;
    try {
      setLedger(await api.getLedger(meetingId));
    } catch (e) {
      pushNotice('读取账本', e);
    } finally {
      ledgerFetching.current = false;
    }
  }, [meetingId, pushNotice]);

  /* ---------------- 连接主循环 ---------------- */
  const runRef = useRef(0);

  useEffect(() => {
    if (!meetingId) return;
    const runId = ++runRef.current;
    const ac = new AbortController();
    abortRef.current = ac;
    snapshotWriteBlocked.current = false;
    dispatch({ type: 'reset' });
    setLedger(null);
    setNotice(null);
    setManualReloadRequired(false);
    setConnectionError(null);

    let cursor: number | null = null; // 首次连接不带游标
    let failures = 0;
    let observedSeq: number | null = null;
    let terminalFrameSeen = false;
    let snapshotCeiling: number | null = null;
    let incompleteAutoReconnectUsed = false;

    const onFrame = (frame: { kind: 'snapshot'; snapshot: MeetingSnapshot } | { kind: 'event'; event: MeetingEvent }) => {
      if (frame.kind === 'snapshot') {
        observedSeq = frame.snapshot.seq;
        snapshotCeiling = frame.snapshot.projection?.complete === false ? frame.snapshot.projection.appliedSeq : null;
        terminalFrameSeen = frame.snapshot.status === 'COMPLETED' || frame.snapshot.status === 'ERROR';
        dispatch({ type: 'snapshot', snapshot: frame.snapshot });
      } else {
        if (frame.event.seq > (observedSeq ?? -1) &&
            (snapshotCeiling === null || frame.event.seq <= snapshotCeiling)) {
          observedSeq = frame.event.seq;
          if (frame.event.type === 'meeting_end') terminalFrameSeen = true;
        }
        dispatch({ type: 'event', event: frame.event });
      }
    };

    const rebuildFromSnapshot = async (): Promise<MeetingSnapshot> => {
      dispatch({ type: 'connection', connection: 'rebuilding' });
      const snap = await api.getSnapshot(meetingId, ac.signal);
      onFrame({ kind: 'snapshot', snapshot: snap });
      return snap;
    };

    const loop = async () => {
      for (;;) {
        if (ac.signal.aborted || runRef.current !== runId) return;
        dispatch({ type: 'connection', connection: 'connecting' });
        const previousSeq = observedSeq ?? -1;
        let snapshotOnly = false;
        try {
          const stream = new AbortController();
          activeStream.current = stream;
          const abortStream = () => stream.abort();
          ac.signal.addEventListener('abort', abortStream, { once: true });
          let received = false;
          try {
            await eventStream.connect({
              meetingId, cursor, signal: stream.signal,
              onSnapshotOnly: () => {
                snapshotOnly = true;
                snapshotWriteBlocked.current = true;
                dispatch({ type: 'connection', connection: 'snapshot-only' });
              },
              onFrame: (frame) => {
                if (!received && !snapshotOnly) {
                  received = true;
                  dispatch({ type: 'connection', connection: 'open' });
                }
                onFrame(frame);
              },
            });
          } finally {
            ac.signal.removeEventListener('abort', abortStream);
            if (activeStream.current === stream) activeStream.current = null;
          }
          if (ac.signal.aborted) return;
          if (stream.signal.aborted || stateRef.current.needsSnapshotRebuild) {
            throw new SseConnectError(0, 'replay_unavailable', null, null);
          }
          // 流结束（服务端关闭）。终态会议就此收尾；否则按重连处理。
          const s = stateRef.current;
          if (terminalFrameSeen || isTerminal(s)) {
            dispatch({ type: 'connection', connection: 'closed' });
            void refreshLedger();
            return;
          }
          if (snapshotOnly) return;
          cursor = observedSeq ?? s.lastSeq;

          // An unmarked EOF is ambiguous. Bound repeated EOFs without forward progress
          // without calling these responses cold projections.
          failures = (observedSeq ?? -1) > previousSeq ? 0 : failures + 1;
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            snapshotWriteBlocked.current = true;
            dispatch({ type: 'connection', connection: 'offline-snapshot' });
            return;
          }
        } catch (e) {
          if (ac.signal.aborted || runRef.current !== runId) return;
          if (snapshotOnly) return;
          failures += 1;

          const mustRebuild =
            e instanceof SseConnectError ||
            stateRef.current.needsSnapshotRebuild ||
            (e instanceof ApiError && e.code === 'replay_unavailable');

          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            setConnectionError('连接连续失败，请手动重试');
            dispatch({ type: 'connection', connection: 'failed' });
            return;
          }

          if (!mustRebuild) {
            cursor = stateRef.current.lastSeq;
            await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
            continue;
          }

          // 400 invalid_last_event_id 属于前端 bug：清掉游标，按 reason 上报，走 snapshot 重连。
          if (e instanceof SseConnectError && e.code === 'invalid_last_event_id') {
            pushNotice('事件流游标', new ApiError(400, { ok: false, code: 'invalid_last_event_id', reason: e.reason }));
          }

          let snapshot: MeetingSnapshot;
          try {
            snapshot = await rebuildFromSnapshot();
            cursor = snapshot.seq;
          } catch (snapErr) {
            failures += 1;
            if (failures >= MAX_CONSECUTIVE_FAILURES) {
              setConnectionError('快照重建失败，请手动重试');
              dispatch({ type: 'connection', connection: 'failed' });
              return;
            }
            await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
            continue;
          }

          // 重连预算：同一份不完整快照最多自动重连 1 次，失败即停，只给手动「重新加载」。
          if (snapshot.projection.complete === false) {
            if (incompleteAutoReconnectUsed) {
              setManualReloadRequired(true);
              dispatch({ type: 'connection', connection: 'failed' });
              return;
            }
            incompleteAutoReconnectUsed = true;
          }

          if (snapshot.status === 'COMPLETED' || snapshot.status === 'ERROR') {
            dispatch({ type: 'connection', connection: 'closed' });
            void refreshLedger();
            return;
          }
          await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
          continue;
        }

        // 未标记的 EOF 沿用游标自动重连，直到取得新进展或耗尽重试。
        await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS));
      }
    };

    void loop();

    return () => {
      ac.abort();
      if (abortRef.current === ac) abortRef.current = null;
    };
  }, [meetingId, pushNotice, refreshLedger, reloadKey]);

  useEffect(() => {
    if (state.needsSnapshotRebuild) activeStream.current?.abort();
  }, [state.needsSnapshotRebuild]);

  /* ---------------- 终态收尾：账本明细只从 GET /ledger 取 ---------------- */
  const terminal = isTerminal(state);
  useEffect(() => {
    if (terminal) void refreshLedger();
  }, [terminal, refreshLedger]);

  useEffect(() => {
    if (state.sawMeetingEnd) void refreshLedger();
  }, [state.sawMeetingEnd, refreshLedger]);

  const hasSummary = Boolean(state.summary);
  useEffect(() => {
    if (!meetingId || !hasSummary || !state.sawMeetingEnd) return;
    const request = new AbortController();
    void api.getSnapshot(meetingId, request.signal).then((snapshot) => {
      if (!request.signal.aborted) dispatch({ type: 'summary_snapshot', snapshot });
    }).catch((error) => {
      if (!request.signal.aborted) pushNotice('读取会议总结', error);
    });
    return () => request.abort();
  }, [hasSummary, meetingId, pushNotice, state.sawMeetingEnd]);

  /* ---------------- 控制指令 ---------------- */
  const guardReadonly = useCallback(
    (source: string): boolean => {
      if (!snapshotWriteBlocked.current && !isReadonly(stateRef.current)) return false;
      noticeId.current += 1;
      setNotice({
        id: noticeId.current,
        source,
        code: 'readonly',
        descriptor: {
          action: 'switch_to_end',
          userMessage: snapshotWriteBlocked.current ? '实时更新不可用，当前仅可查看快照' : '记录不完整，已进入只读',
          isFrontendBug: false,
        },
        turnId: null,
        round: null,
        readonlyHint: true,
      });
      return true;
    },
    [],
  );

  const afterControlError = useCallback(
    (source: string, e: unknown) => {
      const damaged = isDamaged(stateRef.current);
      const code = e instanceof ApiError ? e.code : 'network_error';
      // 验收 20：受损模式下控制端点返回 409 meeting_finished 时，提示「记录不完整，已进入只读」。
      if (damaged && code === 'meeting_finished') {
        pushNotice(source, e, { readonlyHint: true });
        setNotice((prev) =>
          prev
            ? {
                ...prev,
                descriptor: {
                  action: 'switch_to_end',
                  userMessage: '记录不完整，已进入只读',
                  isFrontendBug: false,
                },
              }
            : prev,
        );
        return;
      }
      const d = pushNotice(source, e);
      if (d.action === 'report_and_refresh' || d.action === 'ignore_use_snapshot') {
        void api
          .getSnapshot(meetingId as string)
          .then((snap) => dispatch({ type: 'snapshot', snapshot: snap }))
          .catch(() => undefined);
      }
    },
    [meetingId, pushNotice],
  );

  const controls = useMemo(
    () => ({
      holdDisplay: async () => {
        if (!meetingId || guardReadonly('冻结画面')) return;
        try {
          await api.displayHold(meetingId);
        } catch (e) {
          afterControlError('冻结画面', e);
        }
      },
      releaseDisplay: async () => {
        if (!meetingId || guardReadonly('恢复画面')) return;
        try {
          await api.displayRelease(meetingId);
        } catch (e) {
          afterControlError('恢复画面', e);
        }
      },
      pauseMeeting: async () => {
        if (!meetingId || guardReadonly('暂停发言')) return;
        try {
          await api.meetingPause(meetingId);
        } catch (e) {
          afterControlError('暂停发言', e);
        }
      },
      resumeMeeting: async () => {
        if (!meetingId || guardReadonly('恢复发言')) return;
        try {
          await api.meetingResume(meetingId);
        } catch (e) {
          afterControlError('恢复发言', e);
        }
      },
      endMeeting: async () => {
        if (!meetingId || guardReadonly('结束会议')) return;
        try {
          await api.endMeeting(meetingId);
        } catch (e) {
          afterControlError('结束会议', e);
        }
      },
      /** 「停止这条」：用已知的在飞 turnId 判断可点性；请求路径按契约用 agentId。 */
      stopAgent: async (agentId: string) => {
        if (!meetingId || guardReadonly('停止这条')) return;
        try {
          await api.stopAgent(meetingId, agentId);
        } catch (e) {
          afterControlError('停止这条', e);
        }
      },
      skipAgent: async (agentId: string): Promise<SkipResponse | null> => {
        if (!meetingId || guardReadonly('跳过下一轮')) return null;
        try {
          const res = await api.skipAgent(meetingId, agentId);
          noticeId.current += 1;
          setNotice({
            id: noticeId.current,
            source: '跳过下一轮',
            code: res.code ?? 'ok',
            descriptor: {
              action: 'ignore_use_snapshot',
              // 目标轮以服务端回显的 round / scope 为准，前端不推断。
              userMessage: `已跳过第 ${res.round} 轮（${res.scope === 'next_round' ? '下一轮' : '本轮'}）${res.gated ? '，恢复会议后生效' : ''}`,
              isFrontendBug: false,
            },
            turnId: null,
            round: res.round,
            readonlyHint: false,
          });
          return res;
        } catch (e) {
          afterControlError('跳过下一轮', e);
          return null;
        }
      },
      interject: async (text: string, target: string | null) => {
        if (!meetingId || guardReadonly('插话')) return false;
        try {
          const result = await api.interject(meetingId, { text, target });
          return result.ok === true && result.queued === true;
        } catch (e) {
          afterControlError('插话', e);
          return false;
        }
      },
      manualReload: () => {
        if (meetingId) setReloadKey((key) => key + 1);
      },
      refreshLedger,
      dismissNotice: () => setNotice(null),
    }),
    [meetingId, guardReadonly, afterControlError, pushNotice, refreshLedger],
  );

  return {
    state,
    ledger,
    notice,
    connectionError,
    manualReloadRequired,
    controls,
    damaged: isDamaged(state),
    readonly: isReadonly(state),
  };
}
