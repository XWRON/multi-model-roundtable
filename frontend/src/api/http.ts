/**
 * HTTP 薄封装。
 *
 * 只做三件事：拼 URL、发请求、把非 2xx 变成 ApiError（保留 code 与原始 body）。
 * 不在这里做任何业务判断 —— 业务判断在 errors.ts 的 code → 动作表里。
 */
import type { ErrorResponse } from '@contract/roundtable.types';

export class ApiError extends Error {
  readonly code: string;
  readonly http: number;
  readonly body: unknown;

  constructor(http: number, body: unknown, fallbackCode = 'network_error') {
    const code = extractCode(body) ?? fallbackCode;
    super(`HTTP ${http} ${code}`);
    this.name = 'ApiError';
    this.http = http;
    this.code = code;
    this.body = body;
  }

  /** 400 invalid_last_event_id 的 reason；其它 code 返回 null。 */
  get reason(): string | null {
    const b = this.body as Record<string, unknown> | null;
    return typeof b?.reason === 'string' ? b.reason : null;
  }

  /** 409 turn_in_flight / skip 拒绝里带的 turnId。 */
  get turnId(): string | null {
    const b = this.body as Record<string, unknown> | null;
    return typeof b?.turnId === 'string' ? b.turnId : null;
  }

  get round(): number | null {
    const b = this.body as Record<string, unknown> | null;
    return typeof b?.round === 'number' ? b.round : null;
  }

  /** 409 ambiguous_endpoint 的 use[]。 */
  get use(): string[] {
    const b = this.body as Record<string, unknown> | null;
    return Array.isArray(b?.use) ? (b.use as string[]) : [];
  }

  /** 400 invalid_budget 的 errors[]。 */
  get errors(): Array<{ code: string; message?: string }> {
    const b = this.body as Record<string, unknown> | null;
    return Array.isArray(b?.errors) ? (b.errors as Array<{ code: string; message?: string }>) : [];
  }

  /** 400 unknown_participant 的 unknown[]。 */
  get unknownIds(): string[] {
    const b = this.body as Record<string, unknown> | null;
    return Array.isArray(b?.unknown) ? (b.unknown as string[]) : [];
  }
}

function extractCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const code = (body as Partial<ErrorResponse>).code;
  return typeof code === 'string' ? code : null;
}

export interface HttpJsonResult<T> {
  status: number;
  body: T;
}

export async function requestJson<T>(
  baseUrl: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<HttpJsonResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    // 网络层失败：不是服务端返回的错误信封，按 network_error 处理（走通用重试）。
    throw new ApiError(0, { ok: false, code: 'network_error', message: String(e) });
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: false, code: 'invalid_request', message: '响应不是 JSON' };
    }
  }

  if (!res.ok) throw new ApiError(res.status, parsed);
  return { status: res.status, body: parsed as T };
}
