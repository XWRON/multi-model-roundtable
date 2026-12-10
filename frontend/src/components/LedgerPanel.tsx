import { useState } from 'react';
import type { Ledger, MeetingSummary } from '@contract/roundtable.types';
import { formatMoney, ledgerRows } from '../state/selectors';
import type { EndCounts } from '../state/types';

/**
 * 账本面板。
 * 硬规则（§2.3 / §8）：
 * - 只读 ledger.byCurrency 与 ledger.unknown；
 * - 按币种分行，未知费用单独一行「未知（N 轮）」；
 * - **不出现任何跨币种求和的字样**，不做汇率折算。
 */
export function LedgerPanel(props: {
  ledger: Ledger | null;
  summary?: MeetingSummary | null;
  readonly: boolean;
  onRefresh: () => void;
}) {
  const rows = ledgerRows(props.ledger);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');

  const asText = () => {
    const ledger = props.ledger;
    if (!ledger) return '';
    const lines = ['账本（分币种）'];
    for (const row of rows) {
      if (row.kind === 'currency') {
        lines.push(`${row.currency}\t已知费用 ${row.amountText}\t轮次 ${row.turns}\t预算 ${row.budgetText ?? '—'}\t剩余 ${row.remainingText ?? '—'}`);
      } else {
        lines.push(`未知\t${row.turns} 轮\t费用未知`);
      }
    }
    if (ledger.turns?.length) {
      lines.push('', `逐轮明细（${ledger.turns.length} 条）`);
      for (const turn of ledger.turns) {
        lines.push([
          turn.turnId ?? '（skip 无 turnId）',
          turn.agentId,
          `第 ${turn.round} 轮`,
          turn.status,
          turn.usage ? `${turn.usage.inputTokens} / ${turn.usage.outputTokens}` : '—',
          turn.cost == null || turn.costCurrency == null
            ? `未知（${turn.costReason ?? 'unknown'}）` : formatMoney(turn.cost, turn.costCurrency),
        ].join('\t'));
      }
    }
    lines.push('', '金额按币种分列，跨币种不相加；费用未知的轮次不参与金额运算。');
    return lines.join('\n');
  };

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(asText());
      setCopyState('ok');
    } catch {
      setCopyState('fail');
    }
  };

  const download = () => {
    if (!props.ledger) return;
    const blob = new Blob([JSON.stringify(props.ledger, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `ledger-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="ledger">
      <header className="ledger-head">
        <h3>账本（分币种）</h3>
        <button type="button" className="btn btn-ghost" onClick={props.onRefresh}>
          刷新账本
        </button>
      </header>

      {!props.ledger ? <p className="empty">（账本读取中…）</p> : null}

      {props.ledger ? (
        <>
          <div className="ledger-scroll" tabIndex={0} aria-label="分币种账本"><table className="ledger-table">
            <thead>
              <tr>
                <th>币种</th>
                <th>已知费用</th>
                <th>轮次</th>
                <th>预算</th>
                <th>剩余</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) =>
                r.kind === 'currency' ? (
                  <tr key={r.currency}>
                    <td>{r.currency}</td>
                    <td className="mono">{r.amountText}</td>
                    <td>{r.turns}</td>
                    <td className="mono">{r.budgetText ?? '—'}</td>
                    <td className="mono">{r.remainingText ?? '—'}</td>
                  </tr>
                ) : (
                  <tr key="unknown" className="row-unknown">
                    <td>未知</td>
                    <td>未知（{r.turns} 轮）</td>
                    <td>{r.turns}</td>
                    <td>—</td>
                    <td>—</td>
                  </tr>
                ),
              )}
            </tbody>
          </table></div>

          <p className="hint">
            金额按币种分列，跨币种不相加；费用未知的轮次不参与任何金额运算。
          </p>

          {props.ledger.turns?.length ? (
            <details className="turns">
              <summary>逐轮明细（{props.ledger.turns.length} 条）</summary>
              <div className="ledger-scroll" tabIndex={0} aria-label="发言账本"><table className="ledger-table">
                <thead>
                  <tr>
                    <th>turnId</th>
                    <th>参与者</th>
                    <th>轮</th>
                    <th>状态</th>
                    <th>Token 输入 / 输出</th>
                    <th>费用</th>
                  </tr>
                </thead>
                <tbody>
                  {props.ledger.turns.map((t, i) => (
                    <tr key={t.turnId ?? `${t.agentId}-${t.round}-${i}`}>
                      <td className="mono">{t.turnId ?? '—（skip 无 turnId）'}</td>
                      <td>{props.summary?.turnId && t.turnId === props.summary.turnId
                        ? '总结 · ' + (props.summary.modelName || props.summary.modelId) : t.agentId}</td>
                      <td>{t.round}</td>
                      <td>{t.status}</td>
                      <td>{t.usage ? `${t.usage.inputTokens} / ${t.usage.outputTokens}` : '—'}</td>
                      <td className="mono">
                        {t.cost == null || t.costCurrency == null
                          ? `未知（${t.costReason ?? 'unknown'}）`
                          : formatMoney(t.cost, t.costCurrency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </details>
          ) : null}

          <div className="ledger-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={props.readonly || !props.ledger}
              title={props.readonly ? '记录不完整，不可导出' : '导出完整账本 JSON'}
              onClick={download}
            >
              导出账本 JSON
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={props.readonly || !props.ledger}
              title={props.readonly ? '记录不完整，不可复制全文' : '复制账本摘要与逐轮明细'}
              onClick={() => void copyAll()}
            >
              {copyState === 'ok' ? '已复制全文' : copyState === 'fail' ? '复制失败，请重试' : '复制全文'}
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}

/** 结束态：只做收尾展示；金额一律来自 GET /ledger，不从 meeting_end 读。 */
export function EndState(props: {
  title: string;
  detail: string;
  counts: EndCounts | null;
  sawMeetingEnd: boolean;
  readonly: boolean;
}) {
  const c = props.counts;
  return (
    <section className={`endstate ${props.readonly ? 'endstate-readonly' : ''}`}>
      <h3>{props.title}</h3>
      <p>{props.detail}</p>
      {props.readonly ? <p className="note-bad">本场记录不完整，已进入只读：停止 / 跳过 / 插话 / 暂停 / 导出均已禁用。</p> : null}
      {c ? (
        <p className="meta-line">
          <span>完成 {c.doneTurns ?? '—'}</span>
          <span>中止 {c.abortedTurns ?? '—'}</span>
          <span>出错 {c.errorTurns ?? '—'}</span>
          <span>被降级拒绝 {c.blockedTurns ?? '—'}</span>
          <span>费用未知 {c.costUnknownTurns ?? '—'}</span>
        </p>
      ) : (
        <p className="hint">
          {props.sawMeetingEnd
            ? '（meeting_end 未带计数，按可选读）'
            : '（本场没有 meeting_end 事件：重启收尾的会议不补发它，终态以快照为准）'}
        </p>
      )}
      {/* 「继续」按钮不存在：服务端不接受再 start（409）。 */}
    </section>
  );
}
