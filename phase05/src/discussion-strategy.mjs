// The view contains only round metadata, participant IDs and completed evidence references.
export function nextDiscussion({ round, maxRounds, participantIds, interjection, synthesisParticipantId, evidence }) {
  if (interjection?.target && !participantIds.includes(interjection.target)) return { action: 'wait' };
  if (interjection) {
    return {
      action: 'propose',
      participantIds: interjection.target ? [interjection.target] : participantIds,
      contextMode: 'discussion',
      evidence,
    };
  }
  if (round === 1) return { action: 'propose', participantIds, contextMode: 'independent', evidence: [] };
  if (round === maxRounds && evidence.length > 0 && participantIds.includes(synthesisParticipantId)) {
    return { action: 'propose', participantIds: [synthesisParticipantId], contextMode: 'synthesis', evidence };
  }
  return { action: 'propose', participantIds, contextMode: 'discussion', evidence };
}
