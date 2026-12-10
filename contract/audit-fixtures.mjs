// fixtures 安全审计：把「样本可信」这件事变成可复现的断言，而不是一句承诺。
//
// 审计四件事（对应 v1.1.1 终审 P4 的四条硬要求）：
//   1. 每个 fixture 都标明来源、录制时间、用途、对应端点、是否已实现；
//      且来源必须写明「上游是本地 mock 桩」——不得让 mock 结果看起来像厂商 API 验证。
//   2. 不含真实 API Key / Bearer / 账号口令 / JWT / 环境变量赋值。
//   3. 不含服务器内部敏感信息（绝对路径、内网地址、回路地址、node_modules、.env）。
//   4. 不含隐私（邮箱、手机号、身份证号）；config_only 端点不得被伪装成已实现。
//
// 用法：node -e "import('./contract/audit-fixtures.mjs').then(m=>m.printAudit())"
// 或由 verify-contract.mjs 直接调用 auditFixtures()。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIR = path.join(ROOT, 'contract', 'fixtures');

/** 必须出现在每个 fixture 元数据里的字段 */
export const REQUIRED_META_FIELDS = ['source', 'capturedAt', 'purpose', 'endpoint', 'implemented'];

/** 来源声明里必须出现的关键词：明示上游是桩，避免「mock 被说成真实厂商验证」 */
export const SOURCE_MUST_MENTION = ['mock'];

export const SECRET_PATTERNS = [
  { id: 'openai_style_key', re: /\bsk-[A-Za-z0-9_-]{8,}/g, what: 'API Key（sk- 前缀）' },
  { id: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, what: 'Bearer 令牌' },
  { id: 'key_assignment', re: /["']?(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|password)["']?\s*[:=]\s*["'][^"']{4,}["']/gi, what: '账号/密钥赋值' },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./g, what: 'JWT' },
  { id: 'env_assignment', re: /\b[A-Z][A-Z0-9_]{2,}_(?:API_KEY|SECRET|TOKEN)\s*=\s*\S+/g, what: '密钥环境变量' },
];

export const PATH_PATTERNS = [
  { id: 'win_abs_path', re: /[A-Za-z]:(?:\\{1,2})[A-Za-z][^\s"',]*/g, what: 'Windows 绝对路径' },
  { id: 'posix_home_path', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g, what: '用户主目录绝对路径' },
  { id: 'loopback', re: /\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0)\b/gi, what: '回路地址/本机名' },
  { id: 'private_ip', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, what: '内网地址' },
  { id: 'env_file', re: /(?:^|[^A-Za-z0-9._-])\.env\b/gm, what: '.env 文件名' },
  { id: 'userland_dir', re: /node_modules|\.workbuddy|\.git\//g, what: '开发机目录' },
];

export const PII_PATTERNS = [
  { id: 'email', re: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, what: '邮箱' },
  { id: 'cn_mobile', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, what: '手机号' },
  { id: 'cn_id_card', re: /(?<!\d)\d{17}[\dXx](?!\d)/g, what: '身份证号' },
];

function scanText(file, text) {
  const secretHits = [];
  const pathHits = [];
  const piiHits = [];
  for (const p of SECRET_PATTERNS) {
    for (const m of text.matchAll(p.re)) secretHits.push({ file, pattern: p.id, what: p.what, offset: m.index });
  }
  for (const p of PATH_PATTERNS) {
    for (const m of text.matchAll(p.re)) pathHits.push({ file, pattern: p.id, what: p.what, offset: m.index });
  }
  for (const p of PII_PATTERNS) {
    for (const m of text.matchAll(p.re)) piiHits.push({ file, pattern: p.id, what: p.what, offset: m.index });
  }
  return { secretHits, pathHits, piiHits };
}

/**
 * @param {object} opts
 * @param {object} opts.contract   契约对象（用于核对端点是否真的存在/是否 contract_only）
 * @param {string} [opts.dir]      fixtures 目录
 */
export async function auditFixtures({ contract, dir = DEFAULT_DIR } = {}) {
  if (!contract) throw new Error('auditFixtures 需要契约对象以核对端点状态');
  const endpointById = new Map((contract.endpoints ?? []).map((e) => [e.id, e]));
  // contract_only 的路径不得出现在样本里。但像 /api/meetings 这种既是「列表端点」的
  // 路径又是所有子路由的前缀，无法与已实现端点区分，所以只保留「没有任何已实现端点
  // 以它为前缀」的路径，避免误报。
  const allEps = contract.endpoints ?? [];
  const contractOnlyPaths = allEps
    .filter((e) => e.status === 'contract_only')
    .map((e) => e.path.replace(/\{[^}]+\}/g, '').replace(/\/+$/, ''))
    .filter((p) => !allEps.some((o) => o.status !== 'contract_only' && (o.path === p || o.path.startsWith(`${p}/`))));

  if (!fs.existsSync(dir)) {
    return { ok: false, error: `fixtures 目录不存在：${dir}`, files: [] };
  }

  const dataFiles = fs.readdirSync(dir)
    .filter((f) => (f.endsWith('.json') || f.endsWith('.jsonl')) && f !== 'manifest.json')
    .sort();

  if (dataFiles.length === 0) {
    return { ok: false, error: 'fixtures 目录里没有任何 json/jsonl 样本', files: [] };
  }

  // ---- 清单 ----
  const manifestPath = path.join(dir, 'manifest.json');
  let manifest = null;
  const manifestProblems = [];
  if (!fs.existsSync(manifestPath)) {
    manifestProblems.push({ problem: '缺少 manifest.json：无法集中声明来源/录制时间/用途' });
  } else {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      manifestProblems.push({ problem: 'manifest.json 无法解析' });
    }
  }
  if (manifest) {
    if (!manifest.source) manifestProblems.push({ problem: 'manifest 缺少顶层 source' });
    if (!manifest.generatedAt) manifestProblems.push({ problem: 'manifest 缺少 generatedAt' });
    if (!Array.isArray(manifest.files)) manifestProblems.push({ problem: 'manifest.files 不是数组' });
    // 样本数量必须与磁盘一致：文档里写的「N 个样本」要能被机器核对，
    // 且 manifest.json / README.md 这类说明文件不得计入样本数。
    if (manifest.sampleCount !== dataFiles.length) {
      manifestProblems.push({ problem: `manifest.sampleCount=${manifest.sampleCount} 与磁盘样本数 ${dataFiles.length} 不一致` });
    }
    if (manifest.contractVersion !== contract.version) {
      manifestProblems.push({ problem: `manifest.contractVersion=${manifest.contractVersion} 与契约版本 ${contract.version} 不一致` });
    }
  }
  const manifestByFile = new Map((manifest?.files ?? []).map((f) => [f.file, f]));

  const missingMetadata = [];
  const unlistedFiles = [];
  const ghostEntries = [];

  // 清单里登记了、磁盘上却没有 → 说明文档比现实乐观
  for (const f of manifestByFile.keys()) {
    if (!dataFiles.includes(f)) ghostEntries.push({ file: f, problem: 'manifest 登记但磁盘缺失' });
  }
  for (const f of dataFiles) {
    const entry = manifestByFile.get(f);
    if (!entry) { unlistedFiles.push({ file: f, problem: '磁盘存在但 manifest 未登记' }); continue; }
    const miss = REQUIRED_META_FIELDS.filter((k) => entry[k] === undefined || entry[k] === null || entry[k] === '');
    if (miss.length) missingMetadata.push({ file: f, missing: miss });

    if (entry.capturedAt && Number.isNaN(Date.parse(entry.capturedAt))) {
      missingMetadata.push({ file: f, missing: ['capturedAt(不是合法时间)'], got: entry.capturedAt });
    }
    if (entry.source && !SOURCE_MUST_MENTION.every((k) => String(entry.source).toLowerCase().includes(k))) {
      missingMetadata.push({ file: f, missing: ['source(未声明上游为 mock)'] });
    }
    // 端点必须真实存在；contract_only 的必须标 implemented:false
    const ep = entry.endpoint ? endpointById.get(entry.endpoint) : undefined;
    if (entry.endpoint && !ep) {
      missingMetadata.push({ file: f, missing: ['endpoint(契约里没有这个端点)'], got: entry.endpoint });
    }
    if (ep?.status === 'contract_only' && entry.implemented !== false) {
      missingMetadata.push({ file: f, missing: ['implemented(contract_only 却标已实现)'], got: entry.implemented });
    }
    // alsoCovers：一个样本里顺带录到的别的端点，同样必须真实存在且不是 contract_only
    for (const cid of entry.alsoCovers ?? []) {
      const ce = endpointById.get(cid);
      if (!ce) missingMetadata.push({ file: f, missing: [`alsoCovers(${cid} 契约里没有)`] });
      else if (ce.status === 'contract_only' && entry.implemented !== false) {
        missingMetadata.push({ file: f, missing: [`alsoCovers(${cid} 是 contract_only 却随样本一起呈现)`] });
      }
    }
  }

  // ---- 逐文件内容扫描 ----
  const secretHits = [];
  const pathHits = [];
  const piiHits = [];
  const unimplementedClaims = [];
  const staleFixtures = [];
  const inlineMetaMissing = [];
  const ageMsLimit = 30 * 24 * 3600 * 1000;

  for (const f of dataFiles) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const s = scanText(f, text);
    secretHits.push(...s.secretHits);
    pathHits.push(...s.pathHits);
    piiHits.push(...s.piiHits);

    // JSON 样本要求**正文里**也带 _meta（jsonl 逐行是事件，只能靠 manifest 标注）
    if (f.endsWith('.json')) {
      try {
        const j = JSON.parse(text);
        const m = j._meta ?? null;
        const miss = m ? REQUIRED_META_FIELDS.filter((k) => m[k] === undefined || m[k] === null || m[k] === '') : REQUIRED_META_FIELDS;
        if (miss.length) inlineMetaMissing.push({ file: f, missing: miss, hasAnyMeta: Boolean(m) });
        if (m?.implemented === false) unimplementedClaims.push({ file: f, problem: '样本标 implemented:false 却仍被当作可用响应' });
        // 正文 _meta 与 manifest 必须说同一件事，否则「标注齐全」只是形式
        const entryEndpoint = manifestByFile.get(f)?.endpoint;
        if (m?.endpoint && entryEndpoint && m.endpoint !== entryEndpoint) {
          missingMetadata.push({ file: f, missing: ['endpoint(正文与 manifest 不一致)'], got: { inline: m.endpoint, manifest: entryEndpoint } });
        }
      } catch {
        inlineMetaMissing.push({ file: f, missing: ['JSON 无法解析'] });
      }
    }

    // contract_only 的端点路径不得出现在样本里（出现即意味着假装调通了）
    for (const p of contractOnlyPaths) {
      if (p && text.includes(p)) unimplementedClaims.push({ file: f, problem: `出现 contract_only 端点路径 ${p}` });
    }

    const entry = manifestByFile.get(f);
    const capturedAt = entry?.capturedAt ? Date.parse(entry.capturedAt) : NaN;
    if (!Number.isNaN(capturedAt) && Date.now() - capturedAt > ageMsLimit) {
      staleFixtures.push({ file: f, capturedAt: entry.capturedAt, ageDays: Math.round((Date.now() - capturedAt) / 86400000) });
    }
    if (!Number.isNaN(capturedAt) && capturedAt - Date.now() > 6 * 3600 * 1000) {
      staleFixtures.push({ file: f, capturedAt: entry.capturedAt, problem: '录制时间在未来' });
    }
  }

  const ok = manifestProblems.length === 0
    && unlistedFiles.length === 0
    && ghostEntries.length === 0
    && missingMetadata.length === 0
    && inlineMetaMissing.length === 0
    && secretHits.length === 0
    && pathHits.length === 0
    && piiHits.length === 0
    && unimplementedClaims.length === 0
    && staleFixtures.length === 0;

  return {
    ok,
    dir,
    files: dataFiles,
    fileCount: dataFiles.length,
    manifest: manifest
      ? {
        generatedAt: manifest.generatedAt,
        source: manifest.source,
        entries: manifest.files?.length ?? 0,
        endpoints: [...new Set((manifest.files ?? []).map((f) => f.endpoint))].sort(),
      }
      : null,
    manifestProblems,
    unlistedFiles,
    ghostEntries,
    missingMetadata,
    inlineMetaMissing,
    secretHits,
    pathHits,
    piiHits,
    unimplementedClaims,
    staleFixtures,
  };
}

/** 直接跑一遍并打印，用于人工复核 */
export async function printAudit() {
  const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'contract.json'), 'utf8'));
  const r = await auditFixtures({ contract });
  console.log(JSON.stringify({ ok: r.ok, files: r.files, manifest: r.manifest, problems: {
    manifestProblems: r.manifestProblems, unlistedFiles: r.unlistedFiles, ghostEntries: r.ghostEntries,
    missingMetadata: r.missingMetadata, inlineMetaMissing: r.inlineMetaMissing,
    secretHits: r.secretHits, pathHits: r.pathHits, piiHits: r.piiHits,
    unimplementedClaims: r.unimplementedClaims, staleFixtures: r.staleFixtures,
  } }, null, 2));
  return r;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await printAudit();
  process.exit(r.ok ? 0 : 1);
}
