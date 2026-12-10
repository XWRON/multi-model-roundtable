// 费用核算：只做「有据可算」，绝不估算。
// 有 usage 且有价目 → 实数；缺 usage 或价目未知 → null + 原因。

export const PRICE_TABLE = {
  // 来源：https://api-docs.deepseek.com/quick_start/pricing/ （2026-12 核实）
  // 单位：USD / 1M tokens；off-peak 为基准，peak 翻倍
  'deepseek-flash': {
    currency: 'USD', per: 1_000_000,
    inputMiss: 0.15, inputHit: 0.003, output: 0.6,
    peakMultiplier: 2,
    source: 'api-docs.deepseek.com/quick_start/pricing',
  },
  'deepseek-v4-pro': {
    currency: 'USD', per: 1_000_000,
    inputMiss: 0.66, inputHit: 0.022, output: 1.98,
    peakMultiplier: 2,
    source: 'api-docs.deepseek.com/quick_start/pricing',
  },
  // 来源：https://help.aliyun.com/zh/model-studio/qwen3-8-flash （2026-11-20 更新）
  // 单位：CNY / 1M tokens；无峰谷倍率（与 DeepSeek 不同）。
  'qwen3.8-flash': {
    currency: 'CNY', per: 1_000_000,
    inputMiss: 0.8, inputHit: 0.1, output: 2.7,
    source: 'help.aliyun.com/zh/model-studio/qwen3-8-flash',
  },
};

// DeepSeek 高峰时段：UTC 01:00-04:00 与 06:00-10:00，周一至周五
export function isDeepSeekPeak(date = new Date()) {
  const day = date.getUTCDay(); // 0=Sun
  if (day === 0 || day === 6) return false;
  const h = date.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

/**
 * @returns {{cost:number|null, reason?:string, detail?:object}}
 */
export function computeCost({ model, usage, at = new Date(), priceTable = PRICE_TABLE, currency, requireCacheEvidence = false }) {
  if (![usage?.inputTokens, usage?.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) return { cost: null, reason: 'usage_missing' };

  // 聚合通道若直接返回 cost，优先采信（它是账单口径）
  if (typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
    if (currency != null && currency !== 'USD') return { cost: null, reason: 'price_unknown' };
    return { cost: usage.cost, detail: { basis: 'provider_reported_cost', currency: 'USD' } };
  }

  const price = Object.hasOwn(priceTable, model) ? priceTable[model] : null;
  if (!price || (currency != null && price.currency !== currency)
      || (requireCacheEvidence && usage.inputTokens > 0 && usage.cachedInputTokens == null && price.inputMiss !== price.inputHit)) {
    return { cost: null, reason: 'price_unknown' };
  }

  const peak = isDeepSeekPeak(at);
  const k = peak ? (price.peakMultiplier ?? 1) : 1;
  const inHit = Number.isSafeInteger(usage.cachedInputTokens) && usage.cachedInputTokens >= 0
    && usage.cachedInputTokens <= usage.inputTokens ? usage.cachedInputTokens : 0;
  const inMiss = Math.max(0, (usage.inputTokens ?? 0) - inHit);
  const out = usage.outputTokens ?? 0;

  const cost =
    (inMiss / price.per) * price.inputMiss * k +
    (inHit / price.per) * price.inputHit * k +
    (out / price.per) * price.output * k;

  if (!Number.isFinite(cost) || cost < 0) return { cost: null, reason: 'price_unknown' };
  return {
    cost,
    detail: {
      basis: 'price_table',
      currency: price.currency,
      tier: peak ? 'peak' : 'off-peak',
      inputMissTokens: inMiss,
      inputHitTokens: inHit,
      outputTokens: out,
      source: price.source,
    },
  };
}

export function fmtUSD(v) {
  if (v == null) return 'unknown';
  if (v < 0.01) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(4)}`;
}
