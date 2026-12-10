/**
 * SSE 解析与连接。
 *
 * 任务书 §2.1 / §2.11 的硬规则全部落在这里：
 * 1. 首次进入会议页：**不带任何游标**（既不发 Last-Event-ID 头，也不拼 lastEventId 查询参数）。
 *    服务端会回 `event: snapshot` 首帧。空字符串虽然服务端也当成「没有游标」，但我们根本不发。
 * 2. 断线重连：只发一处游标 —— `Last-Event-ID: <最后收到的 seq>` 头。不再在查询串里塞第二份
 *    （两个不同值会 400 duplicate_param）。
 * 3. 用 fetch 流式读（不用 EventSource），这样非 200 时能读到响应体里的 code / reason。
 * 4. 读不到响应体、或任何其它非 200 的连接失败：一律按 replay_unavailable 处理（走 snapshot 重建）。
 */
import type { MeetingEvent, MeetingSnapshot, SseFrame } from '@contract/roundtable.types';
import { ApiError } from './http';

/* ------------------------------------------------------------------ *
 * 纯解析器：喂 chunk，吐帧。可单测，不依赖网络。
 * ------------------------------------------------------------------ */

export interface RawSseFrame {
  id: string | null;
  event: string | null;
  data: string;
}

export function createSseParser() {
  let buffer = '';
  let current: { id: string | null; event: string | null; data: string[] } = {
    id: null,
    event: null,
    data: [],
  };

  const flush = (out: RawSseFrame[]) => {
    if (current.data.length === 0 && current.event === null && current.id === null) return;
    out.push({ id: current.id, event: current.event, data: current.data.join('\n') });
    current = { id: null, event: null, data: [] };
  };

  const feed = (chunk: string): RawSseFrame[] => {
    buffer += chunk;
    const out: RawSseFrame[] = [];
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (line === '') {
        flush(out);
        continue;
      }
      if (line.startsWith(':')) continue; // 心跳 `: hb` 等注释行，忽略

      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'id') current.id = value;
      else if (field === 'event') current.event = value;
      else if (field === 'data') current.data.push(value);
      // 其它字段（retry 等）不消费
    }
    return out;
  };

  return { feed, flush: () => { const out: RawSseFrame[] = []; flush(out); return out; } };
}

/** 把原始帧转成契约里的 SseFrame；无法解析的帧返回 null（调用方计数，不抛异常）。 */
export function toSseFrame(raw: RawSseFrame): SseFrame | null {
  if (!raw.data) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(raw.data);
  } catch {
    return null;
  }
  if (raw.event === 'snapshot') {
    return { kind: 'snapshot', snapshot: payload as MeetingSnapshot };
  }
  // 事件帧必须自带 type；缺失时视为无法解析（忽略并计数）。
  const ev = payload as MeetingEvent;
  if (!ev || typeof ev !== 'object' || typeof (ev as { type?: unknown }).type !== 'string') return null;
  return { kind: 'event', event: ev };
}

/* ------------------------------------------------------------------ *
 * 连接
 * ------------------------------------------------------------------ */

export const SSE_STREAM_MODE_HEADER = "X-Roundtable-Stream-Mode";

export interface SseConnectOptions {
  baseUrl: string;
  meetingId: string;
  /** null = 首次连接（不带游标）；number = 断线重连（Last-Event-ID 头）。 */
  cursor: number | null;
  onFrame: (frame: SseFrame) => void;
  onSnapshotOnly?: () => void;
  signal: AbortSignal;
}

/** 非 200 的 SSE 连接失败。code 读不到时按 replay_unavailable 处理。 */
export class SseConnectError extends Error {
  readonly http: number;
  readonly code: string;
  readonly reason: string | null;
  readonly body: unknown;

  constructor(http: number, code: string, reason: string | null, body: unknown) {
    super(`SSE ${http} ${code}`);
    this.name = 'SseConnectError';
    this.http = http;
    this.code = code;
    this.reason = reason;
    this.body = body;
  }
}

export function buildEventsRequest(baseUrl: string, meetingId: string, cursor: number | null) {
  const url = `${baseUrl}/api/meetings/${encodeURIComponent(meetingId)}/events`;
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (cursor !== null) {
    // 游标只发一处：优先头。绝不在查询串里再塞一份（会 duplicate_param）。
    headers['Last-Event-ID'] = String(cursor);
  }
  return { url, headers };
}

export async function connectEvents(opts: SseConnectOptions): Promise<void> {
  const { url, headers } = buildEventsRequest(opts.baseUrl, opts.meetingId, opts.cursor);

  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers, signal: opts.signal });
  } catch (e) {
    if (opts.signal.aborted) return;
    // 连接层失败（断网等）：任务书要求「任何非 200 的 SSE 连接失败都当作 replay_unavailable」。
    throw new SseConnectError(0, 'replay_unavailable', null, { cause: String(e) });
  }

  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const b = body as Record<string, unknown> | null;
    const code = typeof b?.code === 'string' ? b.code : 'replay_unavailable';
    const reason = typeof b?.reason === 'string' ? b.reason : null;
    throw new SseConnectError(res.status, code, reason, body);
  }

  if (!res.body) throw new SseConnectError(res.status, 'replay_unavailable', null, null);

  if (res.headers.get(SSE_STREAM_MODE_HEADER) === 'snapshot-only') opts.onSnapshotOnly?.();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      for (const raw of parser.feed(text)) {
        const frame = toSseFrame(raw);
        if (frame) opts.onFrame(frame);
      }
    }
    for (const raw of parser.flush()) {
      const frame = toSseFrame(raw);
      if (frame) opts.onFrame(frame);
    }
  } catch (e) {
    // 主动 abort（卸载页面 / 主动断开）属于正常结束，不算连接失败。
    if (opts.signal.aborted) return;
    throw e;
  } finally {
    reader.releaseLock();
  }
}

/** 供 UI 层把 SseConnectError / ApiError 统一成「连接失败」判断。 */
export function isReplayUnavailable(e: unknown): boolean {
  if (e instanceof SseConnectError) return e.code === 'replay_unavailable';
  if (e instanceof ApiError) return e.code === 'replay_unavailable';
  return false;
}
