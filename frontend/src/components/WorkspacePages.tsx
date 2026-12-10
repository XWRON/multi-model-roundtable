import { useEffect, useState } from 'react';
import type { Ledger, MeetingListItem, Participant } from '@contract/roundtable.types';
import type { RecentMeeting } from '../App';
import { api } from '../services';
import { describeError } from '../api/errors';
import { ApiError } from '../api/http';
import { formatMoney } from '../state/selectors';
import { VENDOR_PRESETS, presetById } from '../model-presets';
import { Icon } from './Icon';
import { LedgerPanel } from './LedgerPanel';

export function RecentList({ items }: { items: RecentMeeting[] }) {
  if (!items.length) return <div className="list-empty"><span className="mode-icon"><Icon name="history" /></span><div><strong>还没有最近会议</strong><p>启动一场圆桌后，可从这里返回会议室。</p></div><a href="#/new" className="text-link">新建会议 <Icon name="arrow" /></a></div>;
  return (
    <ul className="workspace-list">
      {items.map((item) => (
        <li key={item.id}><a href={`#/m/${encodeURIComponent(item.id)}`}>
          <Icon name="round" /><strong>{item.title}</strong>
          <time dateTime={item.openedAt}>{new Date(item.openedAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })}</time><Icon name="chevron" />
        </a></li>
      ))}
    </ul>
  );
}

const meetingStatusLabels: Record<MeetingListItem['status'], string> = {
  IDLE: '待启动', INITIALIZING: '初始化', DISCUSSING: '讨论中', PAUSED: '已暂停',
  WAITING_USER: '等待用户', SUMMARIZING: '总结中', COMPLETED: '已结束', ERROR: '异常',
};

/** 历史记录以服务端 /api/meetings 为准，不再依赖当前浏览器 localStorage。 */
export function HistoryPage() {
  const [items, setItems] = useState<MeetingListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setItems(null);
    setError(null);
    api.listMeetings({ limit: 200 }, abort.signal).then((result) => {
      if (!abort.signal.aborted) setItems(result.items);
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) setError(err instanceof ApiError
        ? describeError(err.code, err.http).userMessage
        : err instanceof Error ? err.message : '无法读取会议记录');
    });
    return () => abort.abort();
  }, [attempt]);

  const money = (cost: MeetingListItem['cost']) => {
    const parts: string[] = [];
    for (const currency of ['USD', 'CNY'] as const) {
      const value = cost.byCurrency[currency];
      if (typeof value === 'number') parts.push(formatMoney(value, currency) ?? '');
    }
    if (cost.unknownTurns) parts.push(`${cost.unknownTurns} 轮未知费用`);
    return parts.length ? parts.join(' · ') : '费用未知';
  };

  return (
    <div className="page">
      <h1>历史记录</h1>
      <p className="page-description">列出服务端保存的全部会议；点击任意一条重新打开快照与账本。</p>
      {error ? <div role="alert" className="banner banner-warn">{error}<button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>重试</button></div> : null}
      {!items && !error ? <p role="status" className="hint">正在读取会议记录…</p> : null}
      {items?.length === 0 ? <div className="list-empty">服务端还没有会议记录。</div> : null}
      {items?.length ? (
        <ul className="workspace-list history-list">
          {items.map((item) => (
            <li key={item.meetingId}>
              <a href={`#/m/${encodeURIComponent(item.meetingId)}`}>
                <Icon name="round" />
                <span><strong>{item.topic.length > 80 ? `${item.topic.slice(0, 80)}…` : item.topic}</strong>
                  <small>{new Date(item.createdAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })} · {item.participantCount} 个模型 · {item.rounds} 轮 · {money(item.cost)}</small></span>
                <span className={`status ${item.status === 'COMPLETED' ? 'status-ok' : 'status-warn'}`}>{meetingStatusLabels[item.status]}</span>
                <Icon name="chevron" />
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ModelsPage() {
  const [models, setModels] = useState<Participant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const initial = presetById('deepseek');
  const [form, setForm] = useState({
    vendorId: 'deepseek', vendor: initial.vendor, model: initial.models[0] ?? '',
    baseURL: initial.baseURL, apiKeyEnv: initial.apiKeyEnv, apiKey: '',
    name: initial.models[0] ?? '', maxTokens: '', thinking: '',
  });
  const [customModel, setCustomModel] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    setModels(null);
    setError(null);
    api.listModels(abort.signal).then((result) => {
      if (!abort.signal.aborted) setModels(result.models);
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) setError(err instanceof ApiError
        ? describeError(err.code, err.http).userMessage
        : err instanceof Error ? err.message : '无法读取模型列表');
    });
    return () => abort.abort();
  }, [attempt]);

  const preset = presetById(form.vendorId);

  const chooseVendor = (vendorId: string) => {
    const next = presetById(vendorId);
    setForm({
      vendorId, vendor: next.vendor, model: next.models[0] ?? '',
      baseURL: next.baseURL, apiKeyEnv: next.apiKeyEnv, apiKey: '',
      name: next.models[0] ?? '', maxTokens: '', thinking: '',
    });
    setCustomModel(next.models.length === 0);
    setFormError(null);
  };

  const chooseModel = (model: string) => {
    setCustomModel(model === '__custom__');
    setForm({ ...form, model: model === '__custom__' ? '' : model, name: model === '__custom__' ? '' : model });
  };

  const add = async () => {
    if (busy) return;
    const model = form.model.trim();
    const key = form.apiKey.trim();
    if (!model || !form.baseURL.trim()) {
      setFormError('请选择模型版本并确认接口地址');
      return;
    }
    if (!key && !form.apiKeyEnv.trim()) {
      setFormError('请粘贴 API Key，或展开高级设置填写已有的环境变量名');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await api.createParticipant({
        name: (form.name.trim() || model).slice(0, 60),
        vendor: form.vendor.trim() || preset.vendor,
        model,
        providerType: 'api', channel: 'api', baseURL: form.baseURL.trim(),
        ...(key ? { apiKey: key } : { apiKeyEnv: form.apiKeyEnv.trim() }),
        ...(form.maxTokens.trim() ? { maxTokens: Number(form.maxTokens) } : {}),
        ...(form.thinking ? { thinking: form.thinking as 'enabled' | 'disabled' } : {}),
      });
      setForm({ ...form, apiKey: '', name: model, model });
      setAttempt(attempt + 1);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        const details = (err.body as { errors?: string[] } | null)?.errors;
        setFormError(Array.isArray(details) && details.length
          ? details.join('；')
          : describeError(err.code, err.http).userMessage);
      } else {
        setFormError('添加失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async (model: Participant) => {
    if (busy) return;
    if (!window.confirm(`删除「${model.name}」？该操作只影响本机模型列表，历史会议记录不受影响。`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteParticipant(model.id);
      setAttempt(attempt + 1);
    } catch (err: unknown) {
      setError(err instanceof ApiError ? describeError(err.code, err.http).userMessage : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <h1>模型配置</h1>
      <p className="page-description">选厂商、选模型版本、粘贴自己的 API Key 就能接入。Key 只写进服务端 .env，页面和列表都不会显示明文。</p>
      <p className="hint">厂商与模型名单按官方文档核对到 2026-12-09。列表里没有的新模型，选“自定义输入…”直接填模型 ID 即可。</p>

      <section className="card model-add">
        <h2>添加模型</h2>
        <div className="model-add-grid">
          <label className="field">厂商
            <select className="input" value={form.vendorId} onChange={(e) => chooseVendor(e.target.value)}>
              {VENDOR_PRESETS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          <label className="field">模型版本
            {preset.models.length ? (
              <select className="input" value={customModel ? '__custom__' : form.model} onChange={(e) => chooseModel(e.target.value)}>
                {preset.models.map((item) => <option key={item} value={item}>{item}</option>)}
                <option value="__custom__">自定义输入…</option>
              </select>
            ) : (
              <input className="input" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value, name: e.target.value })} placeholder="输入模型名，例如 gpt-6.1-terra" />
            )}
          </label>
          <label className="field">API Key
            <input
              className="input" type="password" autoComplete="off" spellCheck={false}
              value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
              placeholder={preset.keyHint}
            />
          </label>
          <label className="field">显示名（可改）
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如：通义千问-4Max" />
          </label>
        </div>
        {(customModel && preset.models.length > 0) ? (
          <label className="field">自定义模型名
            <input className="input" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value, name: e.target.value })} placeholder="以厂商控制台为准" />
          </label>
        ) : null}
        {preset.note ? <p className="hint">{preset.note}</p> : null}
        <details className="model-advanced">
          <summary>高级设置（一般不用改）</summary>
          <div className="model-add-grid">
            <label className="field">Base URL<input className="input" value={form.baseURL} onChange={(e) => setForm({ ...form, baseURL: e.target.value })} /></label>
            <label className="field">凭据环境变量<input className="input" value={form.apiKeyEnv} onChange={(e) => setForm({ ...form, apiKeyEnv: e.target.value })} placeholder="DEEPSEEK_API_KEY" /></label>
            <label className="field">maxTokens（可选）<input className="input" value={form.maxTokens} onChange={(e) => setForm({ ...form, maxTokens: e.target.value })} placeholder="2048" /></label>
            <label className="field">思考模式
              <select className="input" value={form.thinking} onChange={(e) => setForm({ ...form, thinking: e.target.value })}>
                <option value="">跟随厂商默认</option><option value="enabled">开启</option><option value="disabled">关闭</option>
              </select>
            </label>
          </div>
        </details>
        {formError ? <div className="hint hint-bad">{formError}</div> : null}
        <button type="button" className="btn btn-primary" onClick={() => void add()} disabled={busy || !form.model.trim() || !form.baseURL.trim()}>
          {busy ? '处理中…' : '添加到圆桌'}
        </button>
        <p className="hint">Key 留空时会复用服务端已有环境变量（如 DEEPSEEK_API_KEY / DASHSCOPE_API_KEY）；填了新 Key 会写入本机 phase05/.env，重启不丢失。</p>
      </section>

      {error ? <div role="alert" className="banner banner-warn">{error}<button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>重试</button></div> : null}
      {!models && !error ? <p role="status" className="hint">正在读取模型…</p> : null}
      {models?.length === 0 ? <div className="list-empty">服务端还没有登记模型。</div> : null}
      {models?.length ? (
        <ul className="workspace-list model-directory">{models.map((model) => <li key={model.id}>
          <div><span className="mode-icon"><Icon name="models" /></span><span><strong>{model.name}</strong><small>{model.vendor} · {model.model} · {model.channel} · {model.source === 'config' ? '界面添加' : '环境变量'}</small></span>
          <span className={`status ${model.configured ? 'status-ok' : 'status-warn'}`}>{model.configured ? '已配置' : '未配置'}</span>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void remove(model)}>删除</button></div>
        </li>)}</ul>
      ) : null}
    </div>
  );
}

export function FeesPage() {
  const [meetings, setMeetings] = useState<MeetingListItem[] | null>(null);
  const [selected, setSelected] = useState('');
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');

  useEffect(() => {
    const abort = new AbortController();
    setMeetings(null);
    setError(null);
    api.listMeetings({ limit: 200 }, abort.signal).then((result) => {
      if (!abort.signal.aborted) setMeetings(result.items);
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) setError(err instanceof ApiError ? describeError(err.code, err.http).userMessage : '会议列表读取失败');
    });
    return () => abort.abort();
  }, [attempt]);

  useEffect(() => {
    if (selected === '') return;
    const abort = new AbortController();
    setLedger(null);
    setError(null);
    api.getLedger(selected, abort.signal).then((value) => {
      if (!abort.signal.aborted) setLedger(value);
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) setError(err instanceof ApiError ? describeError(err.code, err.http).userMessage : '账本读取失败');
    });
    return () => abort.abort();
  }, [selected, attempt]);

  const refresh = () => setAttempt(attempt + 1);
  const items = meetings ?? [];

  // 跨会议汇总：只做同币种相加，绝不跨币种折算；未知费用单独计轮次。
  const totals = (['USD', 'CNY'] as const).map((currency) => {
    let knownCost = 0;
    let rounds = 0;
    let count = 0;
    for (const item of items) {
      const value = item.cost.byCurrency?.[currency];
      if (value === undefined) continue;
      knownCost += value;
      rounds += item.rounds;
      count += 1;
    }
    return { currency, knownCost, rounds, meetings: count };
  }).filter((row) => row.meetings > 0);
  const unknownTurns = items.reduce((sum, item) => sum + item.cost.unknownTurns, 0);

  const summaryText = () => {
    const lines = [`全部会议费用汇总（${items.length} 场，来自服务端会议列表）`];
    for (const row of totals) lines.push(`${row.currency}\t${formatMoney(row.knownCost, row.currency)}\t${row.rounds} 轮\t${row.meetings} 场有费用`);
    if (unknownTurns) lines.push(`未知\t${unknownTurns} 轮\t费用未知，不参与金额运算`);
    lines.push('', '金额按币种分列，跨币种不相加；未知费用不当作 0。');
    return lines.join('\n');
  };

  const copySummary = async () => {
    try {
      await navigator.clipboard.writeText(summaryText());
      setCopyState('ok');
    } catch {
      setCopyState('fail');
    }
  };

  const downloadSummary = () => {
    const blob = new Blob([JSON.stringify({
      generatedAt: new Date().toISOString(),
      meetings: items.map((item) => ({ meetingId: item.meetingId, topic: item.topic, status: item.status, createdAt: item.createdAt, rounds: item.rounds, cost: item.cost })),
    }, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `fees-all-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="page">
      <h1>费用统计</h1><p className="page-description">汇总来自服务端会议列表，包含全部已记录会议（跨浏览器、跨设备一致）。金额按币种分列，不折算汇率。</p>
      {items.length ? (
        <label className="field fee-select">会议<select className="input" value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">全部会议（汇总）</option>
          {items.map((item) => <option key={item.meetingId} value={item.meetingId}>{item.topic}</option>)}
        </select></label>
      ) : <RecentList items={[]} />}
      {error ? <div className="banner banner-warn" role="alert">{error}<button className="btn" type="button" onClick={refresh}>重试</button></div> : null}

      {selected === '' && items.length ? (
        <section className="ledger">
          <header className="ledger-head"><h3>全部会议（{items.length} 场）</h3>
            <button type="button" className="btn btn-ghost" onClick={downloadSummary} disabled={!items.length}>导出汇总 JSON</button>
          </header>
          {!meetings ? <p className="empty">（汇总读取中…）</p> : (
            <>
              <div className="ledger-scroll" tabIndex={0} aria-label="跨会议费用汇总"><table className="ledger-table">
                <thead><tr><th>币种</th><th>总费用</th><th>轮数</th><th>有费用的会议</th></tr></thead>
                <tbody>
                  {totals.length ? totals.map((row) => <tr key={row.currency}>
                    <td>{row.currency}</td><td className="mono">{formatMoney(row.knownCost, row.currency)}</td>
                    <td>{row.rounds}</td><td>{row.meetings}</td>
                  </tr>) : <tr><td colSpan={4}>暂无已知费用</td></tr>}
                  {unknownTurns ? <tr className="row-unknown"><td>未知</td><td>未知（{unknownTurns} 轮）</td><td>{unknownTurns}</td><td>—</td></tr> : null}
                </tbody>
              </table></div>
              <p className="hint">数据源是服务端 GET /api/meetings（最多 200 场）；同一币种相加，未知费用不计入金额。</p>
              <div className="ledger-actions">
                <button type="button" className="btn btn-ghost" onClick={() => void copySummary()} disabled={!items.length}>
                  {copyState === 'ok' ? '已复制汇总' : copyState === 'fail' ? '复制失败，请重试' : '复制汇总全文'}
                </button>
              </div>
            </>
          )}
        </section>
      ) : null}

      {selected !== '' && !error ? <LedgerPanel ledger={ledger} readonly={false} onRefresh={refresh} /> : null}
    </div>
  );
}
