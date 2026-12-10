import { useState } from 'react';
import type { MeetingState } from '../state/types';
import { isSnapshotView, isTerminal, projectionSummary } from '../state/selectors';

/**
 * 顶部常驻条。
 * - 存储降级（persistence.degraded=true）：常驻，不可关闭。
 * - 受损记录（projection.complete=false）：常驻，不可关闭，文案含 appliedSeq。
 * - 预算告警（budget_warning 事件）：常驻，不可自动消失。
 */
export function Banners(props: {
  state: MeetingState;
  manualReloadRequired: boolean;
  connectionError: string | null;
  onManualReload: () => void;
}) {
  const { state } = props;
  const [showDiag, setShowDiag] = useState(false);
  const proj = projectionSummary(state);
  const incomplete = state.projection?.complete === false;
  const degraded = state.persistence?.degraded === true;

  return (
    <div className="banners">
      {isSnapshotView(state) && !isTerminal(state) ? (
        <div className="banner banner-warn" role="status">
          <div>
            <strong>仅查看快照</strong>
            <span>{state.connection === "snapshot-only"
              ? "当前没有可用的实时会议订阅。"
              : "连接多次结束且没有收到更新，自动重连已停止。"} 会议控制暂不可用。</span>
          </div>
          <button type="button" className="btn" onClick={props.onManualReload}>重新加载</button>
        </div>
      ) : null}
      {incomplete ? (
        <div className="banner banner-bad" role="alert">
          <div>
            <strong>本场记录不完整</strong>
            <span>
              只展示截至 appliedSeq={proj.appliedSeq} 的可信内容；未应用的事件不会补进正文。
            </span>
          </div>
          <button type="button" className="btn btn-ghost" onClick={() => setShowDiag((v) => !v)}>
            {showDiag ? '收起诊断' : '查看诊断'}
          </button>
        </div>
      ) : null}

      {degraded ? (
        <div className="banner banner-warn" role="alert">
          <div>
            <strong>本场记录未完整保存，重启后可能丢失</strong>
            <span>存储写入失败（已失败 {state.persistence?.failures ?? 0} 次）。</span>
          </div>
          <button type="button" className="btn btn-ghost" onClick={() => setShowDiag((v) => !v)}>
            {showDiag ? '收起详情' : '查看详情'}
          </button>
        </div>
      ) : null}

      {state.budgetWarnings.map((w) => (
        <div className="banner banner-warn" key={`${w.code}-${w.message}`}>
          <div>
            <strong>预算提示</strong>
            <span>{w.message}</span>
          </div>
        </div>
      ))}

      {props.connectionError ? (
        <div className="banner banner-bad">
          <div>
            <strong>连接异常</strong>
            <span>{props.connectionError}</span>
          </div>
          <button type="button" className="btn" onClick={props.onManualReload}>
            重新加载
          </button>
        </div>
      ) : null}

      {props.manualReloadRequired ? (
        <div className="banner banner-bad">
          <div>
            <strong>自动重连已停止</strong>
            <span>同一份不完整快照最多自动重连 1 次；需要你手动重新加载。</span>
          </div>
          <button type="button" className="btn" onClick={props.onManualReload}>
            重新加载
          </button>
        </div>
      ) : null}

      {showDiag ? (
        <div className="diag">
          <h4>诊断</h4>
          <dl>
            <dt>appliedSeq</dt>
            <dd className="mono">{proj.appliedSeq ?? '—'}</dd>
            <dt>reasons</dt>
            <dd className="mono">{proj.reasons.length ? proj.reasons.join(', ') : '—'}</dd>
            <dt>unapplied</dt>
            <dd className="mono">{proj.unappliedCount}</dd>
            <dt>missingSeqs</dt>
            <dd className="mono">{proj.missingSeqs.length ? proj.missingSeqs.join(', ') : '—'}</dd>
            <dt>mergedTurns</dt>
            <dd className="mono">{proj.mergedTurns ?? '—'}</dd>
            {state.persistence ? (
              <>
                <dt>persistence.failures</dt>
                <dd className="mono">{state.persistence.failures}</dd>
                <dt>persistence.lastError</dt>
                <dd className="mono">{state.persistence.lastError ?? '—'}</dd>
                <dt>persistence.episodes</dt>
                <dd className="mono">{state.persistence.episodes}</dd>
                <dt>persistence.blockedTurns</dt>
                <dd className="mono">{state.persistence.blockedTurns}</dd>
              </>
            ) : null}
            <dt>未知事件类型</dt>
            <dd className="mono">
              {state.unknownTypeCount}
              {state.unknownTypes.length ? `（${state.unknownTypes.join(', ')}）` : ''}
            </dd>
            <dt>上报的异常</dt>
            <dd className="mono">{state.anomalies.length}</dd>
          </dl>
          {state.anomalies.length ? (
            <ul className="anomalies">
              {state.anomalies.slice(-8).map((a, i) => (
                <li key={i} className="mono">
                  [{a.kind}] {a.detail}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
