import { useEffect, useState } from 'react';
import type { Participant } from '@contract/roundtable.types';
import { api } from '../services';

/**
 * 无总结时的独立面板。
 *
 * 为什么必须有：旧会议建会时没开总结，快照 summary=null；如果只在有 summary 时才渲染，
 * 结果页就完全没有“会议总结”入口，用户只能去讨论区翻。这里让终态会议始终有独立面板，
 * 并允许会后选择模型补生成。
 */
export function SummaryEmptyPanel(props: {
  participantIds: string[];
  completed: boolean;
  canGenerate: boolean;
  busy: boolean;
  error: string | null;
  onGenerate: (modelId: string) => void;
}) {
  const [selection, setSelection] = useState('');
  const [catalog, setCatalog] = useState<Participant[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!props.canGenerate) return;
    const controller = new AbortController();
    setCatalogError(false);
    setCatalog(null);
    void api.listModels(controller.signal).then(({ models }) => {
      if (!controller.signal.aborted) {
        setCatalog(models.filter((model) => model.configured && ['api', 'mock'].includes(model.providerType)));
      }
    }).catch(() => {
      if (!controller.signal.aborted) setCatalogError(true);
    });
    return () => controller.abort();
  }, [props.canGenerate, attempt]);
  const external = (model: Participant) => !props.participantIds.includes(model.id);
  const options = [...(catalog ?? []).filter(external), ...(catalog ?? []).filter((model) => !external(model))];
  const modelId = options.some(({ id }) => id === selection) ? selection : options[0]?.id ?? '';

  return (
    <section className="summary-panel summary-panel-empty" aria-labelledby="summary-empty-title">
      <header className="summary-panel-head">
        <div>
          <h2 id="summary-empty-title">会议总结</h2>
          <p className="summary-sub">独立于讨论的过程记录，只呈现综合结论与最终建议。</p>
        </div>
        <div className="summary-actions">
          <span className="chip chip-muted" role="status">尚未生成</span>
        </div>
      </header>

      <div className="summary-empty-body">
        <p>本次会议还没有生成总结。</p>
        <p className="hint">
          选择总结模型后，会全盘合并各模型的发言，给出综合结论、采纳与否决的理由、首选方案与备选方案。
        </p>

        {props.canGenerate ? (
          <>
            <label className="field summary-model-field">总结模型
              <select
                className="input"
                value={modelId}
                onChange={(event) => setSelection(event.target.value)}
                disabled={props.busy || !options.length}
              >
                {options.length === 0 ? <option value="">
                  {catalogError ? '读取模型失败' : catalog === null ? '正在读取模型…' : '没有可用模型'}
                </option> : null}
                {options.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name}{props.participantIds.includes(model.id) ? '（参会模型，复用）' : '（未参会）'}
                  </option>
                ))}
              </select>
            </label>
            <p className="hint">生成总结会额外调用一次模型，费用计入本场账本。</p>
            {catalogError ? <button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>重新读取模型</button> : null}
            <button
              type="button"
              className="btn btn-primary"
              disabled={props.busy || !modelId}
              onClick={() => props.onGenerate(modelId)}
            >
              {props.busy ? '正在生成…' : '生成会议总结'}
            </button>
          </>
        ) : (
          <p className="hint">{props.completed ? '当前无法核对这场会议的记录，暂不能生成总结。'
            : '正常完成的会议可在这里生成总结。'}</p>
        )}

        {props.error ? <div role="alert" className="banner banner-warn">{props.error}</div> : null}
      </div>
    </section>
  );
}
