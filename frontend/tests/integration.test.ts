/**
 * 集成测试：前端 api 层 + SSE 层 打真实的 phase05 服务端（上游为本地 mock 桩）。
 *
 * 覆盖任务书里必须「抓包 / 真实链路」才能判的条目：
 * - 首次连接不带游标，首帧是 event: snapshot；
 * - 重连只发 Last-Event-ID 头；
 * - 建会只落库（IDLE），start 才开跑；
 * - 会议结束后控制端点 409 meeting_finished；
 * - 400 invalid_last_event_id 带 reason（服务端真实行为，前端按 reason 分支）；
 * - 账本只有 byCurrency + unknown，没有跨币种求和字段。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MeetingEvent, MeetingSnapshot, SseFrame } from '@contract/roundtable.types';
import { createApi } from '../src/api/endpoints';
import { requestJson, ApiError } from '../src/api/http';
import { connectEvents, SseConnectError } from '../src/api/sse';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8791;
const MOCK_PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess | null = null;

const api = createApi({
  request: <T>(method: 'GET' | 'POST', p: string, body?: unknown, signal?: AbortSignal) =>
    requestJson<T>(BASE, method, p, body, signal).then((r) => r.body),
});

function startUpstream(): Promise<void> {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [path.join(here, 'integration', 'boot.mjs')], {
      env: { ...process.env, PORT: String(PORT), MOCK_PORT: String(MOCK_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => reject(new Error('上游启动超时')), 15000);
    child.stdout?.on('data', (buf: Buffer) => {
      if (String(buf).includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (buf: Buffer) => {
      const s = String(buf);
      if (s.trim()) process.stderr.write(`[upstream] ${s}`);
    });
    child.on('exit', (code) => reject(new Error(`上游退出：${code}`)));
  });
}

async function drainMeeting(meetingId: string, timeoutMs = 20000): Promise<{
  frames: SseFrame[];
  snapshot: MeetingSnapshot | null;
  events: MeetingEvent[];
}> {
  const ac = new AbortController();
  const frames: SseFrame[] = [];
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    await connectEvents({
      baseUrl: BASE,
      meetingId,
      cursor: null, // 首次连接：不带任何游标
      onFrame: (f) => frames.push(f),
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const snapshot = frames.find((f) => f.kind === 'snapshot');
  return {
    frames,
    snapshot: snapshot && snapshot.kind === 'snapshot' ? snapshot.snapshot : null,
    events: frames.filter((f) => f.kind === 'event').map((f) => (f as { kind: 'event'; event: MeetingEvent }).event),
  };
}

describe('真实上游（phase05 服务端 + 本地 mock 桩）', () => {
  let meetingId = '';
  let lastSeq = 0;

  beforeAll(async () => {
    await startUpstream();
  }, 30000);

  afterAll(() => {
    child?.kill('SIGTERM');
  });

  it('GET /api/models 返回参与者与能力声明（无凭据回显）', async () => {
    const res = await api.listModels();
    expect(res.models.length).toBeGreaterThan(0);
    const m = res.models[0];
    expect(typeof m.id).toBe('string');
    expect(typeof m.configured).toBe('boolean');
    expect(m.capabilityRecord).toBeDefined();
    // 响应里不得出现密钥字段
    expect('apiKey' in (m as unknown as Record<string, unknown>)).toBe(false);
  });

  it('两步建会：create 只落库（IDLE），start 才 INITIALIZING', async () => {
    const created = await api.createMeeting({
      topic: '集成测试：两步建会',
      participantIds: ['mockA', 'mockB'],
      maxRounds: 1,
      budget: { amount: 0.5, currency: 'USD', onExceed: 'stop_new_turns' },
    });
    expect(created.status).toBe('IDLE');
    expect(created.meetingId).toBeTruthy();
    meetingId = created.meetingId;

    const snap = await api.getSnapshot(meetingId);
    expect(snap.status).toBe('IDLE');
    expect(snap.seq).toBe(0);

    const started = await api.startMeeting(meetingId, {});
    expect(started.status).toBe('INITIALIZING');
  });

  it('首次连接不带游标：首帧是 event: snapshot', async () => {
    const { frames, snapshot } = await drainMeeting(meetingId, 8000);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0].kind).toBe('snapshot');
    expect(snapshot?.meetingId).toBe(meetingId);
    // 首帧之后可以继续收到事件（如果会议还在跑）
    lastSeq = snapshot?.seq ?? 0;
  }, 30000);

  it('重连只发 Last-Event-ID 头：服务端按游标重放，不重复发 snapshot', async () => {
    const ac = new AbortController();
    const frames: SseFrame[] = [];
    const timer = setTimeout(() => ac.abort(), 5000);
    try {
      await connectEvents({
        baseUrl: BASE,
        meetingId,
        cursor: lastSeq,
        onFrame: (f) => frames.push(f),
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    expect(frames.every((f) => f.kind === 'event')).toBe(true);
  }, 20000);

  it('非法游标：400 invalid_last_event_id 带 reason（前端按 reason 分支，不看 message）', async () => {
    const res = await fetch(`${BASE}/api/meetings/${meetingId}/events`, {
      headers: { 'Last-Event-ID': 'abc', accept: 'text/event-stream' },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; reason: string };
    expect(body.code).toBe('invalid_last_event_id');
    expect(body.reason).toBe('not_integer');
  });

  it('显式游标 0 在窗口未裁剪时是 200（不与「没有游标」混为一谈）', async () => {
    const res = await fetch(`${BASE}/api/meetings/${meetingId}/events`, {
      headers: { 'Last-Event-ID': '0', accept: 'text/event-stream' },
    });
    // 窗口未裁剪 → 200 重放；窗口已裁剪 → 409 replay_unavailable。两者都是契约允许的结果。
    expect([200, 409]).toContain(res.status);
    if (res.status === 409) {
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe('replay_unavailable');
    }
    await res.body?.cancel();
  });

  it('会议结束后：控制端点 409 meeting_finished，账本只有分币种 + unknown', async () => {
    // 等会议自然结束（mock 上游很快）
    const deadline = Date.now() + 20000;
    let status = '';
    while (Date.now() < deadline) {
      const snap = await api.getSnapshot(meetingId);
      status = snap.status;
      if (snap.status === 'COMPLETED' || snap.status === 'ERROR') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(['COMPLETED', 'ERROR']).toContain(status);

    await expect(api.meetingPause(meetingId)).rejects.toBeInstanceOf(ApiError);
    try {
      await api.meetingPause(meetingId);
    } catch (e) {
      expect((e as ApiError).code).toBe('meeting_finished');
      expect((e as ApiError).http).toBe(409);
    }

    const ledger = await api.getLedger(meetingId);
    expect('total' in (ledger as unknown as Record<string, unknown>)).toBe(false);
    expect(ledger.unknown.costIsZero).toBe(false);
    expect(typeof ledger.unknown.turns).toBe('number');
    for (const t of ledger.turns ?? []) {
      if (t.status !== 'skipped') expect(typeof t.turnId).toBe('string');
    }
  }, 40000);

  it('SSE 连接失败（非 200）会被识别为需要 snapshot 重建', async () => {
    const ac = new AbortController();
    await expect(
      connectEvents({
        baseUrl: BASE,
        meetingId: 'm_not_exist',
        cursor: null,
        onFrame: () => undefined,
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(SseConnectError);
  });
});
