// 模型注册表：把「模型」和「接入通道」解耦。
// 同一个品牌可以有多个接入配置（DeepSeek API / DeepSeek Web），
// 调度层只认 agentId + billing + capability，不认厂商。
//
// 注意：能力不再在这里「批量声明」。registry 只负责「这个端点怎么调」，
// 能力一律来自 capabilities.mjs 的逐模型三元组声明。

import fs from 'node:fs';
import path from 'node:path';
import { capabilitiesFor, capabilitySummary } from './capabilities.mjs';

// 官方 max_tokens 上限 384K（393216）。超出或非整数一律拒绝启动，避免「配了但没生效」。
const MAX_OUTPUT_TOKENS_LIMIT = 393_216;

function optionalPositiveInt(env, name, { min = 1, max = MAX_OUTPUT_TOKENS_LIMIT } = {}) {
  const raw = env?.[name];
  if (raw == null || String(raw).trim() === '') return undefined;
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} 必须是 ${min}–${max} 之间的整数（当前值：${JSON.stringify(raw)}）`);
  }
  return n;
}

function optionalThinking(env, name) {
  const raw = env?.[name];
  if (raw == null || String(raw).trim() === '') return undefined;
  const v = String(raw).trim();
  if (v !== 'enabled' && v !== 'disabled') {
    throw new Error(`${name} 只能是 enabled 或 disabled（当前值：${JSON.stringify(raw)}）`);
  }
  return v;
}

function optionalEnum(env, name, allowed) {
  const raw = env?.[name];
  if (raw == null || String(raw).trim() === '') return undefined;
  const v = String(raw).trim();
  if (!allowed.includes(v)) {
    throw new Error(`${name} 只能是 ${allowed.join(' / ')}（当前值：${JSON.stringify(raw)}）`);
  }
  return v;
}

// 阿里云百炼的「思考预算」不是出站 max_tokens 的一部分：官方文档明确
// max_tokens 只限可见回答，思维链单独由 thinking_budget / reasoning_effort 控制。
// 因此预算预留必须把这段可能计费的推理 token 一并算进去。
const QWEN_REASONING_BUDGET = { low: 4096, medium: 16384, xhigh: 262144 };

export function loadEnv(dir = process.cwd()) {
  const p = path.join(dir, '.env');
  if (!fs.existsSync(p)) return {};
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}

/**
 * @param {object} env
 * @param {{includeMock?: boolean}} opts
 */
/**
 * 把 models.json 的用户配置合并进 registry：
 * - disabled 里的 id 一律隐藏（对 .env 模型等价于“删除”，但 .env 本身不改）；
 * - config.models 追加为运行时模型，能力按 厂商×模型×通道 三元组查表，未登记即 unknown；
 * - id 冲突时以 .env 模型为准，避免用户配置覆盖已有凭据来源。
 */
export function applyModelConfig(models, config = {}, env = {}) {
  const disabled = new Set(config.disabled ?? []);
  const out = models
    .filter((model) => !disabled.has(model.id))
    .map((model) => ({ ...model, source: model.source ?? 'env' }));
  for (const entry of config.models ?? []) {
    if (!entry?.id || disabled.has(entry.id) || out.some((model) => model.id === entry.id)) continue;
    const capability = capabilitiesFor({ vendor: entry.vendor, modelId: entry.model, channel: 'api' });
    out.push({
      ...entry,
      providerType: entry.providerType ?? 'api',
      channel: entry.channel ?? 'api',
      kind: entry.kind ?? 'openai-compatible',
      apiKeyEnv: entry.apiKeyEnv,
      capability,
      capabilities: capabilitySummary(capability),
      billing: capability.billing,
      source: 'config',
    });
  }
  return out;
}

export function buildRegistry(env = {}, { includeMock = false } = {}) {
  const models = [];
  const push = (m) => {
    const cap = capabilitiesFor({ vendor: m.vendor, modelId: m.model, channel: m.channel });
    models.push({ ...m, capability: cap, capabilities: capabilitySummary(cap), billing: cap.billing });
  };

  // DeepSeek 的两个参与者实例共享同一组输出参数：
  // - maxTokens 同时决定「出站 max_tokens」与 RequestBudget 的预留上限（adapters.mjs:234-236）；
  // - 不设 DEEPSEEK_THINKING 时完全走厂商默认（当前为开启），绝不私自关闭思考。
  const deepseekMaxTokens = optionalPositiveInt(env, 'DEEPSEEK_MAX_TOKENS');
  const deepseekThinking = optionalThinking(env, 'DEEPSEEK_THINKING');

  if (env.DEEPSEEK_API_KEY) {
    push({
      id: 'deepseek', name: 'DeepSeek', vendor: 'DeepSeek',
      providerType: 'api', channel: 'api', kind: 'openai-compatible',
      baseURL: 'https://api.deepseek.com', model: env.DEEPSEEK_MODEL || 'deepseek-flash',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      maxTokens: deepseekMaxTokens, thinking: deepseekThinking,
    });
  }

  // 同一厂商的第二条独立模型配置：证明调度层对多个真实端点并发无假设——它证明不了「跨厂商」。
  if (env.DEEPSEEK_API_KEY && env.DEEPSEEK_MODEL_2) {
    push({
      id: 'deepseek2', name: 'DeepSeek-2', vendor: 'DeepSeek',
      providerType: 'api', channel: 'api', kind: 'openai-compatible',
      baseURL: 'https://api.deepseek.com', model: env.DEEPSEEK_MODEL_2,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      maxTokens: deepseekMaxTokens, thinking: deepseekThinking,
    });
  }

  if (env.OPENAI_API_KEY) {
    push({
      id: 'openai', name: 'OpenAI', vendor: 'OpenAI',
      providerType: 'api', channel: 'api', kind: 'openai-compatible',
      baseURL: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      model: env.OPENAI_MODEL || 'gpt-6.1-terra',
      apiKeyEnv: 'OPENAI_API_KEY',
    });
  }

  if (env.DASHSCOPE_API_KEY) {
    // 官方默认：qwen3.8 系列默认开启思考（reasoning_effort=xhigh，thinking_budget 默认 131072）。
    // 这里不擅自改默认，只允许通过 env 显式选择；未设 DASHSCOPE_THINKING 时完全不传该字段。
    const dashscopeMaxTokens = optionalPositiveInt(env, 'DASHSCOPE_MAX_TOKENS');
    const dashscopeThinking = optionalThinking(env, 'DASHSCOPE_THINKING');
    const dashscopeEffort = optionalEnum(env, 'DASHSCOPE_REASONING_EFFORT', ['low', 'medium', 'xhigh']);
    // 只用于「预算预留」：出站 max_tokens 不含思维链，预留必须含。
    const reasoningBudget = dashscopeThinking === 'enabled'
      ? QWEN_REASONING_BUDGET[dashscopeEffort ?? 'xhigh'] : 0;
    // 一个百炼 Key 可以调多个模型：主模型 + DASHSCOPE_MODEL_2/3，UI 会各自列成独立条目。
    // 同一模型名重复配置只保留第一条，避免出现两个一模一样的“通义千问”。
    const dashscopeModelList = [
      env.DASHSCOPE_MODEL || 'qwen3.8-flash',
      env.DASHSCOPE_MODEL_2,
      env.DASHSCOPE_MODEL_3,
    ].filter(Boolean);
    const seenDashscopeModels = new Set();
    for (const [index, modelId] of dashscopeModelList.entries()) {
      if (seenDashscopeModels.has(modelId)) continue;
      seenDashscopeModels.add(modelId);
      push({
        id: index === 0 ? 'qwen' : `qwen${index + 1}`,
        name: index === 0 ? '通义千问' : `通义千问-${index + 1}`,
        vendor: '阿里云', providerType: 'api', channel: 'api',
        kind: 'openai-compatible',
        baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: modelId,
        apiKeyEnv: 'DASHSCOPE_API_KEY',
        maxTokens: dashscopeMaxTokens, thinking: dashscopeThinking,
        reasoningEffort: dashscopeEffort, reasoningReserveTokens: reasoningBudget,
      });
    }
  }

  if (env.OPENROUTER_API_KEY) {
    push({
      id: 'openrouter', name: 'OpenRouter', vendor: 'OpenRouter', providerType: 'api', channel: 'api',
      kind: 'openai-compatible',
      baseURL: 'https://openrouter.ai/api/v1',
      model: env.OPENROUTER_MODEL || 'anthropic/claude-opus-5',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      extraHeaders: { 'HTTP-Referer': 'http://localhost', 'X-Title': 'Roundtable' },
    });
  }

  if (env.ANTHROPIC_API_KEY) {
    push({
      id: 'claude', name: 'Claude', vendor: 'Anthropic', providerType: 'api', channel: 'api',
      kind: 'anthropic',
      baseURL: 'https://api.anthropic.com',
      model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    });
  }

  if (includeMock) {
    const base = env.MOCK_BASE_URL || 'http://127.0.0.1:8799';
    for (const [id, name, model] of [
      ['mockA', 'Mock-甲', 'mock-a'],
      ['mockB', 'Mock-乙', 'mock-b-slow'],
      ['mockErr', 'Mock-错误', 'err-model'],
      // 仅供适配器测试：usage 变体（缺失字段 / 无 usage / 真实 0）
      ['mockPartial', 'Mock-缺输入token', 'mock-partial-in'],
      ['mockNoUsage', 'Mock-无 usage', 'mock-no-usage'],
      ['mockZeroUsage', 'Mock-零 usage', 'mock-zero-usage'],
      ['mockHtmlErr', 'Mock-HTML 错误页', 'mock-html-500'],
    ]) {
      push({
        id, name, vendor: 'Local', providerType: 'mock', channel: 'api', kind: 'mock',
        baseURL: base, model, apiKeyEnv: null,
      });
    }
  }

  return models;
}

export function resolveKey(model, env) {
  if (!model.apiKeyEnv) return null;
  const v = env[model.apiKeyEnv];
  if (!v) throw Object.assign(new Error(`缺少 ${model.apiKeyEnv}`), { code: 'missing_credential' });
  return v;
}

export const maskKey = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : 'none');
