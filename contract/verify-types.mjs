// 类型校验：真跑 tsc --noEmit，把结果写成机器可读文件（contract/out/tsc.json）。
//
// 为什么要这一步：v1.0/v1.1 的类型只做了「脚本逐字段对齐」，没有编译器参与，
// 结果是 `MeetingHistory extends MeetingSnapshot` 里同名字段类型冲突这种错一直没被发现。
//
// 用法：node contract/verify-types.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tscBin = ['frontend/node_modules', 'node_modules']
  .map((dir) => path.join(ROOT, dir, 'typescript', 'bin', 'tsc')).find((file) => fs.existsSync(file));
const PROJECT = path.join(ROOT, 'contract', 'tsconfig.json');
const OUT = path.join(ROOT, 'contract', 'out');

if (!tscBin) {
  console.error('未安装 TypeScript：请先执行 npm ci --prefix frontend');
  process.exit(2);
}

const version = spawnSync(process.execPath, [tscBin, '-v'], { encoding: 'utf8' }).stdout.trim();
const started = Date.now();
const r = spawnSync(process.execPath, [tscBin, '-p', PROJECT, '--noEmit', '--pretty', 'false'], {
  encoding: 'utf8',
  cwd: ROOT,
  env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: undefined },
});
const diagnostics = `${r.stdout || ''}${r.stderr || ''}`
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);

const payload = {
  runAt: new Date().toISOString(),
  compiler: version,
  command: 'tsc -p contract/tsconfig.json --noEmit',
  project: path.relative(ROOT, PROJECT).replace(/\\/g, '/'),
  files: ['contract/roundtable.types.ts'],
  exitCode: r.status,
  ok: r.status === 0,
  tookMs: Date.now() - started,
  diagnosticCount: diagnostics.filter((l) => l.includes('error TS')).length,
  diagnostics,
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'tsc.json'), JSON.stringify(payload, null, 2) + '\n');

console.log(`${payload.ok ? 'PASS' : 'FAIL'}  ${payload.compiler}  ${payload.command}`);
if (!payload.ok) console.log(diagnostics.join('\n'));
console.log(`结果: contract/out/tsc.json（${payload.tookMs}ms，诊断 ${payload.diagnosticCount} 条）`);
process.exit(payload.ok ? 0 : 1);
