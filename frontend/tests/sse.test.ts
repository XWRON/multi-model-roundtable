import { describe, expect, it, vi } from 'vitest';
import { buildEventsRequest, connectEvents, createSseParser, toSseFrame } from '../src/api/sse';

it.each([
  ['', '/api/meetings/meeting-1/events'],
  ['https://roundtable.test/', 'https://roundtable.test/api/meetings/meeting-1/events'],
])('the HTTP event service uses the configured API base %j', async (base, expectedUrl) => {
  vi.resetModules();
  vi.stubEnv('VITE_ROUNDTABLE_MOCK', '0');
  vi.stubEnv('VITE_API_BASE', base);
  const request = vi.fn().mockResolvedValue(new Response(''));
  vi.stubGlobal('fetch', request);
  try {
    const { eventStream } = await import('../src/services');
    await eventStream.connect({
      meetingId: 'meeting-1',
      cursor: null,
      onFrame: vi.fn(),
      signal: new AbortController().signal,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({
      method: 'GET',
      headers: { accept: 'text/event-stream' },
    }));
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it.each([['snapshot-only', true], [null, false], ['unknown', false]])(
  'uses only the explicit snapshot-only mode header (%s)', async (mode, isSnapshotOnly) => {
    const marks: string[] = [];
    const headers = mode ? { 'X-Roundtable-Stream-Mode': mode } : undefined;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      'event: snapshot\ndata: {"meetingId":"m1","status":"DISCUSSING","seq":11}\n\n', { headers },
    )));
    try {
      await connectEvents({
        baseUrl: '', meetingId: 'm1', cursor: null, signal: new AbortController().signal,
        onSnapshotOnly: () => marks.push('snapshot-only'), onFrame: () => marks.push('snapshot'),
      });
      expect(marks).toEqual(isSnapshotOnly ? ['snapshot-only', 'snapshot'] : ['snapshot']);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

describe('SSE 解析', () => {
  it('解析 id/event/data 三行帧，忽略心跳注释行', () => {
    const p = createSseParser();
    const frames = p.feed(': hb\nid: 42\nevent: agent_delta\ndata: {"a":1}\n\n');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ id: '42', event: 'agent_delta', data: '{"a":1}' });
  });

  it('跨 chunk 切分也能拼回来', () => {
    const p = createSseParser();
    expect(p.feed('id: 1\nevent: x\n')).toHaveLength(0);
    const frames = p.feed('data: {"k":2}\n\n');
    expect(frames).toHaveLength(1);
    expect(frames[0].data).toBe('{"k":2}');
  });

  it('多行 data 用换行拼接', () => {
    const p = createSseParser();
    const frames = p.feed('event: e\ndata: line1\ndata: line2\n\n');
    expect(frames[0].data).toBe('line1\nline2');
  });

  it('snapshot 帧没有 id 行也成立', () => {
    const p = createSseParser();
    const frames = p.feed('event: snapshot\ndata: {"meetingId":"m1"}\n\n');
    expect(frames[0].id).toBeNull();
    const f = toSseFrame(frames[0]);
    expect(f?.kind).toBe('snapshot');
  });

  it('无法解析的帧返回 null（调用方计数，不抛异常）', () => {
    expect(toSseFrame({ id: '1', event: 'x', data: 'not json' })).toBeNull();
    expect(toSseFrame({ id: '1', event: 'x', data: '{"no":"type"}' })).toBeNull();
  });
});

describe('游标只发一处', () => {
  it('首次连接不带任何游标：没有 Last-Event-ID 头，也没有 lastEventId 查询参数', () => {
    const { url, headers } = buildEventsRequest('', 'm1', null);
    expect(url).toBe('/api/meetings/m1/events');
    expect(headers['Last-Event-ID']).toBeUndefined();
    expect(url).not.toContain('lastEventId');
  });

  it('重连只发 Last-Event-ID 头，不在查询串里再塞一份（避免 duplicate_param）', () => {
    const { url, headers } = buildEventsRequest('', 'm1', 26);
    expect(headers['Last-Event-ID']).toBe('26');
    expect(url).not.toContain('lastEventId');
  });

  it('空字符串不会被当成显式 0：cursor=null 时什么也不发', () => {
    const { headers } = buildEventsRequest('', 'm1', null);
    expect(Object.keys(headers)).toEqual(['accept']);
  });

  it('meetingId 走 encodeURIComponent', () => {
    const { url } = buildEventsRequest('', 'm 1/2', null);
    expect(url).toBe('/api/meetings/m%201%2F2/events');
  });
});
