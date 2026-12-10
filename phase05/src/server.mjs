// 会议服务：一条 SSE 复用所有模型；REST 只负责控制指令。
// 密钥只在这个进程里，任何响应都不含密钥。
//
// 契约 v1.1 的路由要点：
//   POST /api/meetings                     —— 只创建（IDLE），零上游调用、零费用
//   POST /api/meetings/{id}/start          —— 才真正启动；重复调用 409（防重复扣费）
//   GET  /api/meetings/{id}/events         —— 过旧 lastEventId → 409 replay_unavailable
//   POST /display/hold · /display/release  —— 只停推流，不动调度
//   POST /meeting/pause · /meeting/resume  —— 只停新 turn，不动在飞 turn
//   POST /agent/{id}/stop                  —— 真断 socket
//   POST /agent/{id}/skip                  —— 只跳过尚未启动的 turn，不碰在飞
//   POST /pause · /resume                  —— 已废弃，返回 409 并指向新路由

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { loadEnv, buildRegistry, applyModelConfig } from './registry.mjs';
import { loadModelConfig, saveModelConfig, modelConfigPath, validateModelConfig, envFilePath, writeEnvSecret } from './model-config.mjs';
import { Meeting } from './meeting.mjs';
import { resolveBudget } from './budget.mjs';
import { createStore } from './store.mjs';
import { acquireLocalLock } from './local-lock.mjs';
import { installShutdown, shutdownDeadline, withinShutdownDeadline } from './shutdown.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const FORMAL_DB = path.join(ROOT, 'data', 'roundtable.db');
const localServerPermit = Symbol('local runtime');
const sharedMockPermit = Symbol('shared mock runtime');
const occupiedRuntimes = new Set();
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const MAX_BODY_BYTES = 64 * 1024;
// v1.1.2：只有建会端点放宽（附件 base64 会让 JSON 比原始文件大）；其余控制端点维持 64KB。
const MAX_MEETING_BODY_BYTES = 8 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;

class InvalidRequest extends Error {}
class ServiceClosing extends Error {}

async function readBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new InvalidRequest(`请求正文不能超过 ${Math.round(limit / 1024)} KiB`);
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new InvalidRequest('请求正文须使用 application/json');
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InvalidRequest('请求正文须为有效 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidRequest('请求正文须为 JSON 对象');
  }
  return body;
}

// v1.1.2 会议附件：只做加法。文本进入上下文，图片只登记。
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT_CHARS = 40_000;
const MAX_ATTACHMENT_TEXT_TOTAL = 120_000;
const TEXT_MIME = /^text\//i;
const OTHER_TEXT_MIME = new Set(['application/json', 'application/xml', 'application/yaml', 'application/x-yaml', 'application/csv']);
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

function parseAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  const errors = [];
  if (!Array.isArray(raw)) {
    return { ok: false, errors: [{ path: 'attachments', code: 'not_array', message: 'attachments 须为数组' }] };
  }
  if (raw.length > MAX_ATTACHMENTS) {
    errors.push({ path: 'attachments', code: 'too_many', message: `最多 ${MAX_ATTACHMENTS} 个附件` });
  }
  const attachments = [];
  let totalBytes = 0;
  let totalText = 0;
  raw.slice(0, MAX_ATTACHMENTS).forEach((item, index) => {
    const at = `attachments[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ path: at, code: 'invalid_item', message: '附件须为对象' });
      return;
    }
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : '';
    if (!name) {
      errors.push({ path: at, code: 'missing_name', message: '附件缺少文件名' });
      return;
    }
    const mime = typeof item.mime === 'string' ? item.mime.trim().toLowerCase() : '';
    const kind = item.kind;
    if (kind !== 'text' && kind !== 'image') {
      errors.push({ path: at, code: 'invalid_kind', message: 'kind 须为 text 或 image' });
      return;
    }
    const textMime = TEXT_MIME.test(mime) || OTHER_TEXT_MIME.has(mime);
    if (kind === 'text' ? !textMime : !IMAGE_MIME.has(mime)) {
      errors.push({ path: at, code: 'unsupported_mime', message: `不支持的类型：${mime || '空'}` });
      return;
    }
    const size = Number(item.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_FILE_BYTES) {
      errors.push({ path: at, code: 'invalid_size', message: '单个附件不能超过 2MB' });
      return;
    }
    totalBytes += size;
    if (kind === 'image') {
      const data = item.dataBase64;
      if (data !== undefined && (typeof data !== 'string' || data.length > Math.ceil(MAX_ATTACHMENT_FILE_BYTES * 4 / 3) + 4)) {
        errors.push({ path: at, code: 'invalid_image', message: '图片数据缺失或超过 2MB' });
        return;
      }
      attachments.push({ id: `att_${attachments.length + 1}`, name, mime, size, kind, textChars: 0, truncated: false, ...(data ? { dataBase64: data } : {}) });
      return;
    }
    if (typeof item.text !== 'string') {
      errors.push({ path: at, code: 'missing_text', message: '文本附件缺少 text' });
      return;
    }
    const truncated = item.text.length > MAX_ATTACHMENT_TEXT_CHARS;
    const text = truncated ? item.text.slice(0, MAX_ATTACHMENT_TEXT_CHARS) : item.text;
    totalText += text.length;
    if (totalText > MAX_ATTACHMENT_TEXT_TOTAL) {
      errors.push({ path: at, code: 'text_too_long', message: '附件文本合计不能超过 120,000 字符' });
      return;
    }
    attachments.push({ id: `att_${attachments.length + 1}`, name, mime, size, kind, text, textChars: text.length, truncated });
  });
  if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
    errors.push({ path: 'attachments', code: 'total_too_large', message: '附件合计不能超过 4MB' });
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, attachments };
}

function attachmentMeta(attachments) {
  return attachments.map(({ id, name, mime, size, kind, textChars, truncated }) => ({
    id, name, mime, size, kind, textChars, truncated,
  }));
}

const CODE_STATUS = {  // 400
  no_model_selected: 400,
  unknown_participant: 400,
  missing_credential: 400,
  invalid_budget: 400,
  invalid_attachment: 400,
  invalid_request: 400,
  empty_interjection: 400,
  // 404
  participant_not_found: 404,
  // 409
  meeting_finished: 409,
  meeting_not_started: 409,
  meeting_already_started: 409,
  no_active_turn: 409,
  turn_in_flight: 409,
  turn_already_completed: 409,
  no_pending_turn: 409,
  ambiguous_endpoint: 409,
  replay_unavailable: 409,
  // 400
  invalid_last_event_id: 400,
  // 500 —— 关键落库失败：不是客户端的错，也绝不能报成功
  persist_failed: 500,
  // 502 —— 会后补总结的上游失败（v1.1.4）
  summary_failed: 502,
};

export function createServer(options) {
  return buildServer(options);
}

// For isolated concurrency fixtures that intentionally simulate stale peers.
export function createSharedMockServer(options) {
  if (process.env.ROUNDTABLE_TEST_SHARED_MOCK !== '1') {
    throw new Error('共享 Mock 仅供显式启用的测试使用');
  }
  return buildServer(options, sharedMockPermit);
}

function buildServer({
  env = {}, includeMock = false, models = null, priceTable = undefined,
  store = null, storeKind = null,
} = {}, permit) {
  const kind = storeKind ?? (env.ROUNDTABLE_DB ? 'sqlite' : 'memory');
  const database = databaseIdentity(store?.file ?? (store || kind === 'sqlite' ? env.ROUNDTABLE_DB : null));
  if (permit !== localServerPermit && database === databaseIdentity(FORMAL_DB)) {
    throw new Error('正式数据库必须通过本机启动入口打开');
  }
  // v1.1.3：用户模型配置（models.json）。测试注入固定 models 时跳过，避免读用户文件。
  const modelsFile = models ? null : modelConfigPath(env, store?.file ?? (kind === 'sqlite' ? env.ROUNDTABLE_DB : null));
  let modelConfig = models ? { models: [], disabled: [] } : loadModelConfig(modelsFile);
  let registry = models ? models : applyModelConfig(buildRegistry(env, { includeMock }), modelConfig, env);
  const rebuildRegistry = () => {
    registry = models ? models : applyModelConfig(buildRegistry(env, { includeMock }), modelConfig, env);
  };
  if (permit !== localServerPermit && registry.some((model) => !isLocalModel(model))) {
    throw new Error('本机测试工厂只接受回环模型端点');
  }
  if (permit === sharedMockPermit && (!database || !models?.length || models.some((model) => model.providerType !== 'mock'))) {
    throw new Error('共享 Mock 必须显式指定独立的 SQLite 文件和 Mock 模型');
  }
  const runtimeKey = database ?? store ?? Symbol('in-memory runtime');
  if (permit !== sharedMockPermit && occupiedRuntimes.has(runtimeKey)) {
    throw new Error('此数据库已有可写圆桌运行时');
  }
  if (permit !== sharedMockPermit) occupiedRuntimes.add(runtimeKey);
  const releaseRuntime = () => { if (permit !== sharedMockPermit) occupiedRuntimes.delete(runtimeKey); };
  const meetings = new Map();
  const owned = new Map();
  const running = new Set();
  const postSummaries = new Map();
  const streams = new Set();
  let closing;

  let repo;
  const eventLogLimit = Number(env.EVENT_LOG_LIMIT ?? 40_000);
  const eventLogTrim = Number(env.EVENT_LOG_TRIM ?? 10_000);

  const json = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  };

  // 控制指令的响应：ok:false 一律按 code 映射 HTTP，绝不全塞 400
  const ctl = (res, r) => json(res, r.ok === false ? (CODE_STATUS[r.code] ?? 400) : 200, r);

  const restoreOptions = { env, priceTable, eventLogLimit, eventLogTrim };
  const loadMeetingData = (record) => ({
    record, snapshot: repo.loadSnapshot(record.meetingId), ledger: repo.loadLedger(record.meetingId),
    events: repo.eventsSince(record.meetingId, 0), models: registry,
  });

  // The local runtime holds its process lock before this scan. No request can invoke it.
  try {
    repo = store ?? createStore({ kind, file: env.ROUNDTABLE_DB ?? ':memory:' });
    restoreOptions.store = repo;
    for (const id of repo.meetingIds()) {
      const record = repo.loadMeeting(id);
      if (record) meetings.set(id, Meeting.recover(loadMeetingData(record), { ...restoreOptions, startup: true }));
    }
  } catch (error) {
    repo?.close();
    releaseRuntime();
    throw error;
  }

  const getView = (id) => {
    const active = owned.get(id);
    if (active?._startClaimed) return active;
    const cached = meetings.get(id);
    const record = repo.loadMeeting(id);
    if (!record) return null;
    if (cached && cached.status === record.status
        && (cached.seq === record.seq || (owned.has(id) && cached.status === 'IDLE'))) return cached;
    return Meeting.project(loadMeetingData(record), restoreOptions);
  };

  const readControlBody = async (req, limit = MAX_BODY_BYTES) => {
    const body = await readBody(req, limit);
    if (closing) throw new ServiceClosing();
    return body;
  };

  const handle = async (req, res) => {
    const host = req.headers.host ?? '';
    const origin = req.headers.origin;
    let sameOrigin = !origin;
    if (origin) {
      try { sameOrigin = new URL(origin).origin === new URL(`http://${host}`).origin; }
      catch { sameOrigin = false; }
    }
    if (!LOCAL_HOST.test(host) || !sameOrigin || req.headers['sec-fetch-site'] === 'cross-site') {
      req.resume();
      return json(res, 403, { ok: false, code: 'invalid_request', message: '仅接受本机同源请求' });
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new InvalidRequest('请求路径无效');
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    // ---- 模型列表：能力按 厂商×模型×通道 三元组逐条返回，并带验证状态 ----
    if (p === '/api/models' && req.method === 'GET') {
      return json(res, 200, {
        models: registry.map((m) => ({
          id: m.id, name: m.name, vendor: m.vendor,
          providerType: m.providerType, channel: m.channel,
          model: m.model,
          billing: m.billing,
          // 不再有「厂商级能力」这种东西：每条能力都挂在具体模型上
          capabilities: m.capabilities,
          capabilityRecord: m.capability,
          configured: m.apiKeyEnv ? Boolean(env[m.apiKeyEnv]) : true,
          source: m.source ?? 'env',
        })),
      });
    }

    // ---- v1.1.3 会议列表：跨设备历史与全量费用汇总的数据源 ----
    if (p === '/api/meetings' && req.method === 'GET') {
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw === null ? 50 : Number(limitRaw);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        return json(res, 400, { ok: false, code: 'invalid_request', message: 'limit 须为 1 至 200 的整数' });
      }
      const cursorRaw = url.searchParams.get('cursor');
      const offset = cursorRaw === null || cursorRaw === '' ? 0 : Number(cursorRaw);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return json(res, 400, { ok: false, code: 'invalid_request', message: 'cursor 非法' });
      }
      const page = repo.listMeetingSummaries({ limit, offset });
      return json(res, 200, {
        items: page.items,
        nextCursor: page.hasMore ? String(offset + limit) : null,
      });
    }

    // 会后补总结沿用会议预算与账本，讨论事件流保持封存。
    const summaryMatch = p.match(/^\/api\/meetings\/([^/]+)\/summary$/);
    if (summaryMatch && req.method === 'POST') {
      const id = decodeURIComponent(summaryMatch[1]);
      const record = repo.loadMeeting(id);
      if (!record) {
        return json(res, 404, { ok: false, code: 'meeting_not_found', message: '会议不存在', affected: [id] });
      }
      if (record.status !== 'COMPLETED') {
        return json(res, 400, { ok: false, code: 'invalid_request', message: '只有已完成（COMPLETED）的会议可以生成会后总结' });
      }
      const body = await readControlBody(req);
      const rawIds = record.participantIds ?? record.participant_ids;
      const participantIds = Array.isArray(rawIds)
        ? rawIds
        : (() => { try { return JSON.parse(rawIds ?? '[]'); } catch { return []; } })();
      const reply = (result) => ctl(res, result.ok
        ? { ...result, reusedParticipant: participantIds.includes(result.summary.modelId) }
        : result);
      const runningSummary = postSummaries.get(id);
      if (runningSummary) return reply(await runningSummary.promise);
      const meeting = owned.get(id) ?? meetings.get(id);
      if (!meeting) return json(res, 404, { ok: false, code: 'meeting_not_found', message: '会议不存在' });
      const previous = meeting.previousPostSummary();
      if (previous) return reply(previous);
      const supportsSummary = (model) => ['api', 'mock'].includes(model.providerType);
      const configured = (model) => supportsSummary(model) && (!model.apiKeyEnv || Boolean(env[model.apiKeyEnv]));
      const requested = typeof body?.modelId === 'string' ? body.modelId : null;
      const candidate = requested
        ? registry.find((model) => model.id === requested && supportsSummary(model))
        : (registry.find((model) => !participantIds.includes(model.id) && configured(model))
          ?? registry.find(configured));
      if (!candidate) {
        return json(res, 400, {
          ok: false, code: 'no_model_selected',
          message: requested ? `总结模型不存在：${requested}` : '没有可用的总结模型',
        });
      }
      if (candidate.apiKeyEnv && !env[candidate.apiKeyEnv]) {
        return json(res, 400, {
          ok: false, code: 'missing_credential',
          message: `${candidate.name} 的凭据环境变量 ${candidate.apiKeyEnv} 没有值`,
        });
      }
      const controller = new AbortController();
      const promise = meeting.generatePostSummary(candidate, repo.eventsSince(id, 0), controller.signal)
        .catch(() => ({ ok: false, code: 'persist_failed', message: '无法确认总结已落库，请刷新会议查看结果' }))
        .finally(() => postSummaries.delete(id));
      postSummaries.set(id, { controller, promise });
      return reply(await promise);
    }

    // ---- v1.1.3 模型增删：只写元数据与环境变量名，不存明文 Key ----
    if (p === '/api/participants' && req.method === 'POST') {
      const body = await readControlBody(req);
      const envFile = models ? null : envFilePath(env, env.ROUNDTABLE_DB);
      const checked = validateModelConfig(body, env, { envFile });
      if (!checked.ok) {
        return json(res, 400, { ok: false, code: 'invalid_request', message: '模型配置非法', errors: checked.errors });
      }
      const value = checked.value;
      const conflict = registry.find((model) =>
        model.vendor === value.vendor && model.model === value.model && (model.baseURL ?? '') === value.baseURL);
      if (conflict) {
        return json(res, 400, {
          ok: false, code: 'invalid_request',
          message: '同一厂商、模型与接口地址已存在', affected: [conflict.id],
        });
      }
      const id = `cfg_${randomUUID().slice(0, 8)}`;
      let apiKeyEnv = value.apiKeyEnv;
      if (checked.apiKey) {
        // Key 是只写字段：只写进服务端 .env 的新变量，models.json / 响应 / 日志都不出现明文。
        const varName = `RT_CFG_${id.slice(4).toUpperCase()}_KEY`;
        try {
          writeEnvSecret(envFile, varName, checked.apiKey);
        } catch {
          return json(res, 500, { ok: false, code: 'persist_failed', message: 'API Key 写入服务端 .env 失败' });
        }
        env[varName] = checked.apiKey;
        apiKeyEnv = varName;
      }
      modelConfig.models = [...(modelConfig.models ?? []), {
        id, name: value.name, vendor: value.vendor, model: value.model,
        providerType: 'api', channel: 'api', kind: 'openai-compatible',
        baseURL: value.baseURL, apiKeyEnv,
        maxTokens: value.maxTokens ?? undefined, thinking: value.thinking ?? undefined,
      }];
      try {
        saveModelConfig(modelsFile, modelConfig);
      } catch {
        modelConfig.models = modelConfig.models.filter((entry) => entry.id !== id);
        return json(res, 500, { ok: false, code: 'persist_failed', message: '模型配置落盘失败' });
      }
      rebuildRegistry();
      const created = registry.find((model) => model.id === id);
      return json(res, 201, {
        id, name: value.name, vendor: value.vendor, model: value.model,
        providerType: 'api', channel: 'api',
        billing: created?.billing ?? null,
        capabilities: created?.capabilities ?? null,
        capabilityRecord: created?.capability ?? null,
        configured: Boolean(apiKeyEnv && env[apiKeyEnv]),
        source: 'config',
      });
    }

    const participantMatch = p.match(/^\/api\/participants\/([^/]+)$/);
    if (participantMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(participantMatch[1]);
      const fromConfig = (modelConfig.models ?? []).find((entry) => entry.id === id);
      if (!fromConfig && !registry.some((model) => model.id === id)) {
        return json(res, 404, { ok: false, code: 'participant_not_found', message: '模型不存在', affected: [id] });
      }
      if (fromConfig) {
        modelConfig.models = modelConfig.models.filter((entry) => entry.id !== id);
      } else if (!modelConfig.disabled.includes(id)) {
        // .env 模型的“删除”是软停用：不改 .env，只在本机配置里隐藏。
        modelConfig.disabled = [...modelConfig.disabled, id];
      }
      try {
        saveModelConfig(modelsFile, modelConfig);
      } catch {
        return json(res, 500, { ok: false, code: 'persist_failed', message: '模型配置落盘失败' });
      }
      rebuildRegistry();
      return json(res, 200, { ok: true, softDeleted: true, id });
    }

    // ---- 创建会议：只落库，不启动（P2）----
    if (p === '/api/meetings' && req.method === 'POST') {
      const body = await readControlBody(req, MAX_MEETING_BODY_BYTES);
      if (typeof body.topic !== 'string' || !body.topic.trim() || body.topic.length > 4000) {
        throw new InvalidRequest('topic 须为 1 至 4000 字符的文本');
      }
      const maxRounds = body.maxRounds ?? Number(env.MAX_ROUNDS ?? 1);
      if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 100) {
        throw new InvalidRequest('maxRounds 须为 1 至 100 的整数');
      }
      const ids = Array.isArray(body.participantIds) ? body.participantIds : [];
      if (ids.length === 0) {
        return json(res, 400, { ok: false, code: 'no_model_selected', message: '至少选择一个参与者' });
      }
      if (ids.some((id) => typeof id !== 'string' || !id.length || id.length > 128)
          || new Set(ids).size !== ids.length) {
        throw new InvalidRequest('参与者标识须为有效字符串且不可重复');
      }

      // 校验顺序写死：存在性 → 凭据 → 预算 → 落库。任何一步失败都不进入执行。
      const byId = new Map(registry.map((m) => [m.id, m]));
      const unknown = ids.filter((id) => !byId.has(id));
      if (unknown.length > 0) {
        return json(res, 400, {
          ok: false, code: 'unknown_participant',
          message: `以下参与者不存在：${unknown.join(', ')}`,
          unknown,
        });
      }
      const picked = ids.map((id) => byId.get(id));
      const unconfigured = picked.filter((m) => m.apiKeyEnv && !env[m.apiKeyEnv]);
      if (unconfigured.length > 0) {
        return json(res, 400, {
          ok: false, code: 'missing_credential',
          message: '以下参与者没有配置凭据，不能加入会议',
          affected: unconfigured.map((m) => m.id),
        });
      }

      const summaryId = body.summaryModelId;
      let summaryModel;
      if (summaryId === null) summaryModel = null;
      if (summaryId !== undefined && summaryId !== null) {
        if (typeof summaryId !== 'string' || !summaryId.length || summaryId.length > 128) {
          throw new InvalidRequest('请选择有效的总结模型');
        }
        // 规则按「参会模型数」判定：会议里 ≥ 3 个模型时，要求有一个完全隔离、只做总结；
        // 参会模型少于 3 个时凑不出隔离者，允许复用现有模型（同 id、同身份都可选）。
        summaryModel = byId.get(summaryId);
        if (!summaryModel || !['api', 'mock'].includes(summaryModel.providerType)) {
          return json(res, 400, { ok: false, code: 'unknown_participant', message: '总结模型不可用于 API 会议', unknown: [summaryId] });
        }
        if (summaryModel.apiKeyEnv && !env[summaryModel.apiKeyEnv]) {
          return json(res, 400, { ok: false, code: 'missing_credential', message: '总结模型未配置凭据', affected: [summaryId] });
        }
        if (picked.length >= 3) {
          if (ids.includes(summaryId)) {
            return json(res, 400, {
              ok: false, code: 'summary_model_in_participants',
              message: '总结模型已在讨论名单中；可用模型足够时请选择不参与讨论的独立模型',
              affected: [summaryId],
            });
          }
          // 同一厂商同名的两个参与者实例（如 deepseek / deepseek2）也是同一个智能，
          // 让它给自己的发言做总结等于没有独立视角，按模型身份再挡一次。
          const identity = (m) => `${m.vendor ?? ''}|${m.model ?? ''}`;
          if (picked.some((m) => identity(m) === identity(summaryModel))) {
            return json(res, 400, {
              ok: false, code: 'summary_model_same_as_participant',
              message: '总结模型与某个参会模型是同一模型，请选择另一个模型',
              affected: [summaryId],
            });
          }
        }
      }
      const parsedAttachments = parseAttachments(body.attachments);
      if (!parsedAttachments.ok) {
        return json(res, 400, { ok: false, code: 'invalid_attachment', message: '附件配置非法', errors: parsedAttachments.errors });
      }
      const budgetModels = summaryModel && !ids.includes(summaryId) ? [...picked, summaryModel] : picked;
      const resolved = resolveBudget(body.budget ?? {}, budgetModels);
      if (!resolved.ok) {
        return json(res, 400, { ok: false, code: 'invalid_budget', message: '预算配置非法', errors: resolved.errors });
      }

      const meeting = new Meeting({
        topic: body.topic.trim(),
        models: picked,
        summaryModel,
        attachments: parsedAttachments.attachments,
        env,
        store: repo,
        priceTable,
        resolvedBudget: resolved,
        maxRounds,
        contextLimit: Number(env.CONTEXT_CHAR_LIMIT ?? 1200),
        turnTimeoutMs: Number(env.TURN_TIMEOUT_MS ?? 60000),
        eventLogLimit, eventLogTrim,
        skipInitialPersist: true,
      });
      // 关键写：建会必须真的落库。失败就回滚并 500，绝不返回一个「重启后会消失」的 meetingId。
      try {
        meeting._persist({ throwOnError: true });
      } catch {
        try { repo.deleteMeeting(meeting.id); } catch { /* 回滚尽力而为 */ }
        return json(res, 500, {
          ok: false, code: 'persist_failed',
          message: '会议无法写入存储，创建已回滚；请检查磁盘空间与 SQLite 文件权限',
        });
      }
      meetings.set(meeting.id, meeting);
      owned.set(meeting.id, meeting);

      return json(res, 201, {
        meetingId: meeting.id,
        status: 'IDLE',
        topic: meeting.topic,
        createdAt: meeting.createdAt,
        participantIds: picked.map((m) => m.id),
        ...(parsedAttachments.attachments.length ? { attachments: attachmentMeta(parsedAttachments.attachments) } : {}),
        budget: resolved.budget,
        warnings: resolved.warnings,
      });
    }

    const m = p.match(/^\/api\/meetings\/([^/]+)(\/.*)?$/);
    if (m) {
      const id = m[1];
      const rest = m[2] || '';
      const reading = req.method === 'GET';
      if (reading && !['/snapshot', '/ledger', '/events'].includes(rest)) {
        return json(res, 404, { ok: false, code: 'not_found', message: '路由不存在' });
      }
      const meeting = reading ? getView(id) : meetings.get(id);
      if (!meeting) return json(res, 404, { ok: false, code: 'meeting_not_found', message: '会议不存在' });
      // ---- 启动会议：唯一会产生上游调用的入口 ----
      if (rest === '/start' && req.method === 'POST') {
        // beginStart 是同步的：状态置位 + 关键落库在这里完成。
        // 落库失败返回 500 persist_failed —— 返回 200 会让用户以为会议在跑，
        // 而重启后它其实是 IDLE，再点一次就是重复扣费。
        const began = meeting.beginStart();
        if (!began.ok) {
          const http = began.code === 'persist_failed' ? 500 : 409;
          return json(res, http, { ok: false, ...began });
        }
        // beginStart 幂等（供 start() 内部复用），但 HTTP 语义上第二次 /start 必须拒绝：
        // 放它过去就是又跑一轮、又花一次钱。
        if (began.already) {
          return json(res, 409, {
            ok: false, code: 'meeting_already_started',
            message: '会议已启动；重复启动会再跑一轮、再花一次钱，故拒绝',
            status: meeting.status,
          });
        }
        owned.set(id, meeting);
        const run = meeting.start().catch(() => {
          meeting.failEngine();
        });
        running.add(run);
        void run.then(() => running.delete(run), () => running.delete(run));
        return json(res, 200, {
          ok: true, meetingId: meeting.id, status: 'INITIALIZING', startedAt: meeting.startedAt,
        });
      }

      if (rest === '/events' && req.method === 'GET') {
        // 「没有游标」≠「明确传了 0」（v1.1.1 修复的边界）：
        //   - 没有 Last-Event-ID / lastEventId：首次连接，首帧发 snapshot，与重放无关；
        //   - 明确传 0：客户端要求「从 0 开始重放」，必须照样接受缺口检查。
        // 旧实现用 `lastId > 0` 当开关，显式 0 直接绕过了检查，于是保留窗口被裁剪后
        // 服务端会从最早保留的那条开始静默少发 —— 前端拿到的是有洞的流，且没有任何信号。
        const headerRaw = req.headers['last-event-id'];
        const queryAll = url.searchParams.getAll('lastEventId');
        const headerStr = headerRaw == null ? '' : String(headerRaw).trim();
        const distinctQuery = [...new Set(queryAll.map((v) => String(v).trim()))];
        const queryStr = queryAll.length ? String(queryAll[0]).trim() : '';
        const replayMode = url.searchParams.get('mode') === 'replay';

        const invalidCursor = (reason, raw) => json(res, 400, {
          ok: false, code: 'invalid_last_event_id',
          message: `lastEventId 必须是非负安全整数，收到 ${JSON.stringify(raw)}`,
          lastEventId: raw, reason,
        });

        // 重复且互相矛盾的参数：不猜哪个才是用户意图，直接拒绝。
        // （重复且值相同仍按一个处理——那没有歧义。）
        if (headerStr === '' && distinctQuery.length > 1) return invalidCursor('duplicate_param', queryAll);
        // 多个 Last-Event-ID 头会被 Node 合并成 "5, 10"：同样是矛盾输入，不能按 5 处理
        if (headerStr.includes(',')) return invalidCursor('duplicate_param', headerStr);

        // 空字符串 / 全空白视为「没有游标」：浏览器首次连接不会带这个头，
        // 前端用 `?lastEventId=${lastId ?? ''}` 拼 URL 时也会产生空值。
        // 这与「显式传 0」是两件事——0 是真实游标，必须照样接受缺口检查。
        const cursorRaw = headerStr !== '' ? headerStr : (queryStr !== '' ? queryStr : null);
        const cursorProvided = cursorRaw != null;

        let lastId = 0;
        if (cursorProvided) {
          // 显式游标必须是整数值的 seq：`abc` / `1.5` / 负数一律拒绝。
          // 不能靠 Number() 的 NaN→0 兜底 —— 那等于把非法输入悄悄变成「从头重放」。
          if (!/^-?\d+$/.test(cursorRaw)) return invalidCursor('not_integer', cursorRaw);
          const parsed = Number(cursorRaw);
          if (parsed < 0) return invalidCursor('negative', cursorRaw);
          // 超出安全整数范围的值比不了大小，却会被 Number() 静默取整：
          // 一个 30 位的游标会变成 1e30，既不是用户的 seq，也无法参与缺口判断。
          if (!Number.isSafeInteger(parsed)) return invalidCursor('out_of_range', cursorRaw);
          lastId = parsed;
        }

        const win = meeting.replayWindow();
        // mode=replay 且未给游标时等价于显式 0：同样要检查缺口，否则「全量重放」会静默变残缺
        const wantsReplay = cursorProvided || replayMode;
        const checkFrom = cursorProvided ? lastId : 0;

        if (wantsReplay && win.earliestSeq != null && checkFrom < win.earliestSeq - 1) {
          return json(res, 409, {
            ok: false, code: 'replay_unavailable',
            message: `lastEventId=${checkFrom} 早于保留窗口（最早 ${win.earliestSeq}），重放会产生缺口；请拉 snapshot 整屏重建`,
            lastEventId: checkFrom,
            earliestSeq: win.earliestSeq,
            snapshotSeq: meeting.seq,
          });
        }

        const write = (frame) => {
          if (res.destroyed) return false;
          if (res.writableLength + Buffer.byteLength(frame) > MAX_SSE_BUFFER_BYTES) {
            res.destroy();
            return false;
          }
          res.write(frame);
          return true;
        };
        const send = (ev) => write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);

        let lastSent = wantsReplay ? lastId : meeting.seq;
        let replaying = true;
        const pending = [];
        const sendNew = (ev) => {
          if (ev.seq <= lastSent) return true;
          lastSent = ev.seq;
          return send(ev);
        };
        const off = meeting.subscribe?.((ev) => { if (replaying) pending.push(ev); else sendNew(ev); });
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          ...(!off && { 'X-Roundtable-Stream-Mode': 'snapshot-only' }),
        });
        // 没有可重放事件时也立刻发送响应头，避免客户端一直停在连接中。
        res.flushHeaders?.();

        let hb;
        streams.add(res);
        res.once('close', () => { clearInterval(hb); off?.(); streams.delete(res); });
        if (wantsReplay) {
          for (const ev of meeting.eventsSince(lastId)) if (!sendNew(ev)) return;
        } else {
          if (!write(`event: snapshot\ndata: ${JSON.stringify(meeting.snapshot())}\n\n`)) return;
        }
        for (const ev of pending) if (!sendNew(ev)) return;
        replaying = false;
        if (!off) return res.end();
        hb = setInterval(() => write(': hb\n\n'), 15000);
        return;
      }

      if (rest === '/snapshot' && req.method === 'GET') return json(res, 200, meeting.snapshot());
      if (rest === '/ledger' && req.method === 'GET') return json(res, 200, meeting.ledger());

      // ---- 显示控制：不影响调度 ----
      if (rest === '/display/hold' && req.method === 'POST') return ctl(res, meeting.holdDisplay());
      if (rest === '/display/release' && req.method === 'POST') return ctl(res, meeting.releaseDisplay());

      // ---- 会议控制：影响调度 ----
      if (rest === '/meeting/pause' && req.method === 'POST') return ctl(res, meeting.pauseMeeting());
      if (rest === '/meeting/resume' && req.method === 'POST') return ctl(res, meeting.resumeMeeting());

      // ---- 旧的 /pause 曾同时表示两种含义，现在明确拒绝 ----
      if ((rest === '/pause' || rest === '/resume') && req.method === 'POST') {
        return json(res, 409, {
          ok: false,
          code: 'ambiguous_endpoint',
          message: '旧的 /pause 同时承担「暂停显示」和「暂停会议」两种语义，V2.1 起已拆分',
          use: rest === '/pause'
            ? ['POST /api/meetings/{id}/display/hold', 'POST /api/meetings/{id}/meeting/pause']
            : ['POST /api/meetings/{id}/display/release', 'POST /api/meetings/{id}/meeting/resume'],
        });
      }

      if (rest === '/end' && req.method === 'POST') return ctl(res, meeting.end());

      if (rest === '/interject' && req.method === 'POST') {
        const body = await readControlBody(req);
        if (body.text != null && typeof body.text !== 'string') throw new InvalidRequest('插话须为文本');
        if (body.target != null && typeof body.target !== 'string') throw new InvalidRequest('插话目标须为参与者标识');
        return ctl(res, meeting.interject({ text: body.text, target: body.target }));
      }

      const stop = rest.match(/^\/agent\/([^/]+)\/stop$/);
      if (stop && req.method === 'POST') return ctl(res, meeting.abortAgent(stop[1]));

      const skip = rest.match(/^\/agent\/([^/]+)\/skip$/);
      if (skip && req.method === 'POST') return ctl(res, meeting.skip(skip[1]));

      if (rest === '/stop' && req.method === 'POST') {
        const body = await readControlBody(req);
        return ctl(res, meeting.abortAgent(body.agentId || url.searchParams.get('agentId')));
      }

      return json(res, 404, { ok: false, code: 'not_found', message: '路由不存在' });
    }

    // ---- 静态页面 ----
    if ((p === '/' || p === '/index.html') && req.method === 'GET') {
      const page = await fs.promises.readFile(path.join(ROOT, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(page);
    }

    json(res, 404, { ok: false, code: 'not_found', message: '路由不存在' });
  };

  const server = http.createServer({
    requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 1000,
  }, (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    if (closing) {
      req.resume();
      return json(res, 503, { ok: false, code: 'engine_error', message: '服务正在关闭' });
    }
    void handle(req, res).catch((error) => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof ServiceClosing) {
        return json(res, 503, { ok: false, code: 'engine_error', message: '服务正在关闭' });
      }
      if (error instanceof InvalidRequest) return json(res, 400, { ok: false, code: 'invalid_request', message: error.message });
      return json(res, 500, { ok: false, code: 'engine_error', message: '会议服务处理请求失败' });
    });
  });

  const close = ({ deadline = shutdownDeadline() } = {}) => {
    if (closing) return closing;
    let expired = false;
    closing = withinShutdownDeadline(async () => {
      const stopped = new Promise((resolve) => server.close(resolve));
      for (const meeting of owned.values()) meeting.interruptForShutdown();
      for (const { controller } of postSummaries.values()) controller.abort('shutdown');
      for (const stream of streams) stream.end();
      await Promise.all([Promise.allSettled(running), Promise.allSettled([...postSummaries.values()].map(({ promise }) => promise)), stopped]);
      if (expired) return;
      repo.close();
      releaseRuntime();
    }, deadline, () => {
      expired = true;
      for (const stream of streams) stream.destroy();
      server.closeAllConnections();
    });
    return closing;
  };

  return { server, registry, meetings, env, store: repo, close };
}

function databaseIdentity(file) {
  if (!file || file === ':memory:') return null;
  let resolved = path.resolve(file);
  try { resolved = fs.realpathSync.native(resolved); }
  catch {
    try { resolved = path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)); }
    catch { /* A new local directory has no realpath yet. */ }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isLocalModel(model) {
  try {
    const url = new URL(model.baseURL);
    return !url.username && !url.password
      && ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function createLocalServer({ env = loadEnv(ROOT) } = {}) {
  const release = acquireLocalLock(path.join(path.dirname(FORMAL_DB), 'backend-lock.sqlite'));
  let service;
  try {
    service = buildServer({ env: { ...env, ROUNDTABLE_DB: FORMAL_DB } }, localServerPermit);
  } catch (error) {
    release();
    throw error;
  }
  const drain = service.close;
  let closing;
  service.close = (options) => closing ??= drain(options).then(release);
  return service;
}

const entryFile = process.argv[1];
if (entryFile && path.resolve(entryFile) === fileURLToPath(import.meta.url)) {
  const includeMock = process.argv.includes('--with-mock');
  // 演示使用隔离的内存库与 mock registry。
  const env = includeMock ? {} : { ...loadEnv(ROOT), ...process.env };
  let mock = null;
  if (includeMock) {
    const { startMock } = await import('./mock-upstream.mjs');
    mock = await startMock(0);
    env.MOCK_BASE_URL = mock.url;
  }
  const { server, registry, store, close } = includeMock
    ? createServer({ includeMock, env }) : createLocalServer({ env });
  const port = Number(process.env.PORT ?? 8788);
  server.listen(port, '127.0.0.1', () => {
    console.log(`[roundtable] http://127.0.0.1:${port}`);
    console.log(`[roundtable] models: ${registry.map((m) => `${m.id}(${m.model})`).join(', ') || '（无，请填 .env）'}`);
    console.log(`[roundtable] store: ${store.constructor.name}${store.file ? ` ${store.file}` : ''}`);
  });
  installShutdown(async (options) => {
    await close(options);
    await mock?.close();
  });
}

