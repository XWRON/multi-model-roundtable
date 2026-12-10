// 冻结守卫：契约文件被改动就必须显式失败。
//
// 为什么需要它：终审决策第 4 条是「前后端必须严格遵守冻结契约，不得私自修改接口」。
// 口头约定无法阻止某次「顺手改一个字段名」，而类型编译只能证明"代码与类型一致"，
// 不能证明"类型与冻结版本一致"——两者一起改就会静默通过。
//
// 覆盖范围：只锁 contract.json 与 roundtable.types.ts。
// 实现与样本不锁：phase05/src 允许改进（只要不偏离契约），fixtures 允许重录（manifest 有 capturedAt）。
//
// 用法：node contract/verify-freeze.mjs（npm run verify:freeze）
// 退出码：0 = 与冻结版本逐字一致；1 = 有漂移

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freeze = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'freeze.json'), 'utf8'));

const sha256 = (abs) => crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');

const drift = [];
const checked = [];
for (const [rel, expected] of Object.entries(freeze.files)) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) { drift.push({ file: rel, problem: '文件不存在' }); continue; }
  const actual = sha256(abs);
  checked.push({ file: rel, ok: actual === expected, expected, actual });
  if (actual !== expected) drift.push({ file: rel, problem: '内容与冻结版本不一致', expected, actual });
}

const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'contract.json'), 'utf8'));

// 测试覆盖登记（contract/test-coverage.json）：冻结后不能改 contract.json 的 status 字段，
// 所以「冻结时标 implemented_untested、现在已经补了专属测试」这件事单独登记。
// 这里只做完整性校验：端点必须存在、登记的状态必须与契约一致、测试文件必须真的存在。
const coverageProblems = [];
let coverage = null;
const covPath = path.join(ROOT, 'contract', 'test-coverage.json');
if (fs.existsSync(covPath)) {
  const cov = JSON.parse(fs.readFileSync(covPath, 'utf8'));
  const byId = new Map(contract.endpoints.map((e) => [e.id, e]));
  for (const e of cov.entries ?? []) {
    const ep = byId.get(e.endpoint);
    if (!ep) { coverageProblems.push({ endpoint: e.endpoint, problem: '契约里没有这个端点 id' }); continue; }
    if (ep.status !== e.contractStatusAtFreeze) {
      coverageProblems.push({
        endpoint: e.endpoint, problem: '登记的 contractStatusAtFreeze 与契约不符',
        expected: ep.status, got: e.contractStatusAtFreeze,
      });
    }
    if (!Array.isArray(e.cases) || e.cases.length === 0) {
      coverageProblems.push({ endpoint: e.endpoint, problem: '没有登记用例编号' });
    }
    if (!e.suite || !fs.existsSync(path.join(ROOT, e.suite))) {
      coverageProblems.push({ endpoint: e.endpoint, problem: '测试源码不存在', suite: e.suite ?? null });
    }
  }
  coverage = { file: 'contract/test-coverage.json', entries: cov.entries?.length ?? 0, problems: coverageProblems };
  if (coverageProblems.length) {
    for (const p of coverageProblems) drift.push({ file: 'contract/test-coverage.json', ...p });
  }
}
const metaOk = contract.version === freeze.contractVersion && contract.revision === freeze.revision;
if (!metaOk) {
  drift.push({ file: 'contract/contract.json', problem: 'version/revision 与冻结记录不符', expected: `${freeze.contractVersion}/${freeze.revision}`, actual: `${contract.version}/${contract.revision}` });
}

const out = {
  ok: drift.length === 0,
  freeze: { contractVersion: freeze.contractVersion, revision: freeze.revision, frozenAt: freeze.frozenAt },
  checked,
  meta: { expected: `${freeze.contractVersion}/${freeze.revision}`, actual: `${contract.version}/${contract.revision}`, ok: metaOk },
  coverage,
  drift,
  checkedAt: new Date().toISOString(),
};
fs.mkdirSync(path.join(ROOT, 'contract', 'out'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'contract', 'out', 'freeze-check.json'), JSON.stringify(out, null, 2));

if (!out.ok) {
  console.error(`FAIL 契约冻结检查：${drift.length} 处漂移`);
  for (const d of drift) console.error(`  - ${d.file}: ${d.problem}`);
  console.error('  冻结后如需变更接口，必须走新的 revision，并在变更清单里写明原因与影响。');
  process.exit(1);
}
console.log(`PASS 契约冻结检查：${freeze.contractVersion} · ${freeze.revision}（${Object.keys(freeze.files).length} 个文件逐字一致）`);
if (coverage) console.log(`     测试覆盖登记：${coverage.entries} 个端点（contract/test-coverage.json）`);
console.log('结果: contract/out/freeze-check.json');
