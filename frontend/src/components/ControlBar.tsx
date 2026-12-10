import { useRef, useState } from 'react';
import type { MeetingState } from '../state/types';
import {
  canEnd,
  canHoldDisplay,
  canInterject,
  canPauseMeeting,
  canReleaseDisplay,
  canResumeMeeting,
} from '../state/selectors';
import type { ControlNotice } from '../state/useMeeting';

/** 两个暂停轴必须分开做控件，不许合并成一个「暂停」。 */
export function ControlBar(props: {
  state: MeetingState;
  notice: ControlNotice | null;
  onHold: () => void;
  onRelease: () => void;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  target: string | null;
  onTargetChange: (target: string | null) => void;
  onInterject: (text: string, target: string | null) => Promise<boolean>;
  onDismissNotice: () => void;
}) {
  const { state } = props;
  const [text, setText] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const canSend = canInterject(state) && state.connection === 'open';
  const target = state.agents.find((agent) => agent.id === props.target);
  const targetAvailable = props.target === null || target !== undefined;
  const [confirmEnd, setConfirmEnd] = useState(false);

  const submit = async () => {
    if (inFlight.current || !canSend || !targetAvailable) return;
    if (!text.trim()) {
      // 400 empty_interjection：输入框内提示，不弹窗（按钮本来也禁用，这里是兜底）。
      setInlineError('插话内容不能为空');
      return;
    }
    setInlineError(null);
    setFeedback(null);
    inFlight.current = true;
    setBusy(true);
    try {
      const ok = await props.onInterject(text, props.target);
      if (ok) {
        setText('');
        setFeedback('已排队 · ' + (target?.name ?? '全体模型'));
      } else {
        setInlineError('插话未获入队确认，已保留草稿。');
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="controls">
      <div className="ctl-group">
        <span className="ctl-label">显示</span>
        <button type="button" className="btn" disabled={!canHoldDisplay(state)} onClick={props.onHold}>
          冻结画面
        </button>
        <button type="button" className="btn" disabled={!canReleaseDisplay(state)} onClick={props.onRelease}>
          恢复画面
        </button>
        <span className="ctl-state">
          {state.displayHeld ? '已冻结（上游继续跑）' : '实时推送中'}
        </span>
      </div>

      <div className="ctl-group">
        <span className="ctl-label">会议</span>
        <button type="button" className="btn" disabled={!canPauseMeeting(state)} onClick={props.onPause}>
          暂停发言
        </button>
        <button type="button" className="btn" disabled={!canResumeMeeting(state)} onClick={props.onResume}>
          恢复发言
        </button>
        <span className="ctl-state">
          {state.meetingPaused ? '本轮收尾中（不再起新发言）' : '调度中'}
        </span>
      </div>

      <div className="ctl-group">
        <span className="ctl-label">插话</span>
        <select className="input" aria-label="回复模型" value={props.target ?? ""}
          disabled={!canSend || busy} onChange={(event) => {
            setFeedback(null);
            props.onTargetChange(event.currentTarget.value || null);
          }}>
          <option value="">全体模型</option>
          {!targetAvailable ? <option value={props.target ?? ""}>所选模型暂不可用</option> : null}
          {state.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
        <input
          className="input"
          id="interjection-text"
          aria-label="用户插话"
          value={text}
          placeholder="插话会在本轮结束后补一轮"
          disabled={!canSend || busy}
          onChange={(e) => {
            setText(e.target.value);
            if (inlineError) setInlineError(null);
            if (feedback) setFeedback(null);
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={!canSend || !targetAvailable || busy || !text.trim()}
          onClick={submit}
        >
          {busy ? "发送中…" : "发送"}
        </button>
        {inlineError ? <span className="hint hint-bad" role="alert">{inlineError}</span> : null}
        {feedback ? <span className="ctl-state" role="status">{feedback}</span> : null}
        {canInterject(state) && !canSend ? <span className="ctl-state">等待会议重连后发送</span> : null}
      </div>

      <div className="ctl-group">
        <span className="ctl-label">收尾</span>
        <button type="button" className="btn btn-danger" disabled={!canEnd(state)} onClick={() => setConfirmEnd(!confirmEnd)} aria-expanded={confirmEnd}>
          结束会议
        </button>
        {confirmEnd && canEnd(state) ? <div className="end-confirm">
          <span>结束后将停止整场讨论。</span>
          <button type="button" className="btn btn-danger" onClick={() => { setConfirmEnd(false); props.onEnd(); }}>确认结束</button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirmEnd(false)}>取消</button>
        </div> : null}
      </div>

      {props.notice ? (
        <div className={`notice notice-${props.notice.descriptor.isFrontendBug ? 'bug' : 'info'}`}>
          <div>
            <strong>{props.notice.source}</strong>
            <span>{props.notice.descriptor.userMessage}</span>
            {props.notice.turnId ? <span className="mono">turnId={props.notice.turnId}</span> : null}
            {props.notice.round !== null ? <span className="mono">round={props.notice.round}</span> : null}
            <span className="mono muted">code={props.notice.code}</span>
          </div>
          <button type="button" className="btn btn-ghost" onClick={props.onDismissNotice}>
            知道了
          </button>
        </div>
      ) : null}
    </div>
  );
}
