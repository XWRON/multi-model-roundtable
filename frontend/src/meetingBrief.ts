const heading = '\n\n讨论说明（共享提示）：\n';

export function buildMeetingTopic(
  title: string,
  question: string,
  roles: Array<{ name: string; role: string }>,
  guidance: string,
): string {
  const notes = [
    question.trim() && `初始问题：${question.trim()}`,
    ...roles.flatMap(({ name, role }) => role.trim() ? [`建议角色（${name}）：${role.trim()}`] : []),
    guidance.trim() && `输出要求（建议）：${guidance.trim()}`,
  ].filter(Boolean);
  return notes.length ? `${title.trim()}${heading}${notes.join('\n')}` : title.trim();
}

export function splitMeetingTopic(topic: string) {
  const split = topic.indexOf(heading);
  return split < 0
    ? { title: topic, brief: '' }
    : { title: topic.slice(0, split), brief: topic.slice(split + heading.length) };
}

export function meetingRole(brief: string, name: string): string | undefined {
  const prefix = `建议角色（${name}）：`;
  return brief.split('\n').find((line) => line.startsWith(prefix))?.slice(prefix.length);
}
