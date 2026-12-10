import type { ReactNode } from 'react';

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/)
  .map((cell) => cell.trim().replace(/\\\|/g, '|'));

/** Render common block structures as React text, including incomplete streamed code fences. */
export function DiscussionText({ text, headings = false }: { text: string; headings?: boolean }) {
  const lines = text.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let plain: string[] = [];
  const flush = () => {
    const content = plain.join('\n');
    if (plain.length && (!headings || content.trim())) {
      blocks.push(<div key={blocks.length} className="stream">{headings ? content.trim() : content}</div>);
    }
    plain = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+.-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      const closing = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (++index < lines.length && !closing.test(lines[index])) code.push(lines[index]);
      blocks.push(<div key={blocks.length} className="code-block">{fence[2] ? <span>{fence[2]}</span> : null}<pre tabIndex={0}><code>{code.join('\n')}</code></pre></div>);
      continue;
    }
    const heading = headings ? /^#{1,6}\s+(.+)$/.exec(line) : null;
    if (heading) {
      flush();
      blocks.push(<h3 key={blocks.length}>{heading[1]}</h3>);
      continue;
    }
    const next = lines[index + 1];
    if (line.includes('|') && next?.includes('|') && cells(next).every((cell) => /^:?-{3,}:?$/.test(cell))) {
      flush();
      const header = cells(line);
      const rows: string[][] = [];
      index++;
      while (lines[index + 1]?.includes('|') && lines[index + 1].trim()) rows.push(cells(lines[++index]));
      blocks.push(<div key={blocks.length} className="table-scroll" tabIndex={0} aria-label="讨论表格"><table><thead><tr>{header.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead><tbody>
        {rows.map((row, i) => <tr key={i}>{header.map((_, j) => <td key={j}>{row[j] ?? ''}</td>)}</tr>)}
      </tbody></table></div>);
      continue;
    }
    plain.push(line);
  }
  flush();
  return <div className="discussion-text">{blocks}</div>;
}
