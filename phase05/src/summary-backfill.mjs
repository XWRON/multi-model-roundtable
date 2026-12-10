import { classifyFinishReason } from './adapters.mjs';

/**
 * 从事件表重建总结证据。只收：
 * - 发言正文及失败、截断记录（按 turnId 聚合）；
 * - 用户插话、跳过记录。
 * 总结 Turn 自身（purpose=summary）必须排除，否则会把上一次总结当成讨论内容。
 */
export function rebuildSummaryHistory(events, nameOf, providerTurns) {
  const finishByTurn = new Map(providerTurns.filter((turn) => turn.terminal && Object.hasOwn(turn, 'finishReason'))
    .map((turn) => [turn.turnId, classifyFinishReason(turn.finishReason)]));
  const byTurn = new Map();
  const history = [];
  for (const ev of events) {
    if (ev.type === 'turn_start') {
      if (ev.purpose === 'summary') continue;
      const entry = {
        type: 'turn', agentId: ev.agentId, name: nameOf(ev.agentId),
        turn: {
          turnId: ev.turnId, round: ev.round ?? null, text: '', status: 'running',
          record: { truncated: finishByTurn.has(ev.turnId) ? finishByTurn.get(ev.turnId) === 'truncated' : null },
        },
      };
      byTurn.set(ev.turnId, entry);
      history.push(entry);
    } else if (ev.type === 'agent_delta' && byTurn.has(ev.turnId)) {
      if (typeof ev.text === 'string') byTurn.get(ev.turnId).turn.text += ev.text;
    } else if (['agent_done', 'agent_aborted', 'agent_error'].includes(ev.type) && byTurn.has(ev.turnId)) {
      const turn = byTurn.get(ev.turnId).turn;
      turn.status = ev.type === 'agent_done' ? 'done' : (ev.type === 'agent_aborted' ? 'aborted' : 'error');
      if (ev.type === 'agent_error') turn.error = { code: ev.code, message: ev.message };
    } else if (ev.type === 'user_message') {
      history.push({ type: 'user_message', text: ev.text, target: ev.target });
    } else if (ev.type === 'agent_skipped') {
      history.push({ type: 'agent_skipped', agentId: ev.agentId, round: ev.round, reason: ev.reason });
    }
  }
  return history;
}
