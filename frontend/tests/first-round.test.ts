import { expect, it } from 'vitest';
import { meetingReducer } from '../src/state/reducer';
import { firstRoundTurn } from '../src/state/selectors';
import { initialMeetingState } from '../src/state/types';
import { fixtureSnapshot } from '../src/services/mock/fixtures';

it('separates proven first-turn output by participant and drops the claim on a merged snapshot', () => {
  const snapshot = { ...fixtureSnapshot, status: 'DISCUSSING' as const };
  const [a, b] = snapshot.agents;
  let state = meetingReducer(initialMeetingState, { type: 'snapshot', snapshot });
  const envelope = { meetingId: snapshot.meetingId, seq: snapshot.seq + 1, eventId: 'first', at: 10 };
  state = meetingReducer(state, { type: 'event', event: { ...envelope, type: 'turn_start',
    round: 1, agentId: a.id, turnId: 'first-A', turnCount: 1 } });
  state = meetingReducer(state, { type: 'event', event: { ...envelope, seq: envelope.seq + 1,
    eventId: 'delta-A', type: 'agent_delta', agentId: a.id, turnId: 'first-A', round: 1, text: '观点甲' } });
  state = meetingReducer(state, { type: 'event', event: { ...envelope, seq: envelope.seq + 2,
    eventId: 'delta-B', type: 'agent_delta', agentId: b.id, turnId: 'partial-B', round: 1, text: '缺开头的乙' } });
  expect(firstRoundTurn(state.agents[0])?.text).toBe('观点甲');
  expect(firstRoundTurn(state.agents[1])).toBeUndefined();
  expect(state.agents[1].text).toContain('缺开头的乙');
  state = meetingReducer(state, { type: 'snapshot', snapshot });
  expect(state.agents.every(agent => firstRoundTurn(agent) === undefined)).toBe(true);
});
