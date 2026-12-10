// SSE 客户端：用 node:https/http 直接发请求，以便测量「上游 socket 何时真正关闭」。
// 用 fetch 也能流式，但拿不到 socket close 的时间戳，而「真中止」这件事必须靠这个时间戳证明。

import https from 'node:https';
import http from 'node:http';
import { normalizeUpstreamError } from './errors.mjs';

const now = () => performance.now();
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
// 总流上限。DeepSeek 等厂商默认开启 thinking，reasoning_content 会计入字节但不进正文；
// 长提示（如会议总结）一次思考可能超过 1MB，1MB 会误判成 parse_error。放到 8MB 仍能挡住失控上游。
const MAX_STREAM_BYTES = 8 * 1024 * 1024;

function parseBlock(raw) {
  let event = 'message';
  const data = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return null;
  return { event, data: data.join('\n') };
}

/**
 * @param {object} o
 * @param {string} o.url
 * @param {object} o.headers
 * @param {object|string} o.body
 * @param {AbortSignal} [o.signal]
 * @param {(ev, rec) => void} o.onEvent
 * @returns {Promise<object>} 记录：时间戳、字节数、socket 关闭时刻、usage
 */
export function openSSE({ url, headers = {}, body, signal, onEvent, agent, beforeSend, onSend }) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.username || u.password || (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))) {
      throw new Error('模型端点须使用 HTTPS，本机端点可使用 HTTP');
    }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

    const rec = {
      url,
      requestSentAt: now(),
      statusCode: null,
      sendAttempted: false,
      firstByteAt: null,
      firstTextAt: null,
      lastTextAt: null,
      abortRequestedAt: null,
      abortReason: null,
      socketClosedAt: null,
      responseEndedAt: null,
      /** 是否收到协议级结束标记（OpenAI 的 [DONE] / Anthropic 的 message_stop）。 */
      done: false,
      bytes: 0,
      chunkCount: 0,
      aborted: false,
      error: null,
      usage: null,
      text: '',
      /** 上游最后给出的结束原因；不同厂商取值不同，仅用于内部诊断，不进入契约。 */
      finishReason: null,
      /** reasoning_content / thinking 的字符数：只计数，不保存正文，避免推理文本外泄。 */
      reasoningChars: 0,
      reasoningChunks: 0,
      contentChunks: 0,
    };

    let settled = false;
    let socketRef = null;
    const onSocketClose = () => { rec.socketClosedAt ??= now(); };
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      // 每请求一个 close 观察者，请求结束就解除；否则 keep-alive 复用 socket 时
      // 旧闭包会一条条累积（独立复审实测单 socket 16 个 close 监听器）。
      if (socketRef) {
        socketRef.removeListener('close', onSocketClose);
        socketRef = null;
      }
      resolve(rec);
    };
    const onAbort = () => {
      rec.aborted = true;
      rec.abortRequestedAt = now();
      rec.abortReason = signal?.reason ?? 'aborted';
      req.destroy();
    };

    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        ...(agent ? { agent } : {}),
        headers: {
          accept: 'text/event-stream',
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        rec.statusCode = res.statusCode;
        rec.firstByteAt = now();
        res.setEncoding('utf8');
        const interrupt = () => {
          rec.socketClosedAt ??= now();
          if (!rec.aborted) rec.error ??= { code: 'network_error', message: '上游在响应完成前断开' };
          finish();
        };
        res.on('aborted', interrupt);
        res.on('error', interrupt);

        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errBody = '';
          let errorBytes = 0;
          res.on('data', (d) => {
            if (errorBytes >= MAX_ERROR_BYTES) return;
            const bytes = Buffer.from(d);
            errBody += bytes.subarray(0, MAX_ERROR_BYTES - errorBytes).toString('utf8');
            errorBytes += bytes.length;
          });
          res.on('end', () => {
            // 原始响应只在内存里用于分类，不落库、不进 UI、不进日志正文
            const n = normalizeUpstreamError({ statusCode: res.statusCode, bodyText: errBody });
            rec.error = { code: n.code, message: n.message, statusCode: n.statusCode };
            finish();
          });
          return;
        }

        let buf = '';
        res.on('data', (chunk) => {
          rec.bytes += Buffer.byteLength(chunk);
          rec.chunkCount += 1;
          if (rec.bytes > MAX_STREAM_BYTES) {
            rec.error ??= { code: 'parse_error', message: '上游响应超过大小限制' };
            rec.protocolFailed = true;
            return res.destroy();
          }
          buf = (buf + chunk).replace(/\r\n/g, '\n');
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, idx);
            if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) {
              rec.error ??= { code: 'parse_error', message: '上游事件超过大小限制' };
              rec.protocolFailed = true;
              return res.destroy();
            }
            buf = buf.slice(idx + 2);
            const ev = parseBlock(raw);
            if (!ev) continue;
            try { onEvent(ev, rec); } catch {
              rec.error ??= { code: 'parse_error', message: '无法解析上游事件' };
              rec.protocolFailed = true;
            }
          }
          if (Buffer.byteLength(buf) > MAX_FRAME_BYTES) {
            rec.error ??= { code: 'parse_error', message: '上游事件超过大小限制' };
            rec.protocolFailed = true;
            res.destroy();
          }
        });
        res.on('end', () => {
          if (buf.trim() && !buf.trimStart().startsWith(':')) {
            rec.error ??= { code: 'parse_error', message: '上游事件帧不完整' };
          }
          rec.responseEndedAt ??= now();
          // 保留现有的计时口径；物理 close 若有独立事件会先填，不会被覆盖。
          rec.socketClosedAt ??= now();
          finish();
        });
      },
    );

    // 关键证据：底层 TCP socket 关闭的时刻
    req.on('socket', (socket) => {
      socketRef = socket;
      socket.once('close', onSocketClose);
    });

    req.on('error', (error) => {
      if (rec.firstByteAt == null && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code)) {
        rec.sendAttempted = false;
      }
      rec.socketClosedAt ??= now();
      if (!rec.aborted) rec.error ??= { code: 'network_error', message: '模型连接失败' };
      finish();
    });
    req.on('close', () => {
      if (rec.aborted) {
        rec.socketClosedAt ??= now();
        finish();
        return;
      }
      // 连接在没有 response end / error 的情况下被对端关掉：也必须收口，
      // 否则这个请求注册的 socket close 观察者会一直留到 socket 被销毁。
      if (!settled) {
        rec.socketClosedAt ??= now();
        rec.error ??= { code: 'network_error', message: '模型连接在完成前关闭' };
        finish();
      }
    });

    if (signal?.aborted) {
      onAbort();
      finish();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    // 从这里开始才可能发送请求。写入前的校验或持久化失败可证明未发送 HTTP 请求。
    try {
      beforeSend?.();
    } catch {
      rec.error = { code: 'provider_error', message: '模型请求未发送' };
      req.destroy();
      finish();
      return;
    }
    rec.sendAttempted = true;
    try {
      req.end(payload ?? undefined);
      onSend?.();
    } catch {
      rec.error = { code: 'network_error', message: '模型请求发送失败' };
      req.destroy();
      finish();
    }
  });
}
