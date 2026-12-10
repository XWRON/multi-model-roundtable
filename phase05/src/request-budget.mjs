// 请求前预算预留 / 请求后结算 / 独立对账。
//
// Adapter 生产请求的同步预算闸门。本地风险结算独立于厂商账单。
// - reserve() 在发请求前按最坏情况原子占额；没有可用额就直接拒绝。
// - settle() 用实际 Usage 结算；Usage 缺失时按预留的最坏情况记账；未知价目保持 unknown。
// - reconciliation() 分开本地记录、Roundtable 账本快照、厂商官方账单三类证据。
//
// 关键不变量：
// 1. 未知 Usage 不得按 0 元释放；只能按预留的最坏情况结算，或显式保持 unknown。
// 2. 未知价目不得当作 0 元；默认直接拒绝，显式允许时只按调用次数约束。
// 3. 预留与结算都在同步代码里完成，避免并发请求重复使用同一笔剩余预算。

import fs from 'node:fs';
import { computeCost, PRICE_TABLE } from './cost.mjs';

const EPS = 1e-12;
const round8 = (v) => Number(v.toFixed(8));
const nonNegative = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export class RequestBudget {
  constructor({
    totalBudget = null,
    perCallBudget = null,
    currency = 'USD',
    priceTable = PRICE_TABLE,
    worstCaseInputTokens = 0,
    maxUnknownCalls = 0,
    maxUnknownTokens = null,
    allowUnknownPrice = false,
    logPath = null,
    canReserve = null,
    recoveryLedger = null,
    initialSpend = 0,
    initialUnknownTokens = 0,
  } = {}) {
    if (totalBudget != null && !nonNegative(totalBudget)) throw new Error('totalBudget 必须是非负数或 null');
    if (perCallBudget != null && !nonNegative(perCallBudget)) throw new Error('perCallBudget 必须是非负数或 null');
    if (!Number.isSafeInteger(maxUnknownCalls) || maxUnknownCalls < 0) throw new Error('maxUnknownCalls 必须是非负整数');
    this.totalBudget = totalBudget;
    this.perCallBudget = perCallBudget;
    this.currency = currency;
    this.priceTable = priceTable;
    this.worstCaseInputTokens = worstCaseInputTokens;
    this.maxUnknownCalls = maxUnknownCalls;
    this.maxUnknownTokens = maxUnknownTokens;
    this.unknownTokensReserved = 0;
    this.unknownTokensSpent = initialUnknownTokens;
    this.reserveAttempts = 0;
    this.rejections = 0;
    this.allowUnknownPrice = allowUnknownPrice;
    this.logPath = logPath;
    this.canReserve = canReserve;
    this.recoveryBlocked = recoveryLedger != null;
    this.entries = [];
    this.reservedCost = this.recoveryBlocked ? null : 0;
    this.spent = this.recoveryBlocked ? null : initialSpend;
    this.unknownReservations = 0;
    this.unknownSettlements = 0;
    this.exceeded = null;
    this.attachLedger(recoveryLedger);
    this.providerBills = [];
    this._nextId = 1;
  }

  get remaining() {
    return this.totalBudget == null || this.recoveryBlocked
      ? null : round8(Math.max(0, this.totalBudget - this.spent - this.reservedCost));
  }

  _entry(reservationId) {
    return this.entries.find((e) => e.reservationId === reservationId) ?? null;
  }

  _log(event) {
    if (!this.logPath) return;
    try {
      fs.appendFileSync(this.logPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
    } catch {
      // 记账日志失败不能阻断调用；对账快照仍保留在内存，报告里会暴露缺失。
    }
  }

  _trip(code, detail) {
    const hit = { code, at: Date.now(), detail };
    this.exceeded = hit;
    return { ok: false, code, detail: hit };
  }

  /**
   * 发请求前调用。同步完成「算最坏费用 → 检查单次/总额 → 占额」。
   * @returns {{ok:boolean, code?:string, reservationId?:string, reservedCost?:number|null}}
   */
  reserve(options) {
    this.reserveAttempts += 1;
    const result = this.recoveryBlocked || (this.canReserve && !this.canReserve())
      ? { ok: false, code: 'budget_recovery_blocked' }
      : this._reserve(options);
    if (!result.ok) this.rejections += 1;
    return result;
  }

  _reserve({ model, inputTokens = this.worstCaseInputTokens, maxOutputTokens, tag = null, priceVerified = true, currency = this.currency }) {
    if (currency !== this.currency) return { ok: false, code: 'currency_mismatch' };
    if (this.exceeded) return { ok: false, code: 'budget_exceeded', detail: this.exceeded };
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) {
      return { ok: false, code: 'invalid_input_tokens' };
    }
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 0) {
      return { ok: false, code: 'invalid_max_output_tokens' };
    }

    // 预留按「全部输入未命中缓存 + 输出打满」的最坏情况；实际结算只用真实 usage。
    const price = priceVerified && Object.hasOwn(this.priceTable, model) ? this.priceTable[model] : null;
    const estimate = price && price.currency === this.currency
      ? ((inputTokens * Math.max(price.inputMiss, price.inputHit) + maxOutputTokens * price.output)
        / price.per) * Math.max(1, price.peakMultiplier ?? 1)
      : null;
    if (price && price.currency !== this.currency) return { ok: false, code: 'currency_mismatch' };

    if (!nonNegative(estimate)) {
      if (!this.allowUnknownPrice) {
        return { ok: false, code: 'price_unknown', detail: { model, reason: 'price_unknown' } };
      }
      if (this.unknownReservations >= this.maxUnknownCalls) {
        return { ok: false, code: 'unknown_budget_exceeded', detail: {
          model, unknownReservations: this.unknownReservations, cap: this.maxUnknownCalls,
        } };
      }
      const tokenLimit = inputTokens + maxOutputTokens;
      if (this.maxUnknownTokens != null
          && this.unknownTokensSpent + this.unknownTokensReserved + tokenLimit > this.maxUnknownTokens) {
        return { ok: false, code: 'unknown_budget_exceeded', detail: { cap: this.maxUnknownTokens } };
      }
      const reservationId = `rsv_${this._nextId++}`;
      const entry = {
        reservationId, model, tag, kind: 'unknown',
        inputTokens, maxOutputTokens,
        reservedCost: null, actualCost: null, status: 'reserved',
        reservedAt: Date.now(), settlementMode: null,
      };
      this.unknownReservations += 1;
      this.unknownTokensReserved += tokenLimit;
      this.entries.push(entry);
      this._log({ event: 'reserve', ...entry });
      return { ok: true, reservationId, kind: 'unknown', reservedCost: null };
    }

    const reservedCost = Math.max(0, Math.ceil(estimate * 1e8 - Number.EPSILON) / 1e8);
    if (this.perCallBudget != null && reservedCost > this.perCallBudget + EPS) {
      return { ok: false, code: 'per_call_budget_exceeded', detail: { reservedCost, perCallBudget: this.perCallBudget } };
    }
    if (this.totalBudget != null && reservedCost > (this.totalBudget - this.spent - this.reservedCost) + EPS) {
      return { ok: false, code: 'budget_exceeded', detail: {
        model, reservedCost, spent: round8(this.spent), alreadyReserved: round8(this.reservedCost),
        totalBudget: this.totalBudget,
      } };
    }

    const reservationId = `rsv_${this._nextId++}`;
    const entry = {
      reservationId, model, tag, kind: 'known',
      inputTokens, maxOutputTokens,
      reservedCost, actualCost: null, status: 'reserved',
      reservedAt: Date.now(), settlementMode: null,
    };
    this.reservedCost = round8(this.reservedCost + reservedCost);
    this.entries.push(entry);
    this._log({ event: 'reserve', ...entry });
    return { ok: true, reservationId, kind: 'known', reservedCost };
  }

  /**
   * 请求结束后调用。usage 完整时按 usage 算；缺失时按预留最坏情况记；价格未知保持 unknown。
   */
  settle(reservationId, { usage = null, providerCost = null, aborted = false, failed = false, timedOut = false } = {}) {
    const entry = this._entry(reservationId);
    if (!entry) return { ok: false, code: 'reservation_not_found' };
    if (entry.status !== 'reserved') return { ok: false, code: 'reservation_already_settled' };

    let actualCost = null;
    let mode = 'unknown';
    const completeUsage = [usage?.inputTokens, usage?.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0);
    if (entry.kind === 'unknown' && providerCost != null) {
      mode = 'price_unknown_worst_case';
    } else if (providerCost != null) {
      if (!nonNegative(providerCost)) return { ok: false, code: 'invalid_provider_cost' };
      actualCost = round8(providerCost);
      mode = 'provider_cost';
    } else if (completeUsage) {
      const c = entry.kind === 'known' ? computeCost({ model: entry.model, usage, priceTable: this.priceTable,
        at: new Date(entry.reservedAt), currency: this.currency, requireCacheEvidence: true }) : {};
      if (nonNegative(c.cost) && c.detail.currency === this.currency) {
        actualCost = round8(c.cost);
        mode = 'usage';
      } else {
        // Usage 在，但价目未知：不能算 0；按预留的最坏情况（若已知）或保持 unknown。
        actualCost = entry.reservedCost;
        mode = 'price_unknown_worst_case';
      }
    } else {
      // Usage 缺失：不能释放成 0；按预留的最坏情况结算。
      actualCost = entry.reservedCost;
      mode = 'usage_missing_worst_case';
    }

    if (entry.kind === 'unknown') {
      const tokenLimit = entry.inputTokens + entry.maxOutputTokens;
      this.unknownTokensReserved -= tokenLimit;
      this.unknownTokensSpent += completeUsage ? usage.inputTokens + usage.outputTokens : tokenLimit;
    }
    entry.status = failed ? 'failed' : aborted ? 'aborted' : timedOut ? 'timed_out' : 'settled';
    entry.settledAt = Date.now();
    entry.actualCost = actualCost == null ? null : round8(actualCost);
    entry.settlementMode = mode;
    entry.aborted = Boolean(aborted);
    entry.failed = Boolean(failed);
    entry.timedOut = Boolean(timedOut);

    this.reservedCost = round8(Math.max(0, this.reservedCost - (entry.reservedCost ?? 0)));
    if (actualCost != null) {
      this.spent = round8(this.spent + actualCost);
      if (entry.reservedCost != null && actualCost > entry.reservedCost + EPS) {
        entry.overage = round8(actualCost - entry.reservedCost);
      }
    } else {
      this.unknownSettlements += 1;
    }

    if (this.totalBudget != null && this.spent + this.reservedCost > this.totalBudget + EPS) {
      this._trip('budget_exceeded_after_settlement', {
        spent: round8(this.spent), reserved: round8(this.reservedCost), totalBudget: this.totalBudget,
      });
    }

    this._log({ event: 'settle', ...entry });
    return {
      ok: true, reservationId, status: entry.status,
      actualCost: entry.actualCost, settlementMode: mode,
      reservedCost: entry.reservedCost, overage: entry.overage ?? null,
      spent: round8(this.spent), reserved: round8(this.reservedCost), remaining: this.remaining,
    };
  }

  /** 请求没有发出（连接前失败/取消）时释放预留，不记为花费。 */
  release(reservationId, { reason = 'released' } = {}) {
    const entry = this._entry(reservationId);
    if (!entry) return { ok: false, code: 'reservation_not_found' };
    if (entry.status !== 'reserved') return { ok: false, code: 'reservation_already_settled' };
    if (entry.kind === 'unknown') {
      this.unknownReservations -= 1;
      this.unknownTokensReserved -= entry.inputTokens + entry.maxOutputTokens;
    }
    entry.status = 'released';
    entry.releaseReason = reason;
    entry.releasedAt = Date.now();
    this.reservedCost = round8(Math.max(0, this.reservedCost - (entry.reservedCost ?? 0)));
    this._log({ event: 'release', ...entry });
    return { ok: true, reservationId, released: entry.reservedCost, remaining: this.remaining };
  }

  attachLedger(ledger) {
    this.ledgerSnapshot = ledger ? JSON.parse(JSON.stringify(ledger)) : null;
    return this;
  }

  recordProviderBill({ reservationId, amount, currency = this.currency, reference = null }) {
    if (!nonNegative(amount)) return { ok: false, code: 'invalid_provider_bill' };
    const bill = { reservationId, amount: round8(amount), currency, reference, at: new Date().toISOString() };
    this.providerBills.push(bill);
    this._log({ event: 'provider_bill', ...bill });
    return { ok: true, bill };
  }

  reconciliation() {
    return {
      local: {
        currency: this.currency,
        totalBudget: this.totalBudget,
        perCallBudget: this.perCallBudget,
        spent: this.spent == null ? null : round8(this.spent),
        reserved: this.reservedCost == null ? null : round8(this.reservedCost),
        remaining: this.remaining,
        reserveAttempts: this.reserveAttempts,
        rejections: this.rejections,
        unsettled: this.recoveryBlocked ? null : this.entries.filter((entry) => entry.status === 'reserved').length,
        unknownReservations: this.recoveryBlocked ? null : this.unknownReservations,
        unknownSettlements: this.recoveryBlocked ? null : this.unknownSettlements,
        ...(this.recoveryBlocked ? { recovery: 'blocked' } : {}),
        exceeded: this.exceeded,
        entries: this.entries.map((e) => ({ ...e })),
      },
      // 这是调用方显式挂进来的 Roundtable 账本快照，不是本工具自己算出来的。
      ledger: this.ledgerSnapshot,
      providerBills: this.providerBills.map((b) => ({ ...b })),
      caveat: 'local 是估算/预留与结算记录，不是厂商最终账单；providerBills 才是官方核对证据。',
    };
  }
}
