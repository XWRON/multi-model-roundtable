// 能力声明：按 <厂商, 模型, 接入通道> 三元组逐条记录，每条带验证状态与证据。
//
// 铁的规则（lintCapabilities 会检查）：
// 1. 没有证据的能力不得写 verified；
// 2. unverified / unknown 的 value 必须是 null，不能写 true；
// 3. 结构上不存在「厂商级能力」这种对象 —— 只有模型级，厂商只是字段；
//    因此「DeepSeek 支持 toolCalling」这种说法在数据结构里无法表达。
// 4. 状态含义：
//    verified    —— 本项目真实调用测过，evidence.source 指向可复核的产物
//    declared    —— 厂商文档/接口自述，本项目未测
//    unverified  —— 尚未测，且没有可靠文档
//    unknown     —— 连是否存在都不确定

export const CAP_STATUS = ['verified', 'declared', 'unverified', 'unknown'];

export const CAPABILITY_KEYS = [
  'streaming', 'cancellation', 'usage', 'usageCachedTokens',
  'structuredOutput', 'toolCalling', 'contextWindow',
  'priceKnown', 'imageInput', 'reasoningTokensExposed',
];

export const CHANNELS = ['api', 'web_manual', 'web_auto'];

const V = (value, source, measured = null) => ({ value, status: 'verified', evidence: { source, measured } });
const D = (value, source) => ({ value, status: 'declared', evidence: { source, measured: null } });
const U = (why = null) => ({ value: null, status: 'unverified', evidence: why ? { source: why, measured: null } : null });
const K = () => ({ value: null, status: 'unknown', evidence: null });

// 证据文件固定，便于人工复核；跑一次新测试后这些数字会更新，但「是不是 verified」由测试断言决定。
const EV_REAL = 'test/last-run.json#real';
const EV_CROSS = 'test/cross-vendor.json#C1-C5';
const EV_OBS = 'test/capabilities-observed.json';

/**
 * 单个模型的完整能力声明。所有条目都必须显式给出，缺项就是 bug —— 不允许「默认全 true」。
 */
export function declareCapabilities({ vendor, modelId, channel, billing, entries }) {
  const caps = {};
  for (const k of CAPABILITY_KEYS) {
    caps[k] = entries[k] ?? K();      // 没写 = unknown，不是 true
  }
  return { vendor, modelId, channel, billing: billing ?? null, caps };
}

/**
 * 内置声明表。key = vendor|model|channel。
 * 只有真实调过的才写 verified；其余一律 declared / unverified / unknown。
 */
function deepseekFlash() {
  return declareCapabilities({
    vendor: 'DeepSeek', modelId: 'deepseek-flash', channel: 'api',
    billing: { currency: 'USD', priceStatus: 'verified', source: 'api-docs.deepseek.com/quick_start/pricing' },
    entries: {
      streaming: V(true, `${EV_REAL}[1]`, { firstTokenMs: 2150 }),
      cancellation: V(true, `${EV_REAL}[2]`, { stopToSocketCloseMs: 1 }),
      usage: V('final_chunk', `${EV_REAL}[4]`, { includeUsageRequired: true }),
      usageCachedTokens: V(true, `${EV_REAL}[4]`, { cachedTokensSeen: 128 }),
      structuredOutput: U('未测：阶段 0.5/工作包 C 均未发 response_format 请求'),
      toolCalling: U('未测：未发 tools 请求'),
      contextWindow: D(1_000_000, 'api-docs.deepseek.com（厂商自述，本项目未压测）'),
      priceKnown: V(true, EV_OBS, { currency: 'USD' }),
      imageInput: K(),
      reasoningTokensExposed: U('未测：响应未出现 reasoning 字段，但未专门构造推理型请求'),
    },
  });
}

function deepseekV4Pro() {
  return declareCapabilities({
    vendor: 'DeepSeek', modelId: 'deepseek-v4-pro', channel: 'api',
    billing: { currency: 'USD', priceStatus: 'verified', source: 'api-docs.deepseek.com/quick_start/pricing' },
    entries: {
      streaming: V(true, `${EV_REAL}[1]`, { firstTokenMs: 5699 }),
      cancellation: U('本模型未被真实中止过：真实中止测试命中的是 deepseek-flash'),
      usage: V('final_chunk', `${EV_REAL}[4]`),
      usageCachedTokens: V(true, `${EV_REAL}[4]`, { cachedTokensSeen: 128 }),
      structuredOutput: U('未测'),
      toolCalling: U('未测'),
      contextWindow: D(1_048_576, 'api-docs.deepseek.com（厂商自述）'),
      priceKnown: V(true, EV_OBS, { currency: 'USD' }),
      imageInput: K(),
      reasoningTokensExposed: U('未测：它比 flash 慢 2.6 倍，疑似推理型，但未核实'),
    },
  });
}

function qwenPlus() {
  return declareCapabilities({
    vendor: '阿里云', modelId: 'qwen-plus', channel: 'api',
    billing: { currency: 'CNY', priceStatus: 'unknown', source: null, note: '官方价目页 JS 渲染，无可机器核验源' },
    entries: {
      streaming: V(true, `${EV_CROSS}#C1`, { firstTokenMs: 592 }),
      cancellation: V(true, `${EV_CROSS}#C2`, { stopToSocketCloseMs: 1 }),
      usage: V('final_chunk', `${EV_CROSS}#C4`),
      // 缓存命中字段只在非 0 时出现，未观测到 0 值形态 → 不能写 verified
      usageCachedTokens: U('未观测到 cached 字段为 0 的形态，无法确认字段是否恒存在'),
      structuredOutput: U('未测'),
      toolCalling: U('未测'),
      contextWindow: D(1_000_000, 'help.aliyun.com/zh/model-studio/models（厂商自述）'),
      priceKnown: K(),
      imageInput: K(),
      reasoningTokensExposed: U('同字数 tokens 为 DeepSeek 的 1/3.7，疑为思考 token 未计入 completion，未核实'),
    },
  });
}

function qwen38Flash() {
  const DOC = 'help.aliyun.com/zh/model-studio/qwen3-8-flash';
  const CHAT = 'help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions';
  return declareCapabilities({
    vendor: '阿里云', modelId: 'qwen3.8-flash', channel: 'api',
    billing: { currency: 'CNY', priceStatus: 'verified', source: DOC },
    entries: {
      streaming: D(true, CHAT),
      cancellation: D(true, CHAT),
      usage: D('final_chunk', `${CHAT}（include_usage 最后一个 chunk）`),
      usageCachedTokens: D(true, `${CHAT}（prompt_tokens_details.cached_tokens）`),
      structuredOutput: U('未测'),
      toolCalling: U('未测'),
      contextWindow: D(1_000_000, DOC),
      priceKnown: D(true, DOC, { currency: 'CNY', inputPerM: 0.8, outputPerM: 2.7 }),
      imageInput: D(true, DOC),
      reasoningTokensExposed: D(true, `${CHAT}（completion_tokens_details.reasoning_tokens）`),
    },
  });
}

function mock(modelId, note) {
  const t = (v, k) => ({ value: v, status: 'declared', evidence: { source: 'test_double', measured: null, note: k } });
  return declareCapabilities({
    vendor: 'Local', modelId, channel: 'api',
    billing: { currency: null, priceStatus: 'unknown', source: null, note },
    entries: {
      streaming: t(true, '可控假上游'), cancellation: t(true, '可控假上游'),
      usage: t('final_chunk', '可控假上游'), usageCachedTokens: t(false, '假上游不返回 cached'),
      structuredOutput: K(), toolCalling: K(),
      contextWindow: t(64_000, '假上游无上下文限制'),
      priceKnown: K(), imageInput: K(), reasoningTokensExposed: K(),
    },
  });
}

const BUILTIN = {
  'DeepSeek|deepseek-flash|api': deepseekFlash,
  'DeepSeek|deepseek-v4-pro|api': deepseekV4Pro,
  '阿里云|qwen-plus|api': qwenPlus,
  '阿里云|qwen3.8-flash|api': qwen38Flash,
};

export function capabilitiesFor({ vendor, modelId, channel = 'api' }) {
  const make = BUILTIN[`${vendor}|${modelId}|${channel}`];
  if (make) return make();
  if (vendor === 'Local') return mock(modelId, '测试双替身：能力为声明值，不代表厂商行为');
  // 未知组合：全部 unknown，绝不默认 true
  return declareCapabilities({ vendor, modelId, channel, billing: null, entries: {} });
}

/**
 * 校验声明结构本身是否自洽。返回违规列表，测试里断言为空。
 */
export function lintCapabilities(entry) {
  const bad = [];
  if (!entry.vendor || !entry.modelId || !CHANNELS.includes(entry.channel)) {
    bad.push({ rule: 'identity', detail: '缺少 vendor/modelId 或 channel 非法' });
  }
  for (const k of CAPABILITY_KEYS) {
    const c = entry.caps?.[k];
    if (!c) { bad.push({ rule: 'missing_key', key: k }); continue; }
    if (!CAP_STATUS.includes(c.status)) bad.push({ rule: 'bad_status', key: k, status: c.status });
    if (c.status === 'verified' && !c.evidence?.source) bad.push({ rule: 'verified_without_evidence', key: k });
    if ((c.status === 'unverified' || c.status === 'unknown') && c.value !== null) {
      bad.push({ rule: 'unverified_has_value', key: k, value: c.value });
    }
    if (c.status === 'declared' && !c.evidence?.source) bad.push({ rule: 'declared_without_source', key: k });
  }
  for (const k of Object.keys(entry.caps ?? {})) {
    if (!CAPABILITY_KEYS.includes(k)) bad.push({ rule: 'unknown_key', key: k });
  }
  return bad;
}

/**
 * 给 UI / API 用的精简视图：只回答「这一条能力，我现在能信到什么程度」。
 */
export function capabilitySummary(entry) {
  const out = {};
  for (const k of CAPABILITY_KEYS) {
    const c = entry.caps[k];
    out[k] = { value: c.value, status: c.status };
  }
  return out;
}
