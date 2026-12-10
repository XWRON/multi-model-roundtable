// 预算与账本：只做两件事 —— 记真实花掉的钱（分币种），和限制算不出钱的调用。
//
// 不可协商的三条：
// 1. 未知费用永远不进金额账本，也绝不当 0。它只进 unknown 桶，并消耗「调用次数 / token」上限。
// 2. 跨币种不相加。账本里没有 total 字段，这不是遗漏，是设计。
// 3. 金额预算只约束「价目可核验且币种匹配」的参与者；币种不匹配的必须有独立上限，不能靠汇率折算。

import { RequestBudget } from './request-budget.mjs';

export const DEFAULT_UNKNOWN_POLICY = {
  mode: 'call_cap',              // call_cap | token_cap | call_and_token_cap | none
  maxCallsPerParticipant: 1,     // 每场会议每个未知费用模型最多几次调用
  maxTokensTotal: null,          // 未知费用模型合计 token 上限（跨参与者）
};

export const ON_EXCEED = ['stop_new_turns', 'abort_all'];

/**
 * 把用户输入 + 参与者能力解算成可执行策略，并给出必须让人看见的警告。
 */
export function resolveBudget(input = {}, participants = []) {
  const warnings = [];
  const errors = [];

  const amount = input.amount ?? null;
  if (amount != null && !(typeof amount === 'number' && amount > 0)) {
    errors.push({ code: 'invalid_budget_amount', message: '金额预算必须是正数' });
  }

  // 金额预算必须有币种：没有币种的数字没有意义
  const knownCurrencies = [...new Set(participants.map((p) => p.billing?.currency).filter(Boolean))];
  const currency = input.currency ?? (knownCurrencies.length === 1 ? knownCurrencies[0] : null);
  if (amount != null && !currency) {
    errors.push({
      code: 'budget_currency_required',
      message: `金额预算必须指定币种（参与者涉及 ${knownCurrencies.join('/') || '无'}）`,
    });
  }

  const unknownParticipants = participants.filter((p) => p.billing?.priceStatus !== 'verified');
  const outOfScope = amount != null && currency
    ? participants.filter((p) => p.billing?.priceStatus === 'verified' && p.billing.currency !== currency)
    : [];

  const onExceed = input.onExceed ?? 'stop_new_turns';
  if (!ON_EXCEED.includes(onExceed)) errors.push({ code: 'invalid_on_exceed', message: `onExceed 只能是 ${ON_EXCEED.join(' / ')}` });

  // 只有「存在预算」或「用户显式给了未知费用策略」时才施加默认上限。
  // 完全没设预算的会议不该被 1 次调用卡死 —— 那不叫保守，那叫把功能做坏。
  const userSetCaps = input.unknownPolicy != null;
  const budgetActive = amount != null;
  let policy = userSetCaps
    ? { ...DEFAULT_UNKNOWN_POLICY, ...input.unknownPolicy }
    : budgetActive
      ? { ...DEFAULT_UNKNOWN_POLICY }
      : { mode: 'none', maxCallsPerParticipant: null, maxTokensTotal: null };
  policy = { ...policy, explicit: userSetCaps, budgetActive };
  const capMode = policy.mode;
  if (!['call_cap', 'token_cap', 'call_and_token_cap', 'none'].includes(capMode)) {
    errors.push({ code: 'invalid_unknown_policy', message: `unknownPolicy.mode 非法：${capMode}` });
  }

  // 只给金额预算、却选了算不出钱的模型：必须显式告警，并施加默认上限。
  // 这是「不得把未知费用当成零费用」在 API 层的落点：不报警就等于默认它免费。
  if (amount != null && unknownParticipants.length > 0) {
    if (!userSetCaps) {
      warnings.push({
        code: 'unknown_cost_default_cap_applied',
        message: `只设置了 ${currency} 金额预算，但 ${unknownParticipants.length} 个模型无核验价目；已对它们施加默认上限（每模型 ${policy.maxCallsPerParticipant} 次调用），不计入金额预算`,
        affected: unknownParticipants.map((p) => p.id),
        appliedPolicy: policy,
      });
    } else {
      warnings.push({
        code: 'unknown_cost_capped_not_budgeted',
        message: `${unknownParticipants.length} 个模型费用未知，金额预算对其不生效，仅由 ${capMode} 上限约束`,
        affected: unknownParticipants.map((p) => p.id),
      });
    }
  }

  if (outOfScope.length > 0) {
    warnings.push({
      code: 'currency_out_of_budget_scope',
      message: `${outOfScope.length} 个模型以 ${[...new Set(outOfScope.map((p) => p.billing.currency))].join('/')} 计价，不在 ${currency} 金额预算范围内，需靠调用上限约束（不做汇率折算）`,
      affected: outOfScope.map((p) => p.id),
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    budget: {
      amount,
      currency,
      onExceed,
      unknownPolicy: policy,
      inScope: amount != null && currency
        ? participants.filter((p) => p.billing?.priceStatus === 'verified' && p.billing.currency === currency).map((p) => p.id)
        : [],
      outOfScope: outOfScope.map((p) => p.id),
      unknownModels: unknownParticipants.map((p) => p.id),
    },
  };
}

/**
 * 执行期守卫。Meeting 每次起 turn 前问 before()，结束后交 after()。
 * 它自己不调模型，只记账与裁决 —— 这样预算逻辑可以独立测试。
 */
// 原冻结契约的账本闸门继续负责 UI 语义。这里为实际出网建立独立的会议级预留池。
export function meetingRequestBudgets(policy, env, priceTable, models, { canReserve, recoveryLedger, completedLedger } = {}) {
  const pools = new Map();
  const setting = (name) => env[name] == null || env[name] === '' ? null : Number(env[name]);
  const explicitTotal = setting('REQUEST_BUDGET_TOTAL');
  const perCallBudget = setting('REQUEST_BUDGET_PER_CALL');
  const configuredCurrency = env.REQUEST_BUDGET_CURRENCY || policy.currency || 'USD';
  // 跨厂商会议同时有 USD / CNY 两个账本。单一 REQUEST_BUDGET_TOTAL 只能约束一个币种，
  // 另一家会因 currency_mismatch 被拒。这里允许按币种各给一个上限，互不折算。
  const perCurrencyTotals = {};
  for (const [k, v] of Object.entries(env)) {
    const hit = k.match(/^REQUEST_BUDGET_TOTAL_([A-Z]{3})$/);
    const n = Number(v);
    if (hit && Number.isFinite(n) && n > 0) perCurrencyTotals[hit[1]] = n;
  }
  const hasPerCurrency = Object.keys(perCurrencyTotals).length > 0;
  const simulated = models.every((model) => model.providerType === 'mock');
  return {
    forModel(model) {
      // Mock 无真实收费，保留冻结 B1 的模拟超支证据；显式预算也适用 Mock 生产路径。
      const currency = hasPerCurrency && model.billing?.currency
        ? model.billing.currency
        : (explicitTotal != null || perCallBudget != null
          ? configuredCurrency : model.billing?.currency ?? configuredCurrency);
      if (!pools.has(currency)) {
        const inheritsAmount = policy.currency === currency && !simulated;
        let total;
        if (recoveryLedger) {
          total = null;
        } else if (hasPerCurrency) {
          total = perCurrencyTotals[currency]
            ?? (currency === configuredCurrency ? explicitTotal : null);
        } else if (explicitTotal != null && currency === configuredCurrency) {
          total = Math.min(explicitTotal, inheritsAmount ? (policy.amount ?? Infinity) : Infinity);
        } else {
          total = inheritsAmount ? policy.amount : null;
        }
        const up = policy.unknownPolicy;
        const unknownTokenCap = !simulated || explicitTotal != null ? up?.maxTokensTotal ?? null : null;
        const priorTurns = completedLedger?.turns ?? [];
        const priorUnknown = priorTurns.filter((turn) => turn.priceKnown !== true);
        // Only restart a budget when prior debits can be reconstructed under its limits.
        const incompleteMoney = total != null && priorTurns.some((turn) =>
          turn.priceKnown && turn.costCurrency === currency && turn.cost == null);
        const incompleteTokens = unknownTokenCap != null && priorUnknown.some((turn) =>
          ![turn.usage?.inputTokens, turn.usage?.outputTokens].every(Number.isSafeInteger));
        const priorUnknownTokens = priorUnknown.reduce((sum, turn) =>
          sum + (turn.usage?.inputTokens ?? 0) + (turn.usage?.outputTokens ?? 0), 0);
        pools.set(currency, new RequestBudget({
          currency, priceTable, canReserve,
          recoveryLedger: recoveryLedger ?? (incompleteMoney || incompleteTokens ? completedLedger : null),
          totalBudget: recoveryLedger ? null : total,
          perCallBudget: !recoveryLedger && currency === configuredCurrency ? perCallBudget : null,
          allowUnknownPrice: (!hasPerCurrency && explicitTotal == null && perCallBudget == null)
            || (env.REQUEST_BUDGET_ALLOW_UNKNOWN === '1' && (up?.maxCallsPerParticipant != null || up?.maxTokensTotal != null)),
          maxUnknownCalls: Number.MAX_SAFE_INTEGER,
          maxUnknownTokens: unknownTokenCap,
          initialSpend: completedLedger?.byCurrency?.[currency]?.knownCost ?? 0,
          initialUnknownTokens: priorUnknownTokens,
        }));
      }
      return pools.get(currency);
    },
  };
}

export class BudgetGuard {
  constructor(policy) {
    this.policy = policy;
    this.knownSpend = {};        // { USD: 0.0001, CNY: 1.2 }  只含 verified 价目
    this.turnsKnown = {};        // 每个币种的成功计价轮次
    this.unknown = { turns: 0, inputTokens: 0, outputTokens: 0, reasons: {} };
    this.calls = {};             // participantId -> 调用次数
    this.exceeded = null;        // { code, at, detail }
  }

  /**
   * 从已落库的账本还原守卫（P1 重启一致性的关键一步）。
   * 只还原「已发生的记账事实」：各币种花费、调用次数、unknown 桶、超支记录。
   * 绝不从配置反推花费——那会把「没记账」伪装成「花了 0」。
   */
  static fromLedger(policy, ledger) {
    const g = new BudgetGuard(policy);
    if (!ledger) return g;
    for (const [cur, b] of Object.entries(ledger.byCurrency ?? {})) {
      if (b && typeof b.knownCost === 'number') {
        g.knownSpend[cur] = b.knownCost;
        g.turnsKnown[cur] = b.turns ?? 0;
      }
    }
    const u = ledger.unknown ?? {};
    g.unknown = {
      turns: u.turns ?? 0,
      inputTokens: u.inputTokens ?? 0,
      outputTokens: u.outputTokens ?? 0,
      reasons: { ...(u.reasons ?? {}) },
    };
    g.calls = { ...(ledger.calls ?? {}) };
    g.exceeded = ledger.exceeded ?? null;
    return g;
  }

  denyRequest(participant, detail) {
    return this._trip('budget_exceeded', { participantId: participant.id, ...(detail ?? {}) });
  }

  // ---- 起 turn 前的裁决 ----
  before(participant) {
    if (this.exceeded) return { allow: false, code: 'budget_exceeded', detail: this.exceeded };

    const p = this.policy;
    const priceKnown = participant.billing?.priceStatus === 'verified';
    const sameCurrency = priceKnown && p.currency && participant.billing.currency === p.currency;

    if (sameCurrency && p.amount != null) {
      const spent = this.knownSpend[p.currency] ?? 0;
      if (spent >= p.amount) {
        return this._trip('amount_budget_exhausted', {
          currency: p.currency, spent, amount: p.amount, participantId: participant.id,
        });
      }
    }

    if (!priceKnown) {
      const up = p.unknownPolicy;
      if (up.mode === 'none') {
        // 无预算或用户显式关闭上限：放行，但只在「用户主动关」时提示，避免无预算会议每轮刷警告
        return { allow: true, warn: up.explicit ? 'unknown_cost_uncapped' : null };
      }
      const used = this.calls[participant.id] ?? 0;
      if ((up.mode === 'call_cap' || up.mode === 'call_and_token_cap') && used >= up.maxCallsPerParticipant) {
        return this._trip('unknown_cost_call_cap_reached', {
          participantId: participant.id, used, cap: up.maxCallsPerParticipant,
        });
      }
      if ((up.mode === 'token_cap' || up.mode === 'call_and_token_cap') && up.maxTokensTotal != null) {
        const usedTok = this.unknown.inputTokens + this.unknown.outputTokens;
        if (usedTok >= up.maxTokensTotal) {
          return this._trip('unknown_cost_token_cap_reached', { usedTokens: usedTok, cap: up.maxTokensTotal });
        }
      }
    }
    return { allow: true };
  }

  _trip(code, detail) {
    const hit = { code, at: Date.now(), detail };
    if (this.policy.onExceed === 'abort_all') this.exceeded = hit;
    return { allow: false, code, detail, abortAll: this.policy.onExceed === 'abort_all' };
  }

  // ---- turn 结束后的记账 ----
  noteCall(participantId) {
    this.calls[participantId] = (this.calls[participantId] ?? 0) + 1;
  }

  after(participant, { usage, cost, costReason }) {
    this.noteCall(participant.id);
    const priceKnown = participant.billing?.priceStatus === 'verified';

    if (cost != null && priceKnown) {
      const cur = participant.billing.currency;
      this.knownSpend[cur] = (this.knownSpend[cur] ?? 0) + cost;
      this.turnsKnown[cur] = (this.turnsKnown[cur] ?? 0) + 1;
      return;
    }
    // 钱算不出来 —— 无论原因是价目缺失还是 usage 缺失，都进 unknown 桶，绝不当 0
    this.unknown.turns += 1;
    const r = costReason || 'unknown';
    this.unknown.reasons[r] = (this.unknown.reasons[r] ?? 0) + 1;
    this.unknown.inputTokens += usage?.inputTokens ?? 0;
    this.unknown.outputTokens += usage?.outputTokens ?? 0;
  }

  ledger() {
    const p = this.policy;
    const byCurrency = {};
    for (const [cur, spend] of Object.entries(this.knownSpend)) {
      byCurrency[cur] = {
        knownCost: Number(spend.toFixed(8)),
        turns: this.turnsKnown[cur] ?? 0,
        budget: p.currency === cur ? p.amount : null,
        remaining: p.currency === cur && p.amount != null ? Number(Math.max(0, p.amount - spend).toFixed(8)) : null,
      };
    }
    // 预算币种即使一分没花也要出现在账本里，否则「0 花费」和「没记」无法区分
    if (p.currency && !byCurrency[p.currency]) {
      byCurrency[p.currency] = { knownCost: 0, turns: 0, budget: p.amount, remaining: p.amount };
    }

    return {
      byCurrency,
      // 刻意不提供 total / crossCurrencyTotal。要合算请自己决定汇率并自担责任。
      total: undefined,
      unknown: {
        turns: this.unknown.turns,
        inputTokens: this.unknown.inputTokens,
        outputTokens: this.unknown.outputTokens,
        reasons: this.unknown.reasons,
        costIsZero: false,        // 显式否定：调用方不能把它读成 0
      },
      budget: {
        // active 只表示「用户设了金额预算」。曾经这里读的是 p.budgetActive（挂错了层），
        // 导致账本里永远 active:false —— 语义上等于告诉前端「这场会没有预算」。
        active: p.amount != null,
        amount: p.amount, currency: p.currency, onExceed: p.onExceed,
        unknownPolicy: p.unknownPolicy,
        inScope: p.inScope, outOfScope: p.outOfScope, unknownModels: p.unknownModels,
      },
      calls: { ...this.calls },
      exceeded: this.exceeded,
    };
  }

  /** 供快照携带的极简状态：前端只需要知道「还剩多少 / 是否已停」 */
  summary() {
    const p = this.policy;
    const spent = p.currency ? (this.knownSpend[p.currency] ?? 0) : null;
    return {
      active: p.amount != null,
      currency: p.currency,
      amount: p.amount,
      spent: spent == null ? null : Number(spent.toFixed(8)),
      remaining: p.currency && p.amount != null ? Number(Math.max(0, p.amount - spent).toFixed(8)) : null,
      unknownTurns: this.unknown.turns,
      unknownCostNote: this.unknown.turns > 0 ? '存在费用未知的轮次，未计入金额' : null,
      exceeded: this.exceeded?.code ?? null,
    };
  }
}
