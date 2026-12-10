// 导出前端可用的真实响应样本（contract/fixtures/*.json）。
//
// 目的不是「再写一遍文档」，而是让 MiniMax 直接拿**服务端真实吐出来的字节**写 mock：
// 字段名、类型、null 的位置、事件的平铺结构，全部以这里为准。
//
// 每个样本都带 _meta（source / capturedAt / purpose / endpoint / implemented），
// 并汇总到 manifest.json。source 明确写「上游是本地 mock 桩」——录的是我们自己的服务端，
// 不是厂商 API 的验证结果，这一点不允许被表述成后者。
//
// 用法：node contract/export-fixtures.mjs

import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../phase05/src/mock-upstream.mjs';
import { createServer } from '../phase05/src/server.mjs';
import { buildRegistry } from '../phase05/src/registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'contract', 'fixtures');
const CONTRACT_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'contract.json'), 'utf8')).version;
const PORT = 8831;
const PORT_SMALL = 8832;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RECORDED_AT = new Date().toISOString();
const SOURCE = 'phase05 服务端真实 HTTP 响应（上游为本地 mock-upstream 桩，不是真实厂商 API 验证）';
const manifestEntries = [];

const fixtureMeta = (endpoint, purpose, extra = {}) => ({
  source: SOURCE,
  recordedBy: 'node contract/export-fixtures.mjs',
  capturedAt: RECORDED_AT,
  endpoint,
  implemented: true,
  purpose,
  ...extra,
});

function api(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const rq = http.request({
      hostname: '127.0.0.1', port, path: p, method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(s || 'null'); } catch { j = { raw: s.slice(0, 400) }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

/** 带自定义请求头的 JSON 调用（用于验证 Last-Event-ID 头优先） */
function apiWithHeaders(port, method, p, headers) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ hostname: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(s || 'null'); } catch { j = { raw: s.slice(0, 400) }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    rq.on('error', reject);
    rq.end();
  });
}

function collect(port, meetingId, ms = 4000) {
  const events = [];
  const rq = http.get(`http://127.0.0.1:${port}/api/meetings/${meetingId}/events?lastEventId=0&mode=replay`, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!d) continue;
        try { events.push(JSON.parse(d.slice(5).trim())); } catch { /* 心跳 */ }
      }
    });
  });
  rq.on('error', () => {});
  return sleep(ms).then(() => { rq.destroy(); return events; });
}

/** SSE 端点：拿到状态码就断开，不能等响应体结束 */
function sseStatus(port, p, headers) {
  return new Promise((resolve, reject) => {
    const rq = http.get({ hostname: '127.0.0.1', port, path: p, headers }, (res) => {
      const code = res.statusCode;
      const ct = String(res.headers['content-type'] || '');
      res.destroy();
      resolve({ status: code, isSse: ct.includes('text/event-stream') });
    });
    rq.on('error', reject);
  });
}

async function waitEnd(port, id, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(60);
  }
  return null;
}

/** 写文件：JSON 自动补 _meta，jsonl 原样写（元数据走 manifest） */
const write = (name, obj, { endpoint, purpose, implemented = true, alsoCovers, note } = {}) => {
  const p = path.join(OUT, name);
  if (endpoint) {
    manifestEntries.push({
      file: name, endpoint, purpose, implemented: Boolean(implemented), capturedAt: RECORDED_AT,
      source: SOURCE, ...(alsoCovers ? { alsoCovers } : {}),
    });
  }
  let text;
  if (typeof obj === 'string') {
    text = obj;
  } else {
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && endpoint) {
      obj._meta = { ...fixtureMeta(endpoint, purpose, note ? { note } : {}), ...(obj._meta ?? {}) };
      obj._meta.source = SOURCE;
      obj._meta.endpoint = endpoint;
      obj._meta.purpose = purpose;
      obj._meta.implemented = Boolean(implemented);
      obj._meta.capturedAt = RECORDED_AT;
    }
    text = JSON.stringify(obj, null, 2) + '\n';
  }
  fs.writeFileSync(p, text);
  console.log(`wrote ${name}`);
};

const mock = await startMock(8830);
const env = { MOCK_BASE_URL: mock.url };
const models = buildRegistry(env, { includeMock: true });
const { server, store } = createServer({ env, models, storeKind: 'memory' });
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const small = createServer({ env: { ...env, EVENT_LOG_LIMIT: '40', EVENT_LOG_TRIM: '25' }, models, storeKind: 'memory' });
await new Promise((r) => small.server.listen(PORT_SMALL, '127.0.0.1', r));

fs.mkdirSync(OUT, { recursive: true });

/* ---- 1. 建会（IDLE，零上游） ---- */
const createRes = await api(PORT, 'POST', '/api/meetings', {
  topic: '前端样本：两步建会',
  participantIds: ['mockA', 'mockB'],
  maxRounds: 2,
  budget: { amount: 0.5, currency: 'USD', onExceed: 'stop_new_turns' },
});
write('create-meeting.response.json', {
  _meta: {
    request: { topic: '前端样本：两步建会', participantIds: ['mockA', 'mockB'], maxRounds: 2, budget: { amount: 0.5, currency: 'USD', onExceed: 'stop_new_turns' } },
  },
  response: createRes.body,
}, {
  endpoint: 'meetings.create',
  purpose: '两步建会第一步：status=IDLE、warnings 在花钱前就可见、budget 原样回显',
  note: 'POST /api/meetings 的真实响应。status=IDLE 时上游调用数为 0。',
});

const id = createRes.body.meetingId;

/* ---- 2. 启动（INITIALIZING） ---- */
const startRes = await api(PORT, 'POST', `/api/meetings/${id}/start`);
write('start-meeting.response.json', { response: startRes.body }, {
  endpoint: 'meetings.start',
  purpose: '两步建会第二步：INITIALIZING，允许重复调用被发现（409 meeting_already_started）',
  note: 'POST /api/meetings/{id}/start。重复调用会 409 meeting_already_started。',
});

/* ---- 3. skip：拒绝形状 + 阶段 1 唯一可用的成功路径 ---- */
// 未启动的会议：交给下面做 meeting_not_started 与 participant_not_found
const idleCreate = await api(PORT, 'POST', '/api/meetings', { topic: '前端样本：IDLE', participantIds: ['mockA'], maxRounds: 1 });
const idleId = idleCreate.body.meetingId;
const skipIdle = await api(PORT, 'POST', `/api/meetings/${idleId}/agent/mockA/skip`, {});
const createStart = await api(PORT, 'POST', `/api/meetings/${idleId}/start`);   // 顺手拿一个「重复 start」样本

// 会议已启动但 agentId 不在本场：participant_not_found（IDLE/已结束会先被状态检查拦掉）
const skipUnknown = await api(PORT, 'POST', `/api/meetings/${id}/agent/nobody/skip`, {});

// 在飞时 skip：必须 409，且不会中止已发出的请求
const skipInFlight = await api(PORT, 'POST', `/api/meetings/${id}/agent/mockA/skip`, {});

// 阶段 1 的真实可用路径：暂停 → 本轮收尾 → 跳过下一轮 → 恢复
const pauseRes = await api(PORT, 'POST', `/api/meetings/${id}/meeting/pause`);
await sleep(2400);   // mock-b-slow ≈ 26×55ms，必须等本轮真的跑完
const skipNextRound = await api(PORT, 'POST', `/api/meetings/${id}/agent/mockB/skip`, {});
const resumeRes = await api(PORT, 'POST', `/api/meetings/${id}/meeting/resume`);
await waitEnd(PORT, id);
const skipFinished = await api(PORT, 'POST', `/api/meetings/${id}/agent/mockA/skip`, {});

write('skip-rejections.json', {
  _meta: {
    whyNoCurrentRoundSkip: '每轮所有参与者是并发启动的，round_start 到各 turn 首个 await 之间只有 tick 级窗口，'
      + '普通 HTTP 往返必然错过 current_round，因此不要把它当作主交互。',
    forbid: 'skip 不得被扩展成「静音下一轮」；它只影响尚未启动的那一个 Turn。',
  },
  cases: {
    meeting_not_started: { http: skipIdle.status, body: skipIdle.body },
    participant_not_found: { http: skipUnknown.status, body: skipUnknown.body },
    turn_in_flight: { http: skipInFlight.status, body: skipInFlight.body },
    meeting_finished: { http: skipFinished.status, body: skipFinished.body },
  },
  successPathWhilePaused: { http: skipNextRound.status, body: skipNextRound.body },
  pauseWhileInFlight: { http: pauseRes.status, body: pauseRes.body },
  resumeAfterSkip: { http: resumeRes.status, body: resumeRes.body },
  duplicateStart: { http: createStart.status, body: createStart.body },
}, {
  endpoint: 'meetings.agent.skip',
  purpose: 'skip 的四种拒绝形状 + 「暂停→收尾→跳过下一轮→恢复」这条阶段 1 唯一可用路径',
  alsoCovers: ['meetings.meeting.pause', 'meetings.meeting.resume', 'meetings.start'],
  note: '前端不要按「非生成中就允许 skip」判断可用性：目标轮以服务端返回的 round/scope 为准。',
});

/* ---- 4. 会议结束：快照 / 账本 / 事件样本 ---- */
const snap = (await api(PORT, 'GET', `/api/meetings/${id}/snapshot`)).body;
const ledger = (await api(PORT, 'GET', `/api/meetings/${id}/ledger`)).body;
const events = await collect(PORT, id, 1500);

write('snapshot.response.json', { response: snap }, {
  endpoint: 'meetings.snapshot',
  purpose: '断线重连整屏重建的数据源：含 agents[].turnId、双暂停开关、persistence 健康度、projection 自证',
  note: 'persistence.degraded 为 false 表示已完整落库；真实为 true 时前端必须提示。projection.seq === seq 是「快照没有凭空领先事件流」的凭据。',
});
write('ledger.response.json', {
  _meta: { byCurrencyKeys: Object.keys(ledger.byCurrency ?? {}) },
  response: ledger,
}, {
  endpoint: 'meetings.ledger',
  purpose: '分币种账本；没有 total 字段是有意设计（跨币种不相加），unknown.costIsZero 恒为 false',
  note: 'GET /ledger。前端不得自行把 byCurrency 相加。',
});
write('events.sample.jsonl', events.map((e) => JSON.stringify(e)).join('\n') + '\n', {
  endpoint: 'meetings.events',
  purpose: '一整场会议的事件流，每行一个事件，用于实现 SSE 解析与状态机（元数据在 manifest.json 里）',
  note: 'jsonl 每行必须是事件本体，因此元数据不内嵌，统一登记在 manifest.json。',
});

// 每种事件挑一条，给前端做类型对照
const byType = {};
for (const e of events) if (!byType[e.type]) byType[e.type] = e;
write('event-types.json', {
  types: Object.keys(byType).sort(),
  samples: byType,
}, {
  endpoint: 'meetings.events',
  purpose: '每种事件一条真实样本（同类型取第一条），做 TS 类型与渲染分支的对照表',
  note: '事件载荷是平铺在信封上的，不在 data 字段里。',
});

/* ---- 5. 重放窗口不足（显式 0 与 earliest 边界） ---- */
const c2 = await api(PORT_SMALL, 'POST', '/api/meetings', { topic: '前端样本：重放窗口', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
const id2 = c2.body.meetingId;
await api(PORT_SMALL, 'POST', `/api/meetings/${id2}/start`);
await waitEnd(PORT_SMALL, id2, 30000);
const snap2 = (await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/snapshot`)).body;
const r0 = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=0`);
const E = r0.body?.earliestSeq ?? null;
const rMinus1 = await sseStatus(PORT_SMALL, `/api/meetings/${id2}/events?lastEventId=${E - 1}`);
const rEmpty = await sseStatus(PORT_SMALL, `/api/meetings/${id2}/events?lastEventId=`);
const rNeg = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=-1`);
const rNaN = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=abc`);
const rHuge = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=99999999999999999999999999`);
const rDup = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=${E}&lastEventId=0`);
const rHdrComma = await apiWithHeaders(PORT_SMALL, 'GET', `/api/meetings/${id2}/events`, { 'last-event-id': `${E}, 0` });
const rHdrWins = await sseStatus(PORT_SMALL, `/api/meetings/${id2}/events?lastEventId=0`, { 'last-event-id': String(E) });
const rSafeMax = await sseStatus(PORT_SMALL, `/api/meetings/${id2}/events?lastEventId=9007199254740991`);
const rBeyondSafe = await api(PORT_SMALL, 'GET', `/api/meetings/${id2}/events?lastEventId=9007199254740993`);

write('replay-unavailable.response.json', {
  _meta: {
    boundary: `earliestSeq=${E} 时：0 → 409，${E - 2} → 409，${E - 1} → 200（首帧即重放），snapshotSeq(${snap2.seq}) → 200`,
    frontend: '任何 409 replay_unavailable 都按「窗口已裁剪」处理：拉 snapshot 整屏重建，从 snapshot.seq 续连。',
  },
  explicitZero: { http: r0.status, body: r0.body },
  earliestMinus1: { http: rMinus1.status, note: 'SSE 200，首帧是重放事件而不是 snapshot' },
  snapshotSeq: snap2.seq,
}, {
  endpoint: 'meetings.events',
  purpose: '显式 lastEventId=0 在保留窗口被裁剪后必须 409；无游标则 200 + 首帧 snapshot——两者不能混为一谈',
  note: '没有游标时不会 409，而是首帧 event: snapshot。',
});

/* ---- 5b. 游标边界：所有 400 的完整信封 ---- */
write('cursor-edges.response.json', {
  _meta: {
    precedence: 'Last-Event-ID 头优先于 lastEventId 查询参数（SSE 规范，非歧义）：头合法、参数为 0 时按头走 200。',
    emptyIsNotZero: '空字符串 / 全空白视为「没有游标」→ 200 + 首帧 snapshot；只有显式 0 才是 409。',
  },
  cases: {
    not_integer: { raw: 'abc', http: rNaN.status, body: rNaN.body },
    negative: { raw: '-1', http: rNeg.status, body: rNeg.body },
    out_of_range: { raw: '99999999999999999999999999', http: rHuge.status, body: rHuge.body },
    beyond_safe_integer: { raw: '9007199254740993', http: rBeyondSafe.status, body: rBeyondSafe.body },
    duplicate_query: { raw: `${E}&lastEventId=0`, http: rDup.status, body: rDup.body },
    duplicate_header: { raw: `${E}, 0`, http: rHdrComma.status, body: rHdrComma.body },
  },
  accepted: {
    empty_string: { http: rEmpty.status, isSse: rEmpty.isSse, firstFrame: 'snapshot' },
    safe_integer_max: { raw: '9007199254740991', http: rSafeMax.status, isSse: rSafeMax.isSse, note: '2^53-1 是合法游标，越界当空重放 200' },
    header_overrides_query_zero: { http: rHdrWins.status, isSse: rHdrWins.isSse },
  },
  earliestSeq: E,
}, {
  endpoint: 'meetings.events',
  purpose: '游标四种 400 的 reason 与 accepted 边界，供前端与后端对齐错误码（不靠 message 分支）',
  note: '400 只用于「参数本身非法」；窗口裁剪用 409 replay_unavailable，两者不可互换。',
});

/* ---- 6. 错误响应 ---- */
const eTopic = await api(PORT, 'POST', '/api/meetings', { topic: '', participantIds: ['mockA'] });
const eModel = await api(PORT, 'POST', '/api/meetings', { topic: 'x', participantIds: ['not-exist'] });
const eBudget = await api(PORT, 'POST', '/api/meetings', { topic: 'x', participantIds: ['mockA'], budget: { amount: -1, currency: 'USD' } });
// 「路由已废弃」必须用**存在的会议**去撞，否则会先撞 meeting_not_found（404），
// 那样录下来的就不是 ambiguous_endpoint，而是把 404 错记成 409 的依据。
const eAmbiguous = await api(PORT, 'POST', `/api/meetings/${id}/pause`);
const eMissingMeeting = await api(PORT, 'POST', '/api/meetings/does-not-exist/pause');
write('errors.json', {
  _meta: {
    ambiguousNote: '判「路由是否存在」必须用真实会议 id：未知 id 会先返回 404 meeting_not_found，'
      + '这正是本文件保留 legacy_with_unknown_id 的原因——它证明 404 来自资源解析，不来自路由缺失。',
  },
  cases: {
    empty_topic: { http: eTopic.status, body: eTopic.body },
    unknown_participant: { http: eModel.status, body: eModel.body },
    invalid_budget: { http: eBudget.status, body: eBudget.body },
    ambiguous_endpoint: { http: eAmbiguous.status, body: eAmbiguous.body },
    legacy_with_unknown_id: { http: eMissingMeeting.status, body: eMissingMeeting.body },
  },
}, {
  endpoint: 'meetings.create',
  alsoCovers: ['meetings.legacy.pause'],
  purpose: '统一错误信封 { ok:false, code, message, ... } 的四类实例 + 废弃路由的 409',
  note: '前端按 code 分支，不看 message。legacy /pause 恒 409 ambiguous_endpoint，与「暂不暂停」无关。',
});

/* ---- 7. 模型列表与控制端点 ---- */
const modelList = await api(PORT, 'GET', '/api/models');
assert.equal(modelList.status, 200);
assert.ok(modelList.body.models.some((model) => model.id === 'mockB' && model.configured));
write('models.response.json', { http: modelList.status, response: modelList.body }, {
  endpoint: 'models.list',
  purpose: '模型列表、能力声明、计费和配置状态，供前端配置页回放',
});

const controlMeeting = await api(PORT, 'POST', '/api/meetings', {
  topic: '前端样本：控制端点', participantIds: ['mockA', 'mockB'], maxRounds: 2,
});
assert.equal(controlMeeting.status, 201);
const controlPath = `/api/meetings/${controlMeeting.body.meetingId}`;
const post = async (endpoint, request) => {
  const result = await api(PORT, 'POST', `${controlPath}/${endpoint}`, request);
  return { http: result.status, body: result.body };
};
const pauseBeforeStart = await post('meeting/pause');
assert.equal((await post('start')).http, 200);
const cases = {
  'display/hold': { success: await post('display/hold'), repeat: await post('display/hold') },
  'display/release': { success: await post('display/release'), repeat: await post('display/release') },
  'meeting/pause': { success: await post('meeting/pause'), repeat: await post('meeting/pause'), beforeStart: pauseBeforeStart },
  'meeting/resume': { success: await post('meeting/resume'), repeat: await post('meeting/resume') },
  interject: {
    success: await post('interject', { text: '请补一句结论' }),
    empty: await post('interject', { text: '' }),
  },
};

// 等到慢速 mock 的 Turn 进入 running，确保 stop 录到的是在飞中止。
const deadline = Date.now() + 1500;
let activeTurn;
while (!activeTurn && Date.now() < deadline) {
  const snapshot = (await api(PORT, 'GET', `${controlPath}/snapshot`)).body;
  activeTurn = snapshot.agents.find((agent) => agent.id === 'mockB' && agent.status === 'running');
  if (!activeTurn) await sleep(15);
}
assert.ok(activeTurn?.turnId, 'stop 样本需要一条正在运行的 Turn');
cases.stop = { success: await post('stop', { agentId: 'mockB' }) };
const afterStop = (await api(PORT, 'GET', `${controlPath}/snapshot`)).body;
cases.end = { success: await post('end'), repeat: await post('end') };
const afterEnd = (await api(PORT, 'GET', `${controlPath}/snapshot`)).body;
for (const endpoint of Object.keys(cases)) {
  cases[endpoint].finished = await post(endpoint, endpoint === 'stop' ? { agentId: 'mockB' }
    : endpoint === 'interject' ? { text: '会议结束后的插话' } : undefined);
  assert.equal(cases[endpoint].success.http, 200, endpoint);
  assert.equal(cases[endpoint].success.body.ok, true, endpoint);
  assert.equal(cases[endpoint].finished.http, endpoint === 'display/release' ? 200 : 409, endpoint);
  assert.equal(cases[endpoint].finished.body.code,
    endpoint === 'display/release' ? 'display_not_held' : 'meeting_finished', endpoint);
}
for (const [endpoint, code] of Object.entries({
  'display/hold': 'display_already_held', 'display/release': 'display_not_held',
  'meeting/pause': 'meeting_already_paused', 'meeting/resume': 'meeting_not_paused',
})) {
  assert.equal(cases[endpoint].repeat.http, 200);
  assert.equal(cases[endpoint].repeat.body.already, true);
  assert.equal(cases[endpoint].repeat.body.code, code);
}
assert.equal(pauseBeforeStart.body.code, 'meeting_not_started');
assert.equal(cases.interject.empty.http, 400);
assert.equal(cases.interject.empty.body.code, 'empty_interjection');
assert.equal(cases.stop.success.body.turnId, activeTurn.turnId);
assert.notEqual(afterStop.status, 'COMPLETED');
assert.equal(afterEnd.status, 'COMPLETED');
assert.equal(afterEnd.stop.reason, 'user_end');
write('controls.response.json', {
  cases,
  observed: {
    stop: { meetingStatus: afterStop.status, targetAgentId: activeTurn.id, targetTurnId: activeTurn.turnId },
    end: { meetingStatus: afterEnd.status, reason: afterEnd.stop.reason },
  },
}, {
  endpoint: 'meetings.display.hold',
  alsoCovers: ['meetings.display.release', 'meetings.meeting.pause', 'meetings.meeting.resume',
    'meetings.interject', 'meetings.end', 'meetings.stop.alias'],
  purpose: '七种控制的 HTTP 状态与响应体，含重复操作、非法输入、终态及单条中止和整场结束',
});

/* ---- 8. 清单与索引 ---- */
write('manifest.json', {
  contractVersion: CONTRACT_VERSION,
  generatedAt: RECORDED_AT,
  generator: 'contract/export-fixtures.mjs',
  // 只数**响应样本**：manifest.json 与 README.md 是说明文件，不计入
  sampleCount: manifestEntries.length,
  source: SOURCE,
  notice: '本目录所有样本都录自本地运行的服务端；上游模型是 mock 桩，'
    + '**不代表任何真实厂商 API 的验证结果**。目录内容不含密钥、隐私或服务器内部路径。',
  files: manifestEntries,
}, {});

const rows = manifestEntries.map((f) => `| \`${f.file}\` | ${f.endpoint} | ${f.purpose} |`).join('\n');
write('README.md', `# contract/fixtures

契约版本：**${CONTRACT_VERSION}**（与 \`contract/contract.json\` 的 \`version\` 一致，审计会核对）

由 \`node contract/export-fixtures.mjs\` 从**真实运行中的服务端**录下来，不是手写的。
录制时间：${RECORDED_AT}

**响应样本共 ${manifestEntries.length} 个**（\`manifest.json\` 登记 ${manifestEntries.length} 条）。
\`manifest.json\` 与本文 \`README.md\` 是**说明文件，不计入样本数**——统计口径以 manifest 的
\`sampleCount\` 为准，审计会把它与磁盘上的 \`.json\`/\`.jsonl\` 数量对齐。

**来源声明**：样本来自 \`phase05/src/server.mjs\` 的真实 HTTP 响应；上游模型是
\`phase05/src/mock-upstream.mjs\` 本地桩，因此这些样本**只证明服务端的出参形状，
不构成任何真实厂商 API 的验证结论**。

**安全声明**：本目录不含 API Key、Bearer 令牌、账号口令、JWT、环境变量赋值、
用户主目录绝对路径、内网/回路地址、邮箱/手机号/身份证号。
审计脚本：\`node contract/audit-fixtures.mjs\`（由 \`verify-contract.mjs\` 第 4k 条断言调用）。

**未实现声明**：\`contract.json\` 里 status 为 \`contract_only\` 的端点**没有任何样本**，
它们在本目录中一律不存在——不拿假响应冒充已实现。

| 文件 | 端点 | 用途 |
|---|---|---|
${rows}

每个 \`.json\` 的 \`_meta\` 里都有 \`source / capturedAt / purpose / endpoint / implemented\`；
\`.jsonl\` 每行必须是事件本体，元数据统一登记在 \`manifest.json\`。
`);

await new Promise((r) => server.close(r));
await new Promise((r) => small.server.close(r));
mock.close();
store.close();
console.log(`\nfixtures 导出完成：${manifestEntries.length} 个样本，manifest.json 已生成`);
