import { useEffect, useRef, useState } from 'react';
import type {
  BudgetPolicyEcho,
  BudgetWarning,
  CreateMeetingResponse,
  MeetingAttachment,
  OnExceed,
  Participant,
  UnknownCapMode,
} from '@contract/roundtable.types';
import { api } from '../services';
import { ApiError } from '../api/http';
import { buildMeetingTopic, splitMeetingTopic } from '../meetingBrief';

type FieldErrors = Partial<Record<'topic' | 'participants' | 'budget' | 'rounds' | 'summary' | 'attachments', string>>;

type AttachmentDraft = MeetingAttachment & { draftId: string };

const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT = 40_000;
const EXT_MIME: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/plain', json: 'application/json',
  yml: 'application/yaml', yaml: 'application/yaml', xml: 'application/xml',
  log: 'text/plain', js: 'text/plain', mjs: 'text/plain', cjs: 'text/plain',
  ts: 'text/plain', tsx: 'text/plain', jsx: 'text/plain', py: 'text/plain',
  go: 'text/plain', java: 'text/plain', rs: 'text/plain', sql: 'text/plain',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
};

function mimeOf(file: File) {
  if (file.type) return file.type.toLowerCase();
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MIME[ext] ?? '';
}

function isTextMime(mime: string) {
  return mime.startsWith('text/') || ['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(mime);
}

function isImageMime(mime: string) {
  return ['image/png', 'image/jpeg', 'image/webp'].includes(mime);
}

function humanSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function readDraft(file: File): Promise<{ ok: true; draft: AttachmentDraft } | { ok: false; message: string }> {
  const mime = mimeOf(file);
  if (file.size > MAX_ATTACHMENT_BYTES) return { ok: false, message: `${file.name} 超过 2MB` };
  const draftId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (isImageMime(mime)) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
    return {
      ok: true,
      draft: { draftId, name: file.name.slice(0, 120), mime, size: file.size, kind: 'image', dataBase64: data.split(',')[1] ?? '' },
    };
  }
  if (!isTextMime(mime)) {
    return { ok: false, message: `${file.name} 的类型不支持（只收文本类与 png/jpg/webp 图片）` };
  }
  let text = await file.text();
  if (text.length > MAX_ATTACHMENT_TEXT) text = text.slice(0, MAX_ATTACHMENT_TEXT);
  return { ok: true, draft: { draftId, name: file.name.slice(0, 120), mime, size: file.size, kind: 'text', text } };
}

export function ConfigPage(props: { onStarted: (meetingId: string, title: string) => void }) {
  const [models, setModels] = useState<Participant[] | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [topic, setTopic] = useState('');
  const [question, setQuestion] = useState('');
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [guidance, setGuidance] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [maxRounds, setMaxRounds] = useState(1);
  // 总结默认开启（仍可手动关闭）：讨论结束后必须有一次全盘综合，避免“会开完了却没有结论”。
  const [automaticSummary, setAutomaticSummary] = useState(true);
  const [summaryModelId, setSummaryModelId] = useState('');
  const summaryModels = (models ?? []).filter((model) =>
    model.configured && (model.providerType === 'api' || model.providerType === 'mock'));
  // 总结始终可以开启。按「本次参会的模型数」判定：≥ 3 个参会模型时，
  // 要求留一个不参会的独立模型做总结；少于 3 个参会模型时允许复用参会模型。
  const summaryNeedsIndependent = selected.length >= 3;
  const summaryAvailable = summaryModels.length > 0;
  const summaryEligible = summaryNeedsIndependent
    ? summaryModels.filter((model) => !selected.includes(model.id)
      && !(models ?? []).some((participant) => selected.includes(participant.id)
        && participant.vendor === model.vendor && participant.model === model.model))
    : summaryModels;
  const selectedVision = (models ?? []).filter((model) =>
    selected.includes(model.id) && model.capabilities?.imageInput?.value === true);
  const [amount, setAmount] = useState<string>('');
  const [currency, setCurrency] = useState<'USD' | 'CNY' | ''>('');
  const [onExceed, setOnExceed] = useState<OnExceed>('stop_new_turns');
  const [unknownMode, setUnknownMode] = useState<UnknownCapMode>('call_cap');
  const [maxCalls, setMaxCalls] = useState<string>('1');
  const [maxTokens, setMaxTokens] = useState<string>('');
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [badParticipants, setBadParticipants] = useState<string[]>([]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateMeetingResponse | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  // 双击保护：点击的同一时刻就置位，不等 await。
  const creatingRef = useRef(false);
  const startingRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .listModels()
      .then((res) => {
        if (!alive) return;
        setModels(res.models);
      })
      .catch((e) => {
        if (!alive) return;
        setModelsError(
          e instanceof ApiError
              ? `读取模型列表失败（${e.code}）`
              : '读取模型列表失败',
        );
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!automaticSummary) return;
    // 参与者变化后原选择可能失效（被勾进讨论、或身份与参会模型重复），自动落到第一个合法项。
    if (!summaryEligible.some(({ id }) => id === summaryModelId)) {
      setSummaryModelId(summaryEligible[0]?.id ?? '');
    }
  }, [automaticSummary, summaryModelId, summaryEligible]);

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const addFiles = async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setFieldErrors((prev) => ({ ...prev, attachments: undefined }));
    if (attachments.length + incoming.length > MAX_ATTACHMENTS) {
      setFieldErrors((prev) => ({ ...prev, attachments: `最多 ${MAX_ATTACHMENTS} 个附件` }));
      return;
    }
    const results = await Promise.all(incoming.map(readDraft));
    const accepted: AttachmentDraft[] = [];
    const rejected: string[] = [];
    for (const result of results) {
      if (result.ok) accepted.push(result.draft);
      else rejected.push(result.message);
    }
    if (accepted.length) setAttachments((prev) => [...prev, ...accepted]);
    if (rejected.length) setFieldErrors((prev) => ({ ...prev, attachments: rejected.join('；') }));
  };

  const removeAttachment = (draftId: string) => {
    setAttachments((prev) => prev.filter((item) => item.draftId !== draftId));
  };

  const create = async () => {
    const summaryInvalid = automaticSummary && !summaryEligible.some(({ id }) => id === summaryModelId);
    if (!topic.trim() || !selected.length || summaryInvalid) {
      setFieldErrors({
        topic: topic.trim() ? undefined : '请填写会议主题',
        participants: selected.length ? undefined : '至少选择一个模型',
        summary: summaryInvalid ? '请选择一个已配置的总结模型' : undefined,
      });
      return;
    }
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    setFieldErrors({});
    setBadParticipants([]);

    const budget =
      amount.trim() === ''
        ? { onExceed, unknownPolicy: buildUnknownPolicy() }
        : {
            amount: Number(amount),
            currency: currency === '' ? null : currency,
            onExceed,
            unknownPolicy: buildUnknownPolicy(),
          };

    try {
      const res = await api.createMeeting({
        topic: buildMeetingTopic(topic, question, (models ?? []).filter((model) => selected.includes(model.id))
          .map(({ name, id }) => ({ name, role: roles[id] ?? '' })), guidance),
        participantIds: selected,
        maxRounds,
        summaryModelId: automaticSummary && summaryAvailable && summaryEligible.some(({ id }) => id === summaryModelId)
          ? summaryModelId : null,
        ...(attachments.length ? {
          attachments: attachments.map((item) => ({
            name: item.name, mime: item.mime, size: item.size, kind: item.kind,
            ...(item.text !== undefined ? { text: item.text } : {}),
            ...(item.dataBase64 ? { dataBase64: item.dataBase64 } : {}),
          })),
        } : {}),
        budget,
      });
      setCreated(res);
    } catch (e) {
      // 500 persist_failed：不要跳转、不要显示「已创建」；响应里也没有 meetingId。
      if (e instanceof ApiError) {
        if (e.code === 'persist_failed') {
          setCreateError('无法写入存储，请检查磁盘后重试');
        } else if (e.code === 'unknown_participant' || e.code === 'missing_credential') {
          setBadParticipants(e.unknownIds);
          setFieldErrors({ participants: e.code === 'missing_credential' ? '有参与者未配置凭据' : '存在未知参与者' });
        } else if (e.code.startsWith('invalid_budget') || e.code === 'budget_currency_required') {
          setFieldErrors({ budget: e.errors.map((x) => x.message ?? x.code).join('；') || '预算配置有误' });
        } else if (e.code === 'no_model_selected') {
          setFieldErrors({ participants: '至少选择一个模型' });
        } else if (e.code === 'summary_model_in_participants' || e.code === 'summary_model_same_as_participant') {
          setFieldErrors({ summary: '总结模型与参会模型相同，请换一个不参与讨论的模型' });
        } else if (e.code === 'invalid_request') {
          setFieldErrors({ topic: '议题不能为空' });
        } else {
          setCreateError(`建会失败（${e.code}）`);
        }
      } else {
        setCreateError('建会失败');
      }
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  function buildUnknownPolicy() {
    const policy: {
      mode: UnknownCapMode;
      maxCallsPerParticipant?: number | null;
      maxTokensTotal?: number | null;
    } = { mode: unknownMode };
    if (unknownMode === 'call_cap' || unknownMode === 'call_and_token_cap') {
      policy.maxCallsPerParticipant = maxCalls.trim() === '' ? null : Number(maxCalls);
    }
    if (unknownMode === 'token_cap' || unknownMode === 'call_and_token_cap') {
      policy.maxTokensTotal = maxTokens.trim() === '' ? null : Number(maxTokens);
    }
    return policy;
  }

  const start = async () => {
    if (!created || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    try {
      await api.startMeeting(created.meetingId, {});
      props.onStarted(created.meetingId, splitMeetingTopic(created.topic).title);
    } catch (e) {
      // 500 persist_failed：留在配置页，按钮恢复可点。
      if (e instanceof ApiError && e.code === 'persist_failed') {
        setStartError('无法写入存储，请检查磁盘后重试');
      } else if (e instanceof ApiError && e.code === 'meeting_already_started') {
        // 多半是双击：以快照状态为准，直接进会议页。
        props.onStarted(created.meetingId, splitMeetingTopic(created.topic).title);
      } else {
        setStartError(e instanceof ApiError ? `启动失败（${e.code}）` : '启动失败');
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  return (
    <div className="page config-page">
      <header className="page-head config-heading">
        <div>
          <h1>新建圆桌会议</h1>
          <p className="page-description">设定议题和参与者，确认预算后再启动。</p>
        </div>
        <div className="config-steps"><span data-active={!created}>1 配置</span><span data-active={!!created}>2 确认启动</span></div>
      </header>

      {modelsError ? <div className="banner banner-warn">{modelsError}</div> : null}

      <fieldset className="config-fields" disabled={!!created || creating}>
      <section className="card">
        <h3>讨论内容</h3>
        <label className="field">会议主题<input
          className="input input-wide"
          value={topic}
          placeholder="要讨论的问题"
          onChange={(e) => setTopic(e.target.value)}
        /></label>
        {fieldErrors.topic ? <div className="hint hint-bad">{fieldErrors.topic}</div> : null}
        <label className="field">初始问题<textarea className="input" rows={2} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="希望每个模型回答什么？（可选）" /></label>
      </section>

      <section
        className="card attachment-card"
        onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void addFiles(event.dataTransfer.files);
        }}
        onPaste={(event) => {
          const files = [...event.clipboardData.files];
          if (!files.length) return;
          event.preventDefault();
          void addFiles(files);
        }}
      >
        <div className="section-heading"><h3>会议附件</h3><span className="hint">可选</span></div>
        <div className={dragging ? 'dropzone is-drag' : 'dropzone'}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              void addFiles(event.target.files ?? []);
              event.target.value = '';
            }}
          />
          <p>把文件拖到这里，或 <button type="button" className="text-link" onClick={() => fileInputRef.current?.click()}>选择文件</button>；也可以直接粘贴图片。</p>
          <p className="hint">
            {selectedVision.length
              ? `图片会发送给可识图的模型：${selectedVision.map((m) => m.name).join('、')}；其余模型只收到文件名与大小。`
              : selected.length
                ? '当前已选模型均未声明可识图，图片只登记文件名与大小，不进入模型消息。'
                : '文本类（txt / md / csv / json / 代码）进入讨论与总结上下文；图片会发送给声明可识图的模型，其余模型只收到文件名与大小。'}
            单文件 ≤ 2MB，最多 6 个；图片按像素计入 token 预算。
          </p>
        </div>
        {attachments.length ? (
          <ul className="attachment-list">
            {attachments.map((item) => (
              <li key={item.draftId}>
                <span className={`chip ${item.kind === 'image' ? 'chip-warn' : 'chip-ok'}`}>{item.kind === 'image' ? '图片' : '文本'}</span>
                <strong>{item.name}</strong>
                <span className="muted">
                  {humanSize(item.size)}{item.kind === 'text' && item.text ? ` · ${item.text.length} 字符` : ''}
                </span>
                <button type="button" className="btn btn-ghost" onClick={() => removeAttachment(item.draftId)}>移除</button>
              </li>
            ))}
          </ul>
        ) : <p className="empty">还没有附件。</p>}
        {fieldErrors.attachments ? <div className="hint hint-bad">{fieldErrors.attachments}</div> : null}
      </section>

      <section className="card">
        <div className="section-heading"><h3>参与模型</h3><a href="#/models">查看模型配置</a></div>
        {models === null && !modelsError ? <p className="empty">（读取中…）</p> : null}
        {models?.length === 0 ? <p className="empty">（后端没有可用模型：请在服务端 .env 配置凭据）</p> : null}
        <ul className="models">
          {models?.map((m) => {
            const bad = badParticipants.includes(m.id) || !m.configured;
            const imageCap = m.capabilities?.imageInput;
            const imageLabel = imageCap?.value === true ? '可识图'
              : imageCap?.value === false ? '不支持图片' : '识图能力未核验';
            const imageClass = imageCap?.value === true ? 'cap-ok'
              : imageCap?.value === false ? 'cap-no' : 'cap-unknown';
            return (
              <li key={m.id} className={bad ? 'model model-bad' : 'model'}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.includes(m.id)}
                    disabled={!m.configured}
                    onChange={() => toggle(m.id)}
                  />
                  <span>
                    <strong>{m.name}</strong><small>{m.vendor} · {m.model} · {m.channel}</small>
                  </span>
                </label>
                <div className="model-meta">
                  <span className={`cap-badge ${imageClass}`}>{imageLabel}</span>
                  <span>{m.billing?.priceStatus === 'verified' ? `价目已核验（${m.billing.currency}）` : '价目未知'}</span>
                  {!m.configured ? <span className="hint-bad">未配置凭据</span> : null}
                </div>
                {selected.includes(m.id) ? <label className="field model-role">建议角色
                  <input className="input" value={roles[m.id] ?? ''} onChange={(event) => setRoles({ ...roles, [m.id]: event.target.value })} placeholder="例如：审查风险" />
                </label> : null}
              </li>
            );
          })}
        </ul>
        {fieldErrors.participants ? <div className="hint hint-bad">{fieldErrors.participants}</div> : null}
      </section>

      {summaryAvailable ? (
      <section className="card">
        <h3>会议总结</h3>
        <label className="field">
          <span><input
            type="checkbox"
            checked={automaticSummary}
            disabled={summaryEligible.length === 0}
            onChange={(e) => setAutomaticSummary(e.target.checked)}
          /> 讨论正常结束后自动总结</span>
        </label>
        {automaticSummary ? (
          <label className="field">总结模型
            <select className="input" value={summaryModelId} onChange={(e) => setSummaryModelId(e.target.value)}>
              <option value="">请选择总结模型</option>
              {summaryEligible.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}{model.capabilities?.imageInput?.value === true ? '（可识图）'
                    : model.capabilities?.imageInput?.value === false ? '（仅文本）' : '（识图未核验）'}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {fieldErrors.summary ? <div className="hint hint-bad">{fieldErrors.summary}</div> : null}
        {summaryEligible.length === 0 ? (
          <p className="hint hint-bad">已选参与者占满了可用模型；少选一个，才能指定不参与讨论的总结模型。</p>
        ) : null}
        <p className="hint">{summaryNeedsIndependent
          ? '本次会议已有 3 个及以上模型参与讨论，总结由其中一个不参会的独立模型生成，额外调用一次、费用计入本场账本。'
          : '本次会议参与模型少于 3 个，总结可以复用参会模型（重复选择其中一个）；会额外调用一次，费用计入本场账本。'}</p>
      </section>
      ) : null}

      <section className="card">
        <h3>轮次与预算</h3>
        <label className="field">输出要求（可选）
          <input className="input" value={guidance} onChange={(event) => setGuidance(event.target.value)} placeholder="例如：每轮用 3 条要点回答" />
        </label>
        <p className="hint">初始问题、角色和输出要求进入共享讨论提示。服务端暂不提供独立角色或硬性输出上限。</p>
        <div className="row">
          <label className="field">
            <span>总轮数</span>
            <input
              className="input"
              type="number"
              min={1}
              value={maxRounds}
              onChange={(e) => setMaxRounds(Math.max(1, Number(e.target.value) || 1))}
            />
          </label>
          <label className="field">
            <span>金额预算（可空）</span>
            <input className="input" value={amount} placeholder="如 0.5" onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="field">
            <span>币种</span>
            <select className="input" value={currency} onChange={(e) => setCurrency(e.target.value as 'USD' | 'CNY' | '')}>
              <option value="">（不设）</option>
              <option value="USD">USD</option>
              <option value="CNY">CNY</option>
            </select>
          </label>
          <label className="field">
            <span>超支动作</span>
            <select className="input" value={onExceed} onChange={(e) => setOnExceed(e.target.value as OnExceed)}>
              <option value="stop_new_turns">不再启动新发言</option>
              <option value="abort_all">中止全部</option>
            </select>
          </label>
        </div>
        <div className="row">
          <label className="field">
            <span>未知费用约束</span>
            <select className="input" value={unknownMode} onChange={(e) => setUnknownMode(e.target.value as UnknownCapMode)}>
              <option value="call_cap">调用次数上限</option>
              <option value="token_cap">token 上限</option>
              <option value="call_and_token_cap">两者都要</option>
              <option value="none">不设上限</option>
            </select>
          </label>
          {unknownMode === 'call_cap' || unknownMode === 'call_and_token_cap' ? (
            <label className="field">
              <span>每参与者最多调用</span>
              <input className="input" value={maxCalls} onChange={(e) => setMaxCalls(e.target.value)} />
            </label>
          ) : null}
          {unknownMode === 'token_cap' || unknownMode === 'call_and_token_cap' ? (
            <label className="field">
              <span>token 总上限</span>
              <input className="input" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
            </label>
          ) : null}
        </div>
        {fieldErrors.budget ? <div className="hint hint-bad">{fieldErrors.budget}</div> : null}
        <p className="hint">
          预算在启动新发言前检查。当前已在运行的发言可能继续计费，具体取决于所选超支动作。
        </p>
      </section>
      </fieldset>

      {createError ? <div className="banner banner-bad">{createError}</div> : null}

      {!created ? (
        <button type="button" className="btn btn-primary" disabled={creating || !models?.some((model) => model.configured)} onClick={create}>
          {creating ? '创建中…' : '创建会议（不产生费用）'}
        </button>
      ) : (
        <section className="card card-ok">
          <h3>已创建（status = {created.status}，尚未启动、零费用）</h3>
          <p className="mono muted">meetingId={created.meetingId}</p>
          <Warnings warnings={created.warnings} budget={created.budget} />
          {startError ? <div className="banner banner-bad">{startError}</div> : null}
          <button type="button" className="btn btn-primary" disabled={starting} onClick={start}>
            {starting ? '启动中…' : '开始会议（开始计费）'}
          </button>
        </section>
      )}
    </div>
  );
}

function Warnings({ warnings, budget }: { warnings: BudgetWarning[]; budget: BudgetPolicyEcho }) {
  return (
    <>
      {warnings.length ? (
        <ul className="warnings">
          {warnings.map((w) => (
            <li key={w.code}>
              <strong>{w.code}</strong>：{w.message}
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">（无预算告警）</p>
      )}
      <p className="meta-line">
        <span>金额预算：{budget.amount ?? '未设'} {budget.currency ?? ''}</span>
        <span>覆盖：{budget.inScope.join(', ') || '—'}</span>
        <span>币种不匹配：{budget.outOfScope.join(', ') || '—'}</span>
        <span>费用未知：{budget.unknownModels.join(', ') || '—'}</span>
      </p>
    </>
  );
}
