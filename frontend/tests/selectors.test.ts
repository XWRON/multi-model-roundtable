import { describe, expect, it } from 'vitest';
import { meetingReducer } from '../src/state/reducer';
import { initialMeetingState } from '../src/state/types';
import {
  canSkip,
  formatMoney,
  isDamaged,
  isReadonly,
  ledgerRows,
  reachableStatus,
  skipDisabledReason,
  stopReasonCopy,
} from '../src/state/selectors';
import { fixtureLedger, fixtureSnapshot } from '../src/services/mock/fixtures';
import { SCENARIOS } from '../src/services/mock/scenarios';

const fromSnapshot = (s: typeof fixtureSnapshot) =>
  meetingReducer(initialMeetingState, { type: 'snapshot', snapshot: s });

describe('受损判定（§2.12）', () => {
  it('persistence 全零 + projection.complete=false 仍然是受损会议', () => {
    const st = fromSnapshot(SCENARIOS['l2-damaged'].snapshot);
    expect(st.persistence?.degraded).toBe(false);
    expect(st.persistence?.failures).toBe(0);
    expect(st.projection?.complete).toBe(false);
    expect(isDamaged(st)).toBe(true);
    expect(isReadonly(st)).toBe(true);
  });

  it('persistence.degraded=true 本身不算「受损」，只出降级警示条', () => {
    const st = fromSnapshot(SCENARIOS.degraded.snapshot);
    expect(st.persistence?.degraded).toBe(true);
    expect(isDamaged(st)).toBe(false);
  });

  it('ERROR + stop.reason=process_restart 判受损', () => {
    const st = fromSnapshot({
      ...fixtureSnapshot,
      status: 'ERROR',
      stop: { reason: 'process_restart', code: 'process_restart', at: 1, detail: null },
    });
    expect(isDamaged(st)).toBe(true);
    expect(stopReasonCopy(st)?.detail).toBe('会议在服务重启时中断，已保留已完成的内容与已花费用');
  });

  it('ERROR + stop.reason=persistence_degraded 用 blockedTurns 文案', () => {
    const st = fromSnapshot(SCENARIOS['blocked-turns'].snapshot);
    expect(isDamaged(st)).toBe(true);
    expect(stopReasonCopy(st)?.detail).toContain('存储故障导致 2 个回合未能开始');
  });

  it('正常结束的会议不判受损', () => {
    expect(isDamaged(fromSnapshot(fixtureSnapshot))).toBe(false);
  });
});

describe('状态分支只覆盖六个值', () => {
  it('白名单外状态返回 null（默认分支不写 UI）', () => {
    expect(reachableStatus('IDLE')).toBe('IDLE');
    expect(reachableStatus('DISCUSSING')).toBe('DISCUSSING');
    expect(reachableStatus('COMPLETED')).toBe('COMPLETED');
    expect(reachableStatus('ERROR')).toBe('ERROR');
    // 阶段 1 不可达的值一律 null
    expect(reachableStatus('WAITING' as never)).toBeNull();
    expect(reachableStatus(null)).toBeNull();
  });
});

describe('skip 可用性（§2.2）', () => {
  const running = { ...fixtureSnapshot, status: 'DISCUSSING' as const, seq: 0 };

  it('未暂停 → 不可用，理由是「先暂停会议」', () => {
    const st = fromSnapshot(running);
    expect(canSkip(st)).toBe(false);
    expect(skipDisabledReason(st)).toContain('先暂停会议');
  });

  it('已暂停但本轮未收尾（有在飞 turn）→ 不可用', () => {
    const st = fromSnapshot({
      ...running,
      meetingPaused: true,
      agents: running.agents.map((a) => ({ ...a, status: 'running' as const, turnId: 'trn_x' })),
    });
    expect(canSkip(st)).toBe(false);
    expect(skipDisabledReason(st)).toContain('本轮收尾中');
  });

  it('暂停 + 本轮已收尾 → 可用', () => {
    const st = fromSnapshot({
      ...running,
      meetingPaused: true,
      agents: running.agents.map((a) => ({ ...a, status: 'done' as const, turnId: null })),
    });
    expect(canSkip(st)).toBe(true);
    expect(skipDisabledReason(st)).toBeNull();
  });

  it('受损只读模式下永远不可用', () => {
    const st = fromSnapshot({
      ...SCENARIOS['l2-damaged'].snapshot,
      meetingPaused: true,
    });
    expect(canSkip(st)).toBe(false);
    expect(skipDisabledReason(st)).toContain('只读');
  });
});

describe('账本：分币种 + 未知单独一行（§2.3）', () => {
  it('按币种分行，未知单独一行', () => {
    const rows = ledgerRows(fixtureLedger);
    expect(rows.map((r) => r.kind)).toEqual(['currency', 'unknown']);
    expect(rows[0].currency).toBe('USD');
    expect(rows[1].turns).toBe(fixtureLedger.unknown.turns);
    expect(rows[1].amountText).toBeNull();
  });

  it('金额原样展示，不做四舍五入', () => {
    expect(formatMoney(0.000196, 'USD')).toBe('$0.000196');
    expect(formatMoney(0.001442, 'CNY')).toBe('¥0.001442');
    expect(formatMoney(null, 'USD')).toBeNull();
  });

  it('样本账本里没有跨币种求和字段', () => {
    expect('total' in (fixtureLedger as unknown as Record<string, unknown>)).toBe(false);
    expect('crossCurrencyTotal' in (fixtureLedger as unknown as Record<string, unknown>)).toBe(false);
    expect(fixtureLedger.unknown.costIsZero).toBe(false);
  });
});
