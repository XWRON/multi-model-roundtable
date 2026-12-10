import { useState } from 'react';
import type { Ledger, MeetingSummary } from '@contract/roundtable.types';
import { formatMoney } from '../state/selectors';
import type { AgentView } from '../state/types';
import { DiscussionText } from './DiscussionText';

export const summaryStatusLabels: Record<MeetingSummary['status'], string> = {
  pending: '等待讨论结束',
  running: '生成中',
  completed: '已完成',
  failed: '生成失败',
  budget_blocked: '预算不足',
  cancelled: '已取消',
};

/**
 * 会议总结的独立面板。
 *
 * 硬规则：总结正文只在这里渲染，绝不进入讨论列或时间线。
 * 复用参会模型时，标注「复用参会模型」，但仍然是独立面板，不与讨论正文混排。
 */
export function SummaryPanel(props: {
  summary: MeetingSummary;
  agents: AgentView[];
  ledger: Ledger | null;
  onBackToDiscussion: () => void;
}) {
  const { summary } = props;
  const turn = summary.turnId
    ? props.ledger?.turns?.find((item) => item.turnId === summary.turnId) ?? null
    : null;
  const reused = props.agents.some((agent) => agent.id === summary.modelId);
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(summary.text);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
    window.setTimeout(() => setCopied('idle'), 2000);
  };

  return (
    <section className="summary-panel" aria-labelledby="summary-panel-title">
      <header className="summary-panel-head">
        <div>
          <h2 id="summary-panel-title">会议总结</h2>
          <p className="summary-sub">
            独立于讨论的过程记录，只呈现综合结论。
            {reused ? '本次总结复用参会模型，但输出仍单独存放在这里。' : ''}
          </p>
        </div>
        <div className="summary-actions">
          <span className={`chip chip-${summaryChip(summary.status)}`} role="status">
            {summaryStatusLabels[summary.status]}
          </span>
          <button type="button" className="btn btn-ghost" onClick={props.onBackToDiscussion}>
            ← 返回讨论
          </button>
        </div>
      </header>

      <p className="meta-line summary-meta">
        <span>模型 · {summary.modelName || summary.modelId}{reused ? '（复用参会模型）' : '（未参会）'}</span>
        {summary.text ? <span>{summary.text.length} 字符</span> : null}
        {turn?.usage ? <span>token {turn.usage.inputTokens} / {turn.usage.outputTokens}</span> : null}
        {turn && turn.cost != null && turn.costCurrency
          ? <span>费用 {formatMoney(turn.cost, turn.costCurrency)}</span>
          : turn ? <span>费用未知</span> : null}
      </p>

      {summary.error ? (
        <p className="hint hint-bad">总结失败：{summary.error.message}（{summary.error.code}）</p>
      ) : null}

      {summary.text ? (
        <article className="summary-body"><DiscussionText text={summary.text} headings /></article>
      ) : (
        <p className="summary-empty" role="status">
          {summary.status === 'running' ? '正在生成总结，完成后会出现在这里。'
            : summary.status === 'pending' ? '讨论正常结束后，总结会出现在这里。'
              : '暂无总结正文。'}
        </p>
      )}

      {summary.text ? (
        <footer className="summary-foot">
          <button type="button" className="btn btn-ghost" onClick={() => void copy()}>
            {copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败，请手动选择' : '复制总结全文'}
          </button>
        </footer>
      ) : null}
    </section>
  );
}

function summaryChip(status: MeetingSummary['status']): string {
  switch (status) {
    case 'completed':
      return 'ok';
    case 'running':
    case 'pending':
      return 'run';
    case 'budget_blocked':
      return 'warn';
    case 'failed':
      return 'bad';
    default:
      return 'muted';
  }
}
