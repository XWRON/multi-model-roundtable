import { useState } from 'react';
import { useMeeting } from '../state/useMeeting';
import { api } from '../services';
import { ApiError } from '../api/http';
import { describeError } from '../api/errors';
import { AgentColumn } from './AgentColumn';
import { Banners } from './Banners';
import { ControlBar } from './ControlBar';
import { EndState, LedgerPanel } from './LedgerPanel';
import {
  canSkip,
  canInterject,
  canStopAgent,
  reachableStatus,
  skipDisabledReason,
  stopReasonCopy,
  isDamaged,
  isDegraded,
  isTerminal,
  isSnapshotView,
  formatMoney,
} from '../state/selectors';
import type { MeetingState } from '../state/types';
import { meetingRole, splitMeetingTopic } from '../meetingBrief';
import { Icon } from './Icon';
import { DiscussionText } from './DiscussionText';
import { SummaryPanel, summaryStatusLabels } from './SummaryPanel';
import { SummaryEmptyPanel } from './SummaryEmptyPanel';

function StatusLine({ status }: { status: ReturnType<typeof reachableStatus> }) {
  // 只写阶段 1 可达的六个值；其余走默认分支，什么都不显示。
  switch (status) {
    case 'IDLE':
      return <span className="status status-idle">待启动</span>;
    case 'INITIALIZING':
      return <span className="status status-run">初始化中</span>;
    case 'DISCUSSING':
      return <span className="status status-run">讨论中</span>;
    case 'PAUSED':
      return <span className="status status-warn">已暂停发言</span>;
    case 'COMPLETED':
      return <span className="status status-ok">已结束</span>;
    case 'ERROR':
      return <span className="status status-bad">异常结束</span>;
    default:
      return null;
  }
}

export function MeetingPage(props: { meetingId: string; onBack: () => void }) {
  const [view, setView] = useState<'parallel' | 'first' | 'timeline' | 'summary'>('parallel');
  const [target, setTarget] = useState<string | null>(null);
  const [mobileAgent, setMobileAgent] = useState<string | null>(null);
  const { state, ledger, notice, connectionError, manualReloadRequired, controls, readonly } = useMeeting(
    props.meetingId,
  );
  const terminal = isTerminal(state);
  const snapshotView = isSnapshotView(state);
  const canDirect = canInterject(state) && state.connection === 'open';
  const chooseTarget = (id: string) => {
    setTarget(id);
    document.getElementById('interjection-text')?.focus();
  };
  const copy = stopReasonCopy(state);
  const skipReason = skipDisabledReason(state);
  const activeAgent = state.agents.find((agent) => agent.id === mobileAgent) ?? state.agents[0];
  const { title, brief } = splitMeetingTopic(state.topic);
  const latestRound = Math.max(
    0, ...state.agents.map((agent) => agent.currentRound ?? 0),
    ...state.timeline.flatMap((entry) => 'round' in entry ? [entry.round] : []),
  );
  const budget = state.budget;
  const unknownTurns = ledger?.unknown.turns ?? budget?.unknownTurns ?? 0;
  const participantIds = state.agents.map((agent) => agent.id);
  const canGenerateSummary = state.status === 'COMPLETED' && !isDamaged(state) && !isDegraded(state)
    && state.connection !== 'offline-snapshot';
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const generateSummary = async (modelId: string) => {
    if (summaryBusy) return;
    setSummaryBusy(true);
    setSummaryError(null);
    try {
      await api.generateMeetingSummary(props.meetingId, modelId || undefined);
      controls.manualReload();
      setView('summary');
    } catch (error: unknown) {
      if (error instanceof ApiError) {
        const body = error.body as { message?: unknown } | null;
        setSummaryError(typeof body?.message === 'string' ? body.message : describeError(error.code, error.http).userMessage);
      } else {
        setSummaryError('总结生成失败，请稍后重试');
      }
      controls.manualReload();
    } finally {
      setSummaryBusy(false);
    }
  };

  return (
    <div className="page meeting-page">
      <header className="page-head meeting-heading">
        <div>
          <button type="button" className="text-link back-link" onClick={props.onBack}>← 返回工作台</button>
          <h1>{title || '正在读取会议…'}</h1>
          <div className="meeting-overview"><StatusLine status={reachableStatus(state.status)} />
            <span>轮次 {latestRound || '—'} / {state.maxRounds || '—'}</span>
            <span>{budget?.active && budget.currency && budget.amount !== null
              ? `预算 ${formatMoney(budget.amount, budget.currency)}`
              : budget ? '未设金额预算' : '预算待加载'}</span>
            {unknownTurns > 0 ? <span>未知费用 {unknownTurns} 轮</span> : null}
          </div>
        </div>
        {view !== 'summary' ? (
          <button
            type="button"
            className="btn summary-jump"
            onClick={() => setView('summary')}
          >
            {state.summary
              ? `会议总结 · ${summaryStatusLabels[state.summary.status]} →`
              : `会议总结 · ${terminal ? '未生成，点此生成' : '待生成'} →`}
          </button>
        ) : null}
        <details className="meeting-details">
          <summary>会议详情</summary>
          <p className="mono">会议 ID：{props.meetingId}</p>
          <p className="mono">seq={state.lastSeq ?? '—'} · {state.connection}</p>
          {brief ? <pre className="stream">{brief}</pre> : null}
        </details>
      </header>

      <Banners
        state={state}
        manualReloadRequired={manualReloadRequired}
        connectionError={connectionError}
        onManualReload={controls.manualReload}
      />

      {terminal && copy ? (
        <EndState
          title={copy.title}
          detail={copy.detail}
          counts={state.endCounts}
          sawMeetingEnd={state.sawMeetingEnd}
          readonly={readonly}
        />
      ) : null}

      {state.attachments.length ? (
        <section className="attachment-summary" aria-label="会议附件">
          <div className="attachment-summary-head">
            <h2>会议附件（{state.attachments.length}）</h2>
            <span className="hint">
              {(() => {
                const vision = state.models
                  .filter((model) => model.capabilities?.imageInput?.value === true)
                  .map((model) => model.name);
                return vision.length
                  ? `文本已进入讨论与总结上下文；图片会发送给可识图的模型（${vision.join('、')}），其余模型只收到文件名与大小。`
                  : '文本已进入讨论与总结上下文；本次模型均未声明可识图，图片只登记文件名与大小，不进入模型消息。';
              })()}
            </span>
          </div>
          <ul className="attachment-list">
            {state.attachments.map((item) => (
              <li key={item.id}>
                <span className={`chip ${item.kind === 'image' ? 'chip-warn' : 'chip-ok'}`}>
                  {item.kind === 'image' ? '图片' : '文本'}
                </span>
                <strong>{item.name}</strong>
                <span className="muted">
                  {item.size >= 1024 * 1024 ? `${(item.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(item.size / 1024))} KB`}
                  {item.kind === 'text' ? ` · ${item.textChars} 字符${item.truncated ? '（已截断）' : ''}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {view === 'summary' ? (
        state.summary ? (
          <SummaryPanel
            summary={state.summary}
            agents={state.agents}
            ledger={ledger}
            onBackToDiscussion={() => setView('parallel')}
          />
        ) : (
          <SummaryEmptyPanel
            participantIds={participantIds}
            completed={state.status === 'COMPLETED'}
            canGenerate={canGenerateSummary}
            busy={summaryBusy}
            error={summaryError}
            onGenerate={(modelId) => void generateSummary(modelId)}
          />
        )
      ) : <>
      {state.summary ? (
        <div className="summary-notice">
          <span>会议总结{summaryStatusLabels[state.summary.status]} · {state.summary.modelName || state.summary.modelId}；正文放在独立面板，不混入讨论记录。</span>
          <button type="button" className="text-link" onClick={() => setView('summary')}>只看总结 →</button>
        </div>
      ) : (
        <div className="summary-notice">
          <span>本次会议还没有总结；总结会单独放在这里，不混入讨论记录。</span>
          <button type="button" className="text-link" onClick={() => setView('summary')}>
            {terminal ? '生成会议总结 →' : '查看总结入口 →'}
          </button>
        </div>
      )}

      <div className="discussion-heading">
        <div><h2>讨论</h2><span>{state.agents.length ? `${state.agents.length} 个参与模型` : '等待模型信息'}</span></div>
        <div className="segmented" aria-label="讨论视图">
          <button type="button" aria-pressed={view === 'parallel'} onClick={() => setView('parallel')}><Icon name="columns" />并列</button>
          <button type="button" aria-pressed={view === 'first'} onClick={() => setView('first')}>首轮结果</button>
          <button type="button" aria-pressed={view === 'timeline'} onClick={() => setView('timeline')}><Icon name="list" />时间线</button>
        </div>
      </div>
      {view !== 'timeline' ? <>
      {view === 'first' ? <p className="hint">选择一位模型继续追问。要调整下一轮参与者，暂停发言并等在飞发言结束，再跳过相应模型。</p> : null}
      {state.agents.length > 1 ? <div className="agent-tabs" aria-label="选择模型">{state.agents.map((agent) => <button type="button" key={agent.id} aria-pressed={agent.id === activeAgent?.id} onClick={() => setMobileAgent(agent.id)}>{agent.name}</button>)}</div> : null}
      <div className="columns">
        {state.agents.map((a) => <div className="agent-slot" key={a.id} data-mobile-current={a.id === activeAgent?.id}>
          <AgentColumn
            agent={a}
            firstRound={view === 'first'}
            canDirect={canDirect}
            onDirect={() => chooseTarget(a.id)}
            state={state}
            role={meetingRole(brief, a.name)}
            canStop={canStopAgent(state, a.id)}
            canSkip={canSkip(state)}
            skipDisabledReason={skipReason}
            onStop={() => void controls.stopAgent(a.id)}
            onSkip={() => void controls.skipAgent(a.id)}
          /></div>
        )}
        {state.agents.length === 0 ? <p role="status" className="empty list-empty">正在等待会议快照…</p> : null}
      </div>
      </> : <DiscussionTimeline state={state} />}

      {view === 'timeline' && !terminal && !snapshotView ? <div className="timeline-agent-actions">{state.agents.map((agent) => (
        <div key={agent.id}><strong>{agent.name}</strong>
          <button type="button" className="btn btn-ghost" disabled={!canDirect} onClick={() => chooseTarget(agent.id)}>向此模型追问</button>
          <button type="button" className="btn btn-ghost" disabled={!canStopAgent(state, agent.id)} onClick={() => void controls.stopAgent(agent.id)}>停止这条</button>
          <button type="button" className="btn btn-ghost" disabled={!canSkip(state)} title={skipReason ?? undefined} onClick={() => void controls.skipAgent(agent.id)}>跳过下一轮</button>
        </div>
      ))}</div> : null}
      {!terminal && !snapshotView ? <><button type="button" className="btn btn-primary jump-controls" onClick={() => {
        document.getElementById('meeting-controls')?.scrollIntoView({ block: 'start' });
      }}><Icon name="chat" /> 插话与控制</button><div className="meeting-dock" id="meeting-controls">
      <ControlBar
        state={state}
        notice={notice}
        onHold={() => void controls.holdDisplay()}
        onRelease={() => void controls.releaseDisplay()}
        onPause={() => void controls.pauseMeeting()}
        onResume={() => void controls.resumeMeeting()}
        onEnd={() => void controls.endMeeting()}
        target={target}
        onTargetChange={setTarget}
        onInterject={controls.interject}
        onDismissNotice={controls.dismissNotice}
      />
      </div></> : notice ? <p role="status" className="notice notice-info">{notice.descriptor.userMessage}</p> : null}

      </>}

      {terminal ? <LedgerPanel ledger={ledger} summary={state.summary} readonly={readonly} onRefresh={controls.refreshLedger} /> : null}
    </div>
  );
}

function DiscussionTimeline({ state }: { state: MeetingState }) {
  const snapshots = state.agents.filter((agent) => agent.snapshotText);
  const entries = [
    ...state.timeline.map((entry, index) => {
      const text = entry.kind === 'round_start' ? `第 ${entry.round} 轮开始`
        : entry.kind === 'round_end' ? `第 ${entry.round} 轮结束`
        : entry.kind === 'turn_gated' ? `等待恢复 · ${entry.waiting} 条发言`
        : entry.text;
      return { key: `meeting-${index}`, at: entry.at, title: entry.kind === 'user_message'
        ? '用户插话 · ' + (entry.target ? state.agents.find((agent) => agent.id === entry.target)?.name ?? entry.target : '全体模型')
        : null, text };
    }),
    ...state.agents.flatMap((agent) => agent.turns.map((turn) => ({
      key: turn.turnId, at: turn.startedAt ?? 0,
      title: `${agent.name}${turn.round !== null ? ` · 第 ${turn.round} 轮` : ''}`,
      text: turn.text || turn.error?.message || (turn.status === 'running' ? '等待输出…' : '无正文'),
    }))),
  ].sort((a, b) => a.at - b.at);
  return <section aria-label="讨论时间线" className="discussion-timeline">
    {snapshots.length ? <details className="snapshot-history" open><summary>快照中的已有发言</summary>
      {snapshots.map((agent) => <article key={agent.id}><h3>{agent.name}</h3><DiscussionText text={agent.snapshotText ?? ''} /></article>)}
    </details> : null}
    {entries.length ? <ol>{entries.map((entry) => <li key={entry.key}>{entry.title ? <h3>{entry.title}</h3> : null}<DiscussionText text={entry.text} /></li>)}</ol> : null}
    {!entries.length && !snapshots.length ? <p className="list-empty">讨论开始后，发言和插话会出现在这里。</p> : null}
  </section>;
}
