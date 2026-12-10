// fixtures 审计的反向测试：证明「审计通过」不是因为审计什么都没查。
//
// 做法：把真实 fixtures 复制到临时目录，逐个植入违规（假 Key、绝对路径、隐私、
// 虚构端点、缺元数据、清单与磁盘不一致），断言审计**必须**报错且报对类别；
// 最后回到真实目录断言仍然通过（正向对照）。
//
// 用法：node contract/tests/audit-negative.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditFixtures } from '../audit-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = path.join(ROOT, 'contract', 'fixtures');
const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'contract.json'), 'utf8'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fixtures-audit-'));

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${JSON.stringify(detail).slice(0, 260)}` : ''}`);
};

async function stage(name) {
  const dir = path.join(TMP, name);
  await fs.promises.cp(SRC, dir, { recursive: true });
  return dir;
}
const readJson = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const writeJson = (dir, f, j) => fs.writeFileSync(path.join(dir, f), JSON.stringify(j, null, 2) + '\n');
const readText = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const writeText = (dir, f, t) => fs.writeFileSync(path.join(dir, f), t);

const nonEmpty = (v) => Array.isArray(v) && v.length > 0;

/* ---- N0. 正向对照：未改动的副本必须通过 ---- */
{
  const dir = await stage('n0-clean');
  const r = await auditFixtures({ contract, dir });
  record('N0 未改动的副本：审计通过（作为反向用例的基线）', r.ok === true, {
    files: r.fileCount, manifest: r.manifest?.entries,
  });
}

/* ---- N1. 植入假 API Key ---- */
{
  const dir = await stage('n1-key');
  const j = readJson(dir, 'create-meeting.response.json');
  // 故意写成一个**明显合成**的假凭据：既能命中审计的 sk- / Bearer 规则，又不可能被误认成真实 Key
  j.response.note = 'debug key=sk-proj-FAKE0000-NOT-A-REAL-KEY and Authorization: Bearer FAKE0000-NOT-A-REAL-TOKEN';
  writeJson(dir, 'create-meeting.response.json', j);
  const r = await auditFixtures({ contract, dir });
  const detected = ['openai_style_key', 'bearer_token'].every((pattern) =>
    r.secretHits.some((hit) => hit.pattern === pattern && Number.isInteger(hit.offset)));
  const redacted = !JSON.stringify(r).includes('FAKE0000');
  record('N1 拒绝 API Key 和 Bearer 令牌并隐藏原始值', r.ok === false && detected && redacted, {
    secretHits: r.secretHits.map((h) => h.pattern),
    redacted,
  });
}

/* ---- N2. 植入服务器绝对路径与 .env ---- */
{
  const dir = await stage('n2-path');
  writeText(dir, 'errors.json', `${readText(dir, 'errors.json')}\n`);
  const j = readJson(dir, 'errors.json');
  j._meta.note = 'recorded from D:\\Work Buddy\\project\\.env with HOME=/Users/alice/';
  writeJson(dir, 'errors.json', j);
  const r = await auditFixtures({ contract, dir });
  record('N2 植入 Windows 绝对路径与 /Users/ 主目录 → 审计必须拒绝', r.ok === false && nonEmpty(r.pathHits), {
    pathHits: r.pathHits.map((h) => h.pattern),
  });
}

/* ---- N3. 植入隐私（邮箱 / 手机号 / 身份证） ---- */
{
  const dir = await stage('n3-pii');
  const j = readJson(dir, 'snapshot.response.json');
  j.response.topic = '联系 zhang.san@corp-mail.cn 13800138000 110101199003071234';
  writeJson(dir, 'snapshot.response.json', j);
  const r = await auditFixtures({ contract, dir });
  record('N3 植入邮箱/手机号/身份证 → 审计必须拒绝', r.ok === false && nonEmpty(r.piiHits), {
    piiHits: r.piiHits.map((h) => h.pattern),
  });
}

/* ---- N4. 清单缺一条登记 ---- */
{
  const dir = await stage('n4-unlisted');
  const m = readJson(dir, 'manifest.json');
  m.files = m.files.filter((f) => f.file !== 'ledger.response.json');
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N4 清单漏登一个文件 → 审计必须拒绝（来源/用途无法追溯）',
    r.ok === false && nonEmpty(r.unlistedFiles), { unlistedFiles: r.unlistedFiles.map((x) => x.file) });
}

/* ---- N5. 清单登记了磁盘上不存在的文件 ---- */
{
  const dir = await stage('n5-ghost');
  const m = readJson(dir, 'manifest.json');
  m.files.push({ file: 'history.response.json', endpoint: 'meetings.history', purpose: '伪造', implemented: true, capturedAt: new Date().toISOString(), source: m.source });
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N5 清单登记了不存在的样本 → 审计必须拒绝（文档比现实乐观）',
    r.ok === false && nonEmpty(r.ghostEntries), { ghostEntries: r.ghostEntries.map((x) => x.file) });
}

/* ---- N6. 抹掉用途字段 ---- */
{
  const dir = await stage('n6-nopurpose');
  const m = readJson(dir, 'manifest.json');
  delete m.files.find((f) => f.file === 'event-types.json').purpose;
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N6 少一个 purpose → 审计必须拒绝（每个 fixture 都要说明用途）',
    r.ok === false && nonEmpty(r.missingMetadata), { missingMetadata: r.missingMetadata.map((x) => x.missing) });
}

/* ---- N7. 把 contract_only 端点说成已实现 ---- */
{
  const dir = await stage('n7-fake-impl');
  const m = readJson(dir, 'manifest.json');
  const e = m.files.find((f) => f.file === 'ledger.response.json');
  e.endpoint = 'meetings.history';           // contract_only
  e.implemented = true;                       // 谎称已实现
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N7 把 contract_only 端点标成 implemented:true → 审计必须拒绝',
    r.ok === false && nonEmpty(r.missingMetadata), { missingMetadata: r.missingMetadata.map((x) => x.missing) });
}

/* ---- N8. 样本里出现未实现端点的路径 ---- */
{
  const dir = await stage('n8-path-leak');
  const j = readJson(dir, 'start-meeting.response.json');
  j.response.participantsHint = 'see GET /api/web-tasks for the task';
  writeJson(dir, 'start-meeting.response.json', j);
  const r = await auditFixtures({ contract, dir });
  record('N8 样本正文出现 contract_only 路径 → 审计必须拒绝',
    r.ok === false && nonEmpty(r.unimplementedClaims), { unimplementedClaims: r.unimplementedClaims.map((x) => x.problem) });
}

/* ---- N9. 来源声明里不提 mock（把桩说成厂商验证） ---- */
{
  const dir = await stage('n9-source-claims-vendor');
  const m = readJson(dir, 'manifest.json');
  m.source = 'OpenAI / DeepSeek / Anthropic 真实厂商 API 录制';
  for (const f of m.files) f.source = m.source;
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N9 来源声明不写「mock 桩」→ 审计必须拒绝（不得把桩结果说成厂商验证）',
    r.ok === false && nonEmpty(r.missingMetadata), { missingMetadata: r.missingMetadata.map((x) => x.missing) });
}

/* ---- N10. 录制时间造假（未来时间） ---- */
{
  const dir = await stage('n10-future');
  const m = readJson(dir, 'manifest.json');
  const e = m.files.find((f) => f.file === 'snapshot.response.json');
  e.capturedAt = '2099-01-01T00:00:00.000Z';
  writeJson(dir, 'manifest.json', m);
  const r = await auditFixtures({ contract, dir });
  record('N10 录制时间在未来 → 审计必须拒绝（时间戳要能用于判断鲜度）',
    r.ok === false && nonEmpty(r.staleFixtures), { staleFixtures: r.staleFixtures.map((x) => x.problem ?? x.capturedAt) });
}

/* ---- 收尾：真实目录仍是干净的正向对照 ---- */
{
  const r = await auditFixtures({ contract, dir: SRC });
  record('N11 真实 contract/fixtures 审计通过（正向对照，证明反向用例没有污染真实目录）',
    r.ok === true, { files: r.fileCount });
}

fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((x) => !x.pass).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
fs.mkdirSync(path.join(ROOT, 'contract', 'out'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'contract', 'out', 'fixtures-audit.json'), JSON.stringify({
  runAt: new Date().toISOString(),
  summary: { total: results.length, passed: results.length - failed, failed },
  results,
}, null, 2));
process.exit(failed === 0 ? 0 : 1);

