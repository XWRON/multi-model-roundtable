// 错误归一化：上游原始响应只用于分类，绝不整段落库或进 UI。
// 分类结果必须是调度层可判定的稳定 code，message 必须是人可读且已脱敏。

const SECRET_PATTERNS = [
  /\b(sk-[A-Za-z0-9_\-]{6,})/g,
  /\b(Bearer\s+)[A-Za-z0-9._\-]{6,}/gi,
  /\b(api[_-]?key\s*[:=]\s*)[^\s,"}]+/gi,
];

export function scrub(text) {
  if (!text) return '';
  let s = String(text);
  for (const re of SECRET_PATTERNS) s = s.replace(re, (m, p1) => `${p1 && p1.length < 12 ? p1 : ''}[REDACTED]`);
  return s;
}

/** 从任意上游错误体里取出最像「人话」的那一句，取不到就返回 null */
function extractMessage(bodyText) {
  if (!bodyText) return null;
  const t = bodyText.trim();
  let j = null;
  try { j = JSON.parse(t); } catch { /* 非 JSON，可能是纯文本或 HTML */ }
  if (j) {
    const m = j.error?.message || j.message || j.error?.error?.message || j.detail;
    if (typeof m === 'string' && m.trim()) return m.trim();
  }
  if (t.startsWith('<')) return null;          // HTML 错误页：不是人话，不往里塞
  return t.slice(0, 300);
}

/**
 * @param {{statusCode:number|null, bodyText:string|null, kind?:string}} p
 * @returns {{code:string, message:string, statusCode:number|null}}
 */
export function normalizeUpstreamError({ statusCode, bodyText }) {
  const raw = extractMessage(bodyText) || '';
  const msg = scrub(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
  const lower = `${msg} ${bodyText ? String(bodyText).slice(0, 400) : ''}`.toLowerCase();

  // 厂商自带的 error.code 优先级最高：百炼用 model_not_found（404），DeepSeek 用 invalid_request_error（400），
  // 只看状态码会把同一件事归一化成两种结论。
  let providerCode = null;
  try { providerCode = JSON.parse(bodyText || '{}')?.error?.code ?? null; } catch { /* 非 JSON */ }
  if (typeof providerCode === 'string' && /model.*(not.?found|not.?exist|invalid|unsupported)/i.test(providerCode)) {
    return { code: 'invalid_model', message: msg || '模型名不被该厂商接受', statusCode: statusCode ?? null };
  }

  let code;
  switch (statusCode) {
    case 400:
    case 422:
      // 模型名不被接受是最高频的 400，单独成一个 code，便于前端直接提示「去改模型名」
      code = /model/.test(lower) && /(not exist|not found|supported|unknown|invalid)/.test(lower)
        ? 'invalid_model'
        : 'invalid_request';
      break;
    case 401:
    case 403:
      code = 'auth_failed';
      break;
    case 404:
      code = /model/.test(lower) ? 'invalid_model' : 'endpoint_not_found';
      break;
    case 429:
      code = 'rate_limited';
      break;
    default:
      if (statusCode == null) code = 'network_error';
      else if (statusCode >= 500) code = 'upstream_5xx';
      else code = `http_${statusCode}`;
  }

  return {
    code,
    // 丢掉 request_id 这类内部标识？保留它反而便于向厂商报障，且不含凭证。
    message: msg || `上游返回 ${statusCode ?? '无状态码'}`,
    statusCode: statusCode ?? null,
  };
}
