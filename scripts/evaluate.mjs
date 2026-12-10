import { readFile } from 'node:fs/promises';

const [source, file] = process.argv.slice(2);
const sources = new Set(['human', 'rules', 'mock', 'real']);
if (!sources.has(source) || !file) {
  console.error('使用：node scripts/evaluate.mjs <human|rules|mock|real> <本地评测 JSON 文件>');
  process.exitCode = 2;
} else {
  const report = JSON.parse(await readFile(file, 'utf8'));
  const rows = Array.isArray(report) ? report : report.results ?? (source === 'mock' ? report.mock : undefined);
  if (!Array.isArray(rows) || rows.some((row) => !row || ![true, false, null].includes(row.pass))) {
    throw new Error('评测文件需要 results 数组，每条 pass 须为 true、false 或 null');
  }
  console.log(JSON.stringify({
    source, total: rows.length,
    passed: rows.filter((row) => row.pass === true).length,
    failed: rows.filter((row) => row.pass === false).length,
    skipped: rows.filter((row) => row.pass === null).length,
    note: source === 'mock' ? '模拟结果用于验证工作流，不用于模型能力排名。' : '结果仅描述此评测文件。',
  }, null, 2));
}
