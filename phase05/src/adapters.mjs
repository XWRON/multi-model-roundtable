// Adapter 层：唯一允许接触密钥的地方。
// Orchestrator 只调用 streamModel()，不关心厂商差异。

import { openSSE } from './sse.mjs';
import { resolveKey } from './registry.mjs';
import { RequestBudget } from './request-budget.mjs';
import { estimateImageTokens } from './image-tokens.mjs';

/** 只接受有限数字；其余（undefined / null / 字符串 / NaN）一律当作「没拿到」 */
const tokenCount = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const money = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const ERROR_MESSAGES = new Map(Object.entries({
  invalid_model: '厂商不接受当前模型名称',
  invalid_request: '厂商拒绝了模型请求',
  auth_failed: '厂商鉴权失败，请检查本机凭据',
  endpoint_not_found: '厂商模型端点不存在',
  rate_limited: '厂商限流，请稍后再试',
  upstream_5xx: '厂商服务异常',
  network_error: '模型连接失败或在完成前中断',
  parse_error: '模型流的格式或大小超出支持范围',
}));

/**
 * 厂商结束原因的内部统一分类。只用于判断 Turn 终态，不新增任何外部字段/错误码。
 *
 * normal    协议正常完成（OpenAI stop / Anthropic end_turn、stop_sequence）
 * truncated 输出长度限制（仍可能有可见正文）
 * abnormal  厂商过滤、厂商中止、资源不足、工具调用等非正常结束
 * missing   没有 finish_reason（只能依赖 [DONE]/message_stop 等协议标记）
 */
export function classifyFinishReason(reason) {
  if (reason == null || reason === '') return 'missing';
  switch (String(reason)) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
    case 'eos':
      return 'normal';
    case 'length':
    case 'max_tokens':
      return 'truncated';
    case 'content_filter':
    case 'aborted':
    case 'cancelled':
    case 'canceled':
    case 'insufficient_system_resource':
    case 'resource_exhausted':
    case 'tool_calls':
    case 'function_call':
    case 'tool_use':
    case 'refusal':
    case 'safety':
      return 'abnormal';
    default:
      // 未知的非空结束原因不能当成功；宁可显式失败，也不把异常伪装成完成。
      return 'abnormal';
  }
}

/**
 * Usage 归一化。**缺失的必需字段不得补 0**（G1，M2 第 8 条）：
 * 上游只回 `{completion_tokens: 8}` 时，输入 token 是"未知"，不是"0"。
 * 一旦补 0，computeCost 会算出一个小而确定的金额 —— 那是虚构的确定性。
 *
 * 口径：`inputTokens` 与 `outputTokens` 是必需字段，任一缺失/类型异常 →
 * **整段 usage 返回 null**，由 computeCost 归因为 `usage_missing`（冻结契约已有的原因）。
 */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const inputTokens = tokenCount(u.prompt_tokens) ?? tokenCount(u.input_tokens);
  const outputTokens = tokenCount(u.completion_tokens) ?? tokenCount(u.output_tokens);
  if (inputTokens == null || outputTokens == null) return null;

  // 缓存命中是**可选**信息：拿不到就记 null（不能记 0 —— 0 意味着"确认没命中"，会低估费用）。
  const cached = tokenCount(u.prompt_tokens_details?.cached_tokens) ?? tokenCount(u.prompt_cache_hit_tokens);
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: cached != null && cached <= inputTokens ? cached : null,
    totalTokens: tokenCount(u.total_tokens),
    cost: money(u.cost), // OpenRouter 会直接给账单口径
  };
}

function protocolFailure(record) {
  record.protocolFailed = true;
  record.error ??= { code: 'parse_error', message: '模型协议终态矛盾' };
}

function acceptFinish(record, reason) {
  if (reason == null || reason === '') return true;
  if (typeof reason !== 'string' || (record.finishReason != null && record.finishReason !== reason)) {
    protocolFailure(record);
    return false;
  }
  record.finishReason = reason;
  return true;
}

async function streamOpenAICompatible({ model, messages, signal, onDelta, env, beforeSend, onSend, maxOutputTokens }) {
  const key = resolveKey(model, env);
  const url = `${model.baseURL.replace(/\/$/, '')}/chat/completions`;
  return openSSE({
    url,
    signal,
    beforeSend,
    onSend,
    headers: { authorization: `Bearer ${key}`, ...(model.extraHeaders || {}) },
    body: {
      model: model.model,
      messages,
      stream: true,
      stream_options: { include_usage: true }, // 关键：没有它，流式就没有 usage
      temperature: 0.7,
      max_tokens: maxOutputTokens,
      // DeepSeek：thinking 是 {type} 对象；阿里云百炼：enable_thinking 是布尔，
      // 思考强度用 reasoning_effort。未配置的模型两种情况都不出现任何字段。
      ...(model.vendor === '阿里云' && model.thinking
        ? {
            enable_thinking: model.thinking === 'enabled',
            ...(model.thinking === 'enabled' && model.reasoningEffort
              ? { reasoning_effort: model.reasoningEffort } : {}),
          }
        : model.thinking ? { thinking: { type: model.thinking } } : {}),
    },
    onEvent: (ev, r) => {
      if (r.protocolFailed) return;
      if (ev.data === '[DONE]') { r.done = true; return; }
      if (r.done || ev.event === 'message_stop') { protocolFailure(r); return; }
      const json = JSON.parse(ev.data);
      if (json.error || ev.event === 'error') {
        if (r.finishReason) { protocolFailure(r); return; }
        r.protocolFailed = true;
        r.error = { code: json.error?.code || 'provider_error' };
        return;
      }
      const choice = json.choices?.[0];
      const delta = choice?.delta;
      if (r.finishReason && (delta?.content || delta?.reasoning_content || delta?.reasoning
          || (choice && !choice.finish_reason))) { protocolFailure(r); return; }
      if (!acceptFinish(r, choice?.finish_reason)) return;

      // reasoning_content 是「内部推理」通道，不是最终回答：
      // 只计数用于诊断（不保存正文、不回调 onDelta、不写入 agent.text），
      // 否则会把思维链当成模型输出展示给用户。
      // 主字段为空字符串时回退到有效别名，不能因为空串把别名一起丢掉。
      const primaryReasoning = delta?.reasoning_content;
      const aliasReasoning = delta?.reasoning;
      const reasoning = typeof primaryReasoning === 'string' && primaryReasoning
        ? primaryReasoning
        : (typeof aliasReasoning === 'string' ? aliasReasoning : null);
      if (typeof reasoning === 'string' && reasoning) {
        r.reasoningChars += reasoning.length;
        r.reasoningChunks += 1;
      }

      const content = delta?.content;
      if (typeof content === 'string' && content) {
        if (r.firstTextAt == null) r.firstTextAt = performance.now();
        r.lastTextAt = performance.now();
        r.text += content;
        r.contentChunks += 1;
        onDelta(content);
      }

      // 完整 Usage 才能覆盖；后续的部分 Usage 不得把已拿到的完整记录清成 null。
      const nextUsage = normalizeUsage(json.usage);
      if (nextUsage && !r.usage) r.usage = nextUsage;
    },
  });
}

async function streamAnthropic({ model, messages, signal, onDelta, env, beforeSend, onSend, maxOutputTokens }) {
  const key = resolveKey(model, env);
  const url = `${model.baseURL.replace(/\/$/, '')}/v1/messages`;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  return openSSE({
    url,
    signal,
    beforeSend,
    onSend,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: {
      model: model.model,
      max_tokens: maxOutputTokens,
      stream: true,
      ...(system ? { system } : {}),
      messages: messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content })),
    },
    onEvent: (ev, r) => {
      if (r.protocolFailed) return;
      if (ev.data === '[DONE]') { protocolFailure(r); return; }
      const json = JSON.parse(ev.data);
      if (json.type && ev.event !== json.type) { protocolFailure(r); return; }
      if (ev.event === 'message_stop') { r.done = true; return; }
      if (ev.event === 'ping') return;
      if (r.done) { protocolFailure(r); return; }
      if (ev.event === 'error') {
        if (r.finishReason) { protocolFailure(r); return; }
        r.protocolFailed = true;
        r.error = { code: json.error?.type || 'provider_error' };
        return;
      }
      if (r.finishReason && ev.event !== 'message_delta') { protocolFailure(r); return; }
      if (ev.event === 'message_delta' && !acceptFinish(r, json.delta?.stop_reason)) return;
      if (ev.event === 'content_block_delta' && json.delta?.type === 'text_delta' && typeof json.delta.text === 'string') {
        if (r.firstTextAt == null) r.firstTextAt = performance.now();
        r.lastTextAt = performance.now();
        r.text += json.delta.text;
        r.contentChunks += 1;
        onDelta(json.delta.text);
      }
      // Anthropic 的扩展思考同样是内部推理，只计数、不展示。
      if (ev.event === 'content_block_delta' && json.delta?.type === 'thinking_delta' && typeof json.delta.thinking === 'string' && json.delta.thinking) {
        r.reasoningChars += json.delta.thinking.length;
        r.reasoningChunks += 1;
      }
      if (ev.event === 'message_start') {
        // 先记住输入侧，**不要**先拼一个 outputTokens:0 的"完整 usage"——
        // 流在中途断掉时 output 是未知，不是 0。只有 message_delta 到了才组装。
        r.__anthropicInput = {
          inputTokens: tokenCount(json.message?.usage?.input_tokens),
          cachedInputTokens: tokenCount(json.message?.usage?.cache_read_input_tokens),
        };
      }
      if (ev.event === 'message_delta') {
        const inputTokens = r.__anthropicInput?.inputTokens ?? null;
        const outputTokens = tokenCount(json.usage?.output_tokens);
        if (inputTokens != null && outputTokens != null) {
          const cached = r.__anthropicInput.cachedInputTokens;
          r.usage = {
            inputTokens, outputTokens,
            cachedInputTokens: cached != null && cached <= inputTokens ? cached : null,
            totalTokens: null, cost: null,
          };
        }
      }
    },
  });
}

/**
 * 图片附件展开为 OpenAI 兼容的 content parts。
 * - 只对 capabilities.imageInput.value === true 的模型展开；未声明/未知的模型绝不收到 base64。
 * - `images` 是本项目内部字段（不进入冻结契约），只在这里消费，不原样发给厂商。
 * - Anthropic 分支暂不支持数组 content，保持纯文本，避免把未知结构发出去。
 */
export function expandMessages(messages, model) {
  const cap = model?.capabilities?.imageInput ?? model?.capability?.caps?.imageInput;
  const imagesOk = cap?.value === true && model.kind !== 'anthropic';
  return messages.map((message) => {
    const { images, ...rest } = message;
    if (!imagesOk || !Array.isArray(images) || images.length === 0) return rest;
    const parts = [];
    if (typeof message.content === 'string' && message.content) parts.push({ type: 'text', text: message.content });
    for (const image of images) {
      if (!image?.dataBase64 || !image?.mime) continue;
      parts.push({ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.dataBase64}` } });
    }
    if (parts.length === 0) return rest;
    return { ...rest, content: parts };
  });
}

/**
 * 输入 token 估算：文本按 UTF-8 字节（沿用原口径，偏保守）；
 * 图片按像素 patch 估算，绝不把 base64 字节当成 token。
 */
export function estimateInputTokens(messages) {
  // 纯文本路径保持原口径：整条消息数组的 JSON UTF-8 字节数（含键名与结构），
  // 既保守又与既有的预算断言逐字一致。只有出现图片或多模态 content 时才改走逐段估算。
  const hasNonText = messages.some((message) => Array.isArray(message?.images) || Array.isArray(message?.content));
  if (!hasNonText) return Buffer.byteLength(JSON.stringify(messages));

  let tokens = 0;
  const addImage = (buf) => {
    const imageTokens = estimateImageTokens(buf);
    // 解析失败（罕见格式）按 KB 兜底：仍远低于把 base64 当 token 的错误量级。
    tokens += imageTokens ?? Math.max(1, Math.ceil(buf.length / 1024));
  };
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      tokens += Buffer.byteLength(JSON.stringify({ role: message.role, content }));
    } else if (Array.isArray(content)) {
      tokens += Buffer.byteLength(JSON.stringify({ role: message.role }));
      for (const part of content) {
        if (typeof part?.text === 'string') tokens += Buffer.byteLength(JSON.stringify({ type: 'text', text: part.text }));
        if (part?.type === 'image_url') {
          const url = part.image_url?.url ?? '';
          const comma = url.indexOf(',');
          if (url.startsWith('data:') && comma > 0) addImage(Buffer.from(url.slice(comma + 1), 'base64'));
        }
      }
    }
    if (Array.isArray(message?.images)) {
      for (const image of message.images) {
        if (image?.dataBase64) addImage(Buffer.from(image.dataBase64, 'base64'));
      }
    }
  }
  return tokens;
}

export async function streamModel({ model, messages, signal, onDelta, env, budget, beforeSend, onSend, turnId }) {
  const stream = model.kind === 'anthropic' ? streamAnthropic : streamOpenAICompatible;
  const maxOutputTokens = model.maxTokens ?? 1024;
  // 出站 max_tokens 与「预算预留」不是同一个数：阿里云 max_tokens 只限可见回答，
  // 思维链另计。预留必须覆盖 可见回答 + 可能的推理 token，否则会低估最坏费用。
  const reserveOutputTokens = maxOutputTokens + (model.reasoningReserveTokens ?? 0);
  // 先把图片展开成多模态 content，再估算 token：文本按字节、图片按像素 patch。
  // JSON UTF-8 上界加上协议开销。厂商额外注入的 token 或超出输出限制仍可能产生实测超支。
  const outbound = expandMessages(messages, model);
  const inputTokens = estimateInputTokens(outbound) + 256;
  if ((beforeSend || onSend) && (!budget || !beforeSend)) throw new Error('会议请求缺少预算或发送授权');
  const gate = budget ?? new RequestBudget({ allowUnknownPrice: true, maxUnknownCalls: 1 });
  const reserved = gate.reserve({ model: model.model, inputTokens, maxOutputTokens: reserveOutputTokens, tag: turnId,
    priceVerified: model.billing?.priceStatus === 'verified', currency: model.billing?.currency ?? gate.currency });
  if (!reserved.ok) return { budgetDenied: reserved };
  let record;
  try {
    record = await stream({ model, messages: outbound, signal, onDelta, env, maxOutputTokens, beforeSend, onSend });
    return finalizeProtocol(record, model.kind);
  } finally {
    if (record?.sendAttempted) {
      gate.settle(reserved.reservationId, {
        usage: record.usage,
        timedOut: record.abortReason === 'timeout',
        aborted: record.aborted && record.abortReason !== 'timeout',
        failed: !record.aborted && (Boolean(record.error) || record.finishKind === 'abnormal' || !record.text.trim()),
      });
    } else {
      gate.release(reserved.reservationId, { reason: 'provider_not_called' });
    }
  }
}

function finalizeProtocol(record, kind) {
  record.finishKind = classifyFinishReason(record.finishReason);
  // HTTP 响应结束 ≠ 模型协议正常结束。OpenAI 兼容流至少要有 [DONE] 或 finish_reason；
  // Anthropic 至少要有 message_stop。两者都没有时保留正文/Usage，但显式判失败。
  record.protocolComplete = !record.protocolFailed && (record.done || (kind !== 'anthropic' && Boolean(record.finishReason)));
  if (!record.aborted && !record.error && !record.protocolComplete) {
    record.error = { code: 'network_error', message: '模型流在协议结束标记前结束' };
  }
  if (record.error) {
    const message = ERROR_MESSAGES.get(record.error.code);
    record.error = {
      code: message ? record.error.code : 'provider_error',
      message: message ?? '厂商未能完成本次模型调用',
    };
  }
  return record;
}
