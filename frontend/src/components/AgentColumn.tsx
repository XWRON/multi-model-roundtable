import { useMemo } from 'react';
import type { AgentView, MeetingState } from '../state/types';
import { firstRoundTurn, formatMoney, isTerminal } from '../state/selectors';
import { DiscussionText } from './DiscussionText';

function statusLabel(a: Pick<AgentView, 'status'>): { text: string; tone: 'idle' | 'run' | 'ok' | 'warn' | 'bad' | 'muted' } {
  switch (a.status) {
    case 'running':
      return { text: '生成中', tone: 'run' };
    case 'done':
      return { text: '已完成', tone: 'ok' };
    case 'aborted':
      // 崩溃恢复后的在飞 turn 记 aborted：显示「已中断」而不是「生成中」。
      return { text: '已中断', tone: 'warn' };
    case 'skipped':
      return { text: '已跳过', tone: 'muted' };
    case 'error':
      return { text: '出错', tone: 'bad' };
    case 'idle':
    default:
      return { text: '待发言', tone: 'idle' };
  }
}

export function AgentColumn(props: {
  agent: AgentView;
  state: MeetingState;
  role?: string;
  firstRound: boolean;
  canDirect: boolean;
  onDirect: () => void;
  canStop: boolean;
  canSkip: boolean;
  skipDisabledReason: string | null;
  onStop: () => void;
  onSkip: () => void;
}) {
  const { agent, state } = props;
  const label = statusLabel(agent);
  const first = props.firstRound ? firstRoundTurn(agent) : undefined;
  const firstStatus = first && statusLabel(first);
  const model = state.models.find((m) => m.id === agent.id);

  const costText = useMemo(() => {
    if (agent.cost === null || agent.costCurrency === null) return null;
    return formatMoney(agent.cost, agent.costCurrency);
  }, [agent.cost, agent.costCurrency]);

  // 降级期间被拒的回合不是错误：agent_skipped{reason:'persistence_degraded'} 不显示红色。
  const skippedByDegrade = agent.status === 'skipped' && agent.skippedReason === 'persistence_degraded';

  return (
    <section className="col" data-tone={label.tone}>
      <header className="col-head">
        <div className="col-title">
          <span className="agent-avatar" aria-hidden="true">{agent.name.slice(0, 1).toUpperCase()}</span><strong>{agent.name}</strong>
          <span className={`chip chip-${label.tone}`}>{props.firstRound ? "当前 · " : null}{label.text}</span>
        </div>
        {props.role ? <div className="col-sub">建议角色 · {props.role}</div> : null}
        <div className="col-sub">
          {model ? `${model.vendor} · ${model.model}` : agent.id}
          {model?.priceStatus === 'unknown' ? ' · 价目未知' : ''}
        </div>
      </header>

      {state.gatedWaiting > 0 && agent.status === 'idle' ? (
        <div className="col-note">等待恢复</div>
      ) : null}

      <div className="col-body">
        {props.firstRound ? <div className="first-round-result" data-turn-id={first?.turnId}>
          {firstStatus ? <span className={'chip chip-' + firstStatus.tone}>{firstStatus.text}</span> : <p className="hint">暂无可独立核对的首轮记录。{agent.text ? '当前为合并正文。' : ''}</p>}
          {first?.text ? <DiscussionText text={first.text} /> : null}
          {first?.error ? <p className="note-bad">{first.error.message}</p> : null}
          {first?.status === 'running' && !first.text ? <p className="empty">等待首轮输出…</p> : null}
        </div> : null}
        {(!props.firstRound || !first) && (agent.text ? <DiscussionText text={agent.text} /> : <p className="empty">{agent.status === 'running' ? '正在等待模型输出…' : '尚无发言内容'}</p>)}
      </div>

      <footer className="col-foot">
        {props.firstRound ? <p className="hint">当前会议状态与控制</p> : null}
        <div className="meta-line">
          <span>第 {agent.currentRound ?? '—'} 轮</span>
          <span>已发言 {agent.turnCount} 次</span>
          {agent.inFlightTurnId ? <span className="mono">在飞 {agent.inFlightTurnId}</span> : null}
        </div>

        {state.displayHeld && agent.heldChars > 0 ? (
          <div className="held">已冻结，{agent.heldChars} 字待补</div>
        ) : null}

        {agent.usage ? (
          <div className="meta-line">
            <span>
              Token · 输入 {agent.usage.inputTokens} / 输出 {agent.usage.outputTokens}
            </span>
            {costText ? <span>{costText}</span> : <span>费用未知（{agent.costReason ?? 'unknown'}）</span>}
          </div>
        ) : agent.turnCount > 0 ? <div className="meta-line">Token 与费用未核实</div> : null}

        {skippedByDegrade ? (
          <div className="note-muted">存储降级，本回合未启动（0 费用）</div>
        ) : agent.status === 'skipped' ? (
          <div className="note-muted">已跳过（{agent.skippedReason ?? '未提供原因'}）</div>
        ) : null}

        {agent.status === 'error' && agent.lastError ? (
          <div className="note-bad">
            {agent.lastError.code}：{agent.lastError.message}
          </div>
        ) : null}

        {!isTerminal(state) ? <><div className="col-actions">
          <button type="button" className="btn btn-ghost" disabled={!props.canDirect} onClick={props.onDirect}>向此模型追问</button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!props.canStop}
            onClick={props.onStop}
            title={props.canStop ? `停止 ${agent.inFlightTurnId}` : '没有在飞的发言可停'}
          >
            停止这条
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!props.canSkip}
            onClick={props.onSkip}
            title={props.skipDisabledReason ?? '跳过该参与者的下一轮'}
          >
            跳过下一轮
          </button>
        </div>
        {!props.canSkip && props.skipDisabledReason ? (
          <div className="hint">{props.skipDisabledReason}</div>
        ) : null}</> : null}
      </footer>
    </section>
  );
}
