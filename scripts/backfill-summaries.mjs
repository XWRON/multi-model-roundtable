// 历史会议补总结（v1.1.4）。
//
// 通过服务端 HTTP 调用 POST /api/meetings/{id}/summary，逐场补齐缺失的会议总结。
// 前提：服务端已用最新代码启动，且 .env 里的模型凭据可用。
//
// 用法：
//   node scripts/backfill-summaries.mjs --base http://127.0.0.1:5173 --model qwen
//   node scripts/backfill-summaries.mjs --dry-run
const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = readArg('--base', 'http://127.0.0.1:5173').replace(/\/$/, '');
const modelId = readArg('--model', '');
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');

async function getJson(path) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);
  return response.json();
}

const list = await getJson('/api/meetings?limit=200');
const candidates = [];
for (const item of list.items) {
  if (item.status !== 'COMPLETED') continue;
  try {
    const snapshot = await getJson(`/api/meetings/${item.meetingId}/snapshot`);
    const summary = snapshot.summary;
    if (!force && summary?.status === 'completed' && String(summary.text ?? '').trim()) continue;
    candidates.push(item);
  } catch (error) {
    console.error(`读取快照失败 ${item.meetingId}: ${error.message}`);
  }
}

console.log(`已完成会议 ${list.items.filter((x) => x.status === 'COMPLETED').length} 场，缺总结 ${candidates.length} 场。`);
if (dryRun) {
  for (const item of candidates) console.log(`- ${item.meetingId} ${String(item.topic).slice(0, 40)}`);
  process.exit(0);
}

let ok = 0;
let failed = 0;
for (const [index, item] of candidates.entries()) {
  const label = `[${index + 1}/${candidates.length}] ${String(item.topic).slice(0, 36)}`;
  process.stdout.write(`${label} … `);
  try {
    const response = await fetch(`${base}/api/meetings/${item.meetingId}/summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(modelId ? { modelId } : {}),
      signal: AbortSignal.timeout(180_000),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) {
      failed += 1;
      console.log(`失败 HTTP ${response.status} ${body.code ?? ''} ${body.message ?? ''}`);
      continue;
    }
    ok += 1;
    console.log(`完成 ${body.summary.text.length} 字符 · ${body.summary.modelName || body.summary.modelId}${body.reusedParticipant ? '（复用参会模型）' : ''}`);
  } catch (error) {
    failed += 1;
    console.log(`失败 ${error.message}`);
  }
}
console.log(`\n补总结完成：成功 ${ok} 场，失败 ${failed} 场。`);
process.exitCode = failed ? 1 : 0;
