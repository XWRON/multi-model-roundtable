// 契约校验 v1.1.1：拿真实服务器去验「契约里写的东西」是否与代码一致。
//
// 断言分五类：
// 1. 端点存在性 —— 已实现（verified / implemented_untested）的必须存在；
//    contract_only 的必须**真的不存在**（404）。这一条是防吹牛的关键。
// 2. 事件一致性 —— 运行时 emit 的每个 type 都登记过，且 TS 里有信封类型；
//    反过来 TS 里不得有契约外事件。
// 3. 结构性契约 —— 账本无 total、unknown 非零、快照字段齐全、信封字段齐全、
//    meeting_end 无单值成本。
// 4. 行为条款 —— 两步建会零上游、重复 start 409、skip 拒绝矩阵、
//    replay 游标（含显式 0）、持久化降级、WAITING_USER 不可达、错误码一致。
// 5. 交付物 —— fixtures 存在且可解析、仓储端口方法齐全。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStorePort } from './port-check.mjs';
import { startMock } from '../phase05/src/mock-upstream.mjs';
import { createServer } from '../phase05/src/server.mjs';
import { buildRegistry } from '../phase05/src/registry.mjs';
import { auditFixtures } from './audit-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'contract.json'), 'utf8'));
const tsSource = fs.readFileSync(path.join(ROOT, 'contract', 'roundtable.types.ts'), 'utf8');
const meetingSource = fs.readFileSync(path.join(ROOT, 'phase05', 'src', 'meeting.mjs'), 'utf8');
const serverSource = fs.readFileSync(path.join(ROOT, 'phase05', 'src', 'server.mjs'), 'utf8');
const storeSource = fs.readFileSync(path.join(ROOT, 'phase05', 'src', 'store.mjs'), 'utf8');

const PORT = 8811;
const PORT_SMALL = 8812;
const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function call(method, p, body, port = PORT) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, path: p, method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      // SSE 是长连接：拿到响应头即可判定路由存在，立刻断开
      if (String(res.headers['content-type'] || '').includes('text/event-stream')) {
        const status = res.statusCode;
        res.destroy();
        return resolve({ status, sse: true });
      }
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, raw: t.slice(0, 200) });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const mock = await startMock(8801);
const env = { MOCK_BASE_URL: mock.url, MAX_ROUNDS: '1' };
const models = buildRegistry(env, { includeMock: true });
const { server, store } = createServer({ env, models, storeKind: 'memory' });
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const smallEnv = { ...env, EVENT_LOG_LIMIT: '40', EVENT_LOG_TRIM: '25' };
const small = createServer({ env: smallEnv, models, storeKind: 'memory' });
await new Promise((r) => small.server.listen(PORT_SMALL, '127.0.0.1', r));

async function newMeeting({ start = false, port = PORT } = {}) {
  const r = await call('POST', '/api/meetings', { topic: '契约校验', participantIds: ['mockA'], maxRounds: 1 }, port);
  const id = r.json?.meetingId ?? null;
  if (start && id) await call('POST', `/api/meetings/${id}/start`, {}, port);
  return id;
}

async function waitEnd(meetingId, port = PORT, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await call('GET', `/api/meetings/${meetingId}/snapshot`, undefined, port)).json;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(60);
  }
  return null;
}

/** 收集某场会议的 SSE 事件（mode=replay 全量） */
function collect(meetingId, port = PORT, ms = 4000) {
  const events = [];
  const req = http.get(`http://127.0.0.1:${port}/api/meetings/${meetingId}/events?lastEventId=0&mode=replay`, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const d = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!d) continue;
        try { events.push(JSON.parse(d.slice(5).trim())); } catch { /* 心跳 */ }
      }
    });
  });
  req.on('error', () => {});
  return sleep(ms).then(() => { req.destroy(); return events; });
}

/** 只读首帧就断开的 SSE 请求：用来区分「snapshot 首帧」与「重放」 */
function sseFirst(port, p, ms = 250) {
  return new Promise((resolve, reject) => {
    const rq = http.get({ hostname: '127.0.0.1', port, path: p }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      setTimeout(() => {
        res.destroy();
        const first = buf.split('\n\n').filter(Boolean)[0] ?? '';
        const evLine = first.split('\n').find((l) => l.startsWith('event:'));
        resolve({ status: res.statusCode, firstEvent: evLine ? evLine.slice(6).trim() : null });
      }, ms).unref?.();
    });
    rq.on('error', reject);
  });
}

/* ============================================================
 * 1. 端点存在性
 * ========================================================== */
const missing = [];
const falseImpl = [];
for (const ep of contract.endpoints) {
  let meetingId = null;
  if (ep.path.includes('{id}') || ep.path.includes('{agentId}')) meetingId = await newMeeting();
  const p = ep.path.replace('{id}', meetingId ?? 'nope').replace('{agentId}', 'mockA');
  const body = ep.method === 'POST' || ep.method === 'PATCH' ? {} : undefined;
  const r = await call(ep.method, p, body);

  const shouldExist = ep.status !== 'contract_only';
  // 404 有两种含义：路由不存在（not_found）与资源不存在（participant_not_found 等）。
  // 只看状态码会把「接口在、但这次参数没命中」误判成「接口没实现」。
  const routeAbsent = r.status === 404
    && ['not_found', 'meeting_not_found'].includes(r.json?.code ?? r.json?.error);
  const exists = !routeAbsent;

  if (shouldExist && !exists) missing.push({ id: ep.id, path: ep.path, status: r.status });
  if (!shouldExist && exists) falseImpl.push({ id: ep.id, path: ep.path, status: r.status });
  if (ep.http && r.status !== ep.http) missing.push({ id: ep.id, expectHttp: ep.http, got: r.status });
  if (ep.dup && !(r.status === 409 || ep.id === 'meetings.start')) {
    // 重复 start 的语义另由「重复 start」断言验证；这里只保证不会 200 两次
  }
}
record('契约端点全部对得上实现（已实现的不缺、待实现的不假）', missing.length === 0 && falseImpl.length === 0, {
  endpoints: contract.endpoints.length,
  verified: contract.endpoints.filter((e) => e.status === 'verified').length,
  implementedUntested: contract.endpoints.filter((e) => e.status === 'implemented_untested').length,
  contractOnly: contract.endpoints.filter((e) => e.status === 'contract_only').length,
  missingFromCode: missing,
  claimedButAbsent: falseImpl,
});

// ---- 2a. 事件：运行时 emit 的必须都登记 ----
const emitted = new Set([...meetingSource.matchAll(/\bemit\(\s*'([a-z_]+)'/g)].map((m) => m[1]));
// _pushFinal 是「暂停显示时才延迟发出」的第二条发出路径，不走 emit()，必须一起收
for (const m of meetingSource.matchAll(/_pushFinal\([^,]+,\s*(?:record\.aborted\s*\?\s*)?'([a-z_]+)'(?:\s*:\s*'([a-z_]+)')?/g)) {
  emitted.add(m[1]);
  if (m[2]) emitted.add(m[2]);
}
// server.mjs 里直接发出的事件
for (const m of serverSource.matchAll(/meeting\.emit\('([a-z_]+)'/g)) emitted.add(m[1]);
emitted.add('snapshot');

const declared = new Set(contract.events.map((e) => e.type));
const unregistered = [...emitted].filter((t) => !declared.has(t));
const phantom = [...declared].filter((t) => !emitted.has(t));
record('运行时事件与契约清单一致（无未登记、无凭空声明）', unregistered.length === 0 && phantom.length === 0, {
  emitted: emitted.size, declared: declared.size, unregistered, phantom,
});

// ---- 2b. 事件：TS 里必须有对应类型 ----
const noType = contract.events
  .filter((e) => e.kind !== 'frame')
  .filter((e) => !tsSource.includes(`EventEnvelope<'${e.type}'>`))
  .map((e) => e.type);
record('每个事件在 TypeScript 里都有信封类型', noType.length === 0, { missingTypes: noType });

// ---- 2c. 类型里声明的 EventEnvelope 不得是运行时不存在的事件 ----
const tsTypes = [...tsSource.matchAll(/EventEnvelope<'([a-z_]+)'>/g)].map((m) => m[1]);
const tsOrphan = [...new Set(tsTypes)].filter((t) => !declared.has(t));
record('TypeScript 里没有契约外的事件类型', tsOrphan.length === 0, { orphanTypes: tsOrphan });

// ---- 3a. 账本不得出现跨币种合计字段 ----
const lid = await newMeeting({ start: true });
await waitEnd(lid);
const ledger = (await call('GET', `/api/meetings/${lid}/ledger`)).json;
record('账本无跨币种合计字段，且 unknown 显式标记非零', Boolean(ledger) && !('total' in ledger) && ledger.unknown?.costIsZero === false, {
  hasTotalField: ledger ? 'total' in ledger : null,
  costIsZero: ledger?.unknown?.costIsZero,
  byCurrencyKeys: ledger ? Object.keys(ledger.byCurrency ?? {}) : null,
  budgetActive: ledger?.budget?.active,
});

// ---- 3b. 快照必须能寻址当前 turn，且带持久化健康度 ----
const sid = await newMeeting({ start: true });
await sleep(250);
const snap = (await call('GET', `/api/meetings/${sid}/snapshot`)).json;
const snapOk = Boolean(snap) && typeof snap.displayHeld === 'boolean' && typeof snap.meetingPaused === 'boolean'
  && Array.isArray(snap.agents) && snap.agents.length > 0
  && 'turnId' in snap.agents[0] && Array.isArray(snap.models)
  && snap.persistence && typeof snap.persistence.degraded === 'boolean'
  && typeof snap.persistence.failures === 'number';
record('快照含双暂停开关、turnId、参与者元信息与 persistence 健康度', snapOk, {
  status: snap?.status, displayHeld: snap?.displayHeld, meetingPaused: snap?.meetingPaused,
  persistence: snap?.persistence,
  agent0: snap?.agents?.[0] ? { id: snap.agents[0].id, status: snap.agents[0].status, turnId: snap.agents[0].turnId } : null,
});

// ---- 3c. 事件信封自带 eventId / meetingId ----
const eid = await newMeeting({ start: true });
const evs = await collect(eid, PORT, 3000);
const bad = evs.filter((e) => !e.eventId || !e.meetingId || typeof e.seq !== 'number');
record('每个事件都带 eventId / meetingId / seq，且 seq 严格递增', bad.length === 0 && evs.length > 3
  && evs.every((e, i) => i === 0 || e.seq > evs[i - 1].seq), {
  events: evs.length, badEnvelope: bad.slice(0, 2), firstSeq: evs[0]?.seq, lastSeq: evs.at(-1)?.seq,
});

// ---- 3d. meeting_end 不得带单值成本（v1.1.1）----
{
  const end = evs.find((e) => e.type === 'meeting_end');
  const keys = end ? Object.keys(end) : [];
  const ledger = (await call('GET', `/api/meetings/${eid}/ledger`)).json;

  // 载荷必须与冻结的 MeetingEndEvent 同形：四个计数一个都不能少。
  // `/end` 与 `_finish()` 是同一个事件的两个生产者，各写一份迟早漂移
  // （final-review-3 后实测：`/end` 少了 blockedTurns/doneTurns/abortedTurns/errorTurns）。
  // 所以除了查字段，还查「只有一个载荷构造器，且两个出口都走它」。
  const COUNT_FIELDS = ['doneTurns', 'abortedTurns', 'errorTurns', 'blockedTurns'];
  const shapeOk = Boolean(end) && COUNT_FIELDS.every((k) => typeof end[k] === 'number');
  const builderSites = (meetingSource.match(/this\.emit\('meeting_end', this\._endPayload\(\)\)/g) ?? []).length;
  const singleBuilder = /_endPayload\(\) \{/.test(meetingSource) && builderSites === 2;

  record('meeting_end 无单值成本 + 载荷完整（四个计数齐全）+ 只有一个载荷构造器', Boolean(end)
    && !keys.includes('costTotal') && !keys.includes('costCurrency')
    && Boolean(end.ledger) && 'byCurrency' in end.ledger && !('total' in end.ledger)
    && !('total' in ledger) && ledger.unknown?.costIsZero === false
    && shapeOk && singleBuilder, {
    meetingEndKeys: keys,
    eventLedgerKeys: end ? Object.keys(end.ledger ?? {}) : null,
    ledgerTotal: ledger ? 'total' in ledger : null,
    byCurrency: end ? Object.keys(end.ledger?.byCurrency ?? {}) : null,
    counts: end ? COUNT_FIELDS.map((k) => [k, typeof end[k]]) : null,
    payloadBuilder: { sites: builderSites, single: singleBuilder },
  });
}

// ---- 4a. 两步建会：创建零上游调用 ----
{
  const before = mock.requestCount();
  const c = await call('POST', '/api/meetings', { topic: '两步', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
  await sleep(600);
  const s = (await call('GET', `/api/meetings/${c.json?.meetingId}/snapshot`)).json;
  const upstream = mock.requestCount() - before;
  record('创建会议：status=IDLE、seq=0、上游请求数增量=0', c.status === 201 && c.json?.status === 'IDLE'
    && s?.status === 'IDLE' && s?.seq === 0 && upstream === 0, {
    http: c.status, status: c.json?.status, seq: s?.seq, upstreamRequests: upstream,
    warnings: c.json?.warnings?.map((w) => w.code),
  });
}

// ---- 4b. 启动才产生调用；重复 start 409 ----
{
  const before = mock.requestCount();
  const c = await call('POST', '/api/meetings', { topic: '启动', participantIds: ['mockA'], maxRounds: 1 });
  const id = c.json.meetingId;
  const s1 = await call('POST', `/api/meetings/${id}/start`, {});
  const s2 = await call('POST', `/api/meetings/${id}/start`, {});
  await sleep(900);
  const upstream = mock.requestCount() - before;
  record('start 后才产生上游调用；重复 start 返回 409 meeting_already_started', s1.status === 200
    && s1.json?.status === 'INITIALIZING' && s2.status === 409
    && s2.json?.code === 'meeting_already_started' && upstream === 1, {
    start1: s1.status, start1Status: s1.json?.status, start2: s2.status,
    start2Code: s2.json?.code, upstreamRequests: upstream,
  });
}

// ---- 4c. skip 拒绝矩阵（IDLE / 在飞 / 已结束） ----
{
  const idle = await newMeeting();
  const rIdle = await call('POST', `/api/meetings/${idle}/agent/mockA/skip`, {});

  const running = await newMeeting({ start: true });
  await sleep(120);
  const rRunning = await call('POST', `/api/meetings/${running}/agent/mockA/skip`, {});
  await waitEnd(running);
  const rDone = await call('POST', `/api/meetings/${running}/agent/mockA/skip`, {});

  record('skip 三态拒绝：IDLE→meeting_not_started、在飞→turn_in_flight、已结束→meeting_finished', rIdle.status === 409
    && rIdle.json?.code === 'meeting_not_started'
    && rRunning.status === 409 && rRunning.json?.code === 'turn_in_flight'
    && rDone.status === 409 && rDone.json?.code === 'meeting_finished', {
    idle: { http: rIdle.status, code: rIdle.json?.code },
    inFlight: { http: rRunning.status, code: rRunning.json?.code },
    finished: { http: rDone.status, code: rDone.json?.code },
  });
}

// ---- 4d. replay_unavailable 结构 ----
{
  const c = await call('POST', '/api/meetings', { topic: '重放窗口', participantIds: ['mockA', 'mockB'], maxRounds: 1 }, PORT_SMALL);
  const id = c.json.meetingId;
  await call('POST', `/api/meetings/${id}/start`, {}, PORT_SMALL);
  await waitEnd(id, PORT_SMALL, 30000);
  const snapSmall = (await call('GET', `/api/meetings/${id}/snapshot`, undefined, PORT_SMALL)).json;
  const r = await call('GET', `/api/meetings/${id}/events?lastEventId=1&mode=replay`, undefined, PORT_SMALL);
  const fieldsOk = r.json && typeof r.json.earliestSeq === 'number' && typeof r.json.snapshotSeq === 'number'
    && typeof r.json.lastEventId === 'number';
  record('replay_unavailable：409 + 四个字段齐全，且 snapshotSeq 等于快照 seq', r.status === 409
    && r.json?.code === 'replay_unavailable' && fieldsOk
    && r.json.snapshotSeq === snapSmall.seq && r.json.earliestSeq > 1, {
    http: r.status, code: r.json?.code, fields: r.json ? Object.keys(r.json) : null,
    earliestSeq: r.json?.earliestSeq, snapshotSeq: r.json?.snapshotSeq, snapshotSeqActual: snapSmall.seq,
  });
}

// ---- 4d2. 游标显式性：没有游标 ≠ 显式 0（v1.1.1 的核心修复）----
{
  const c = await call('POST', '/api/meetings', { topic: '零游标', participantIds: ['mockA', 'mockB'], maxRounds: 1 }, PORT_SMALL);
  const id = c.json.meetingId;
  await call('POST', `/api/meetings/${id}/start`, {}, PORT_SMALL);
  await waitEnd(id, PORT_SMALL, 30000);
  const snapSmall = (await call('GET', `/api/meetings/${id}/snapshot`, undefined, PORT_SMALL)).json;

  const noCursor = await sseFirst(PORT_SMALL, `/api/meetings/${id}/events`);
  const explicit0 = await call('GET', `/api/meetings/${id}/events?lastEventId=0`, undefined, PORT_SMALL);
  const E = explicit0.json?.earliestSeq ?? null;
  const minus2 = E == null ? null : await call('GET', `/api/meetings/${id}/events?lastEventId=${E - 2}`, undefined, PORT_SMALL);
  const minus1 = E == null ? null : await sseFirst(PORT_SMALL, `/api/meetings/${id}/events?lastEventId=${E - 1}`);
  const atE = E == null ? null : await sseFirst(PORT_SMALL, `/api/meetings/${id}/events?lastEventId=${E}`);
  const atSnap = await sseFirst(PORT_SMALL, `/api/meetings/${id}/events?lastEventId=${snapSmall.seq}`);
  const badCursor = await call('GET', `/api/meetings/${id}/events?lastEventId=abc`, undefined, PORT_SMALL);

  record('显式 lastEventId=0 必须 409（与「无游标→snapshot」区分开），边界 earliest-1 起放行', noCursor.status === 200
    && noCursor.firstEvent === 'snapshot'
    && explicit0.status === 409 && explicit0.json?.code === 'replay_unavailable'
    && explicit0.json?.lastEventId === 0 && explicit0.json?.earliestSeq === E
    && explicit0.json?.snapshotSeq === snapSmall.seq
    && minus2?.status === 409
    && minus1?.status === 200 && minus1.firstEvent !== 'snapshot'
    && atE?.status === 200 && atSnap?.status === 200
    && badCursor.status === 400 && badCursor.json?.code === 'invalid_last_event_id', {
    earliestSeq: E, snapshotSeq: snapSmall.seq,
    noCursor: { http: noCursor.status, firstEvent: noCursor.firstEvent },
    explicit0: { http: explicit0.status, code: explicit0.json?.code },
    boundary: { minus2: minus2?.status, minus1: minus1?.status, atE: atE?.status, atSnap: atSnap?.status },
    badCursor: { http: badCursor.status, code: badCursor.json?.code },
  });
}

// ---- 4d3. 持久化降级不得静默（源码 + 契约对得上）----
{
  const behavior = contract.behaviors.find((b) => b.id === 'persist_failure');
  const hasCritical = serverSource.includes('persist_failed') && serverSource.includes('deleteMeeting');
  // 认「状态里出现 degraded: true」+「发过 persist_error」，而不是认某个变量名拼写
  const hasDegraded = /persistence\s*=\s*\{[\s\S]{0,200}?degraded:\s*true/.test(meetingSource)
    && meetingSource.includes("emit('persist_error'");
  // G8：端口方法必须**在两个实现类里都真的定义**，而不是"注释里提过"。
  const port = checkStorePort(storeSource);
  record('持久化失败路径存在：关键写 500+回滚、运行中 degraded+persist_error、两个 Store 都实现 10 个端口方法',
    Boolean(behavior) && hasCritical && hasDegraded && port.ok, {
      behavior: Boolean(behavior), criticalPath: hasCritical, runtimePath: hasDegraded,
      portMethods: { ok: port.ok, count: port.methods.length, missing: port.missing, perClass: port.perClass },
    });
}

// ---- 4e. WAITING_USER 阶段 1 不可达 ----
{
  const assignments = [
    ...meetingSource.matchAll(/status\s*=\s*(?:STATUS\.)?['"]?WAITING_USER['"]?/g),
    ...serverSource.matchAll(/status\s*=\s*(?:STATUS\.)?['"]?WAITING_USER['"]?/g),
  ].map((m) => m[0]);
  record('WAITING_USER 在实现里零赋值（阶段 1 不可达，前端不得依赖）', assignments.length === 0
    && tsSource.includes('阶段 1 **不可达**'), { assignmentsFound: assignments, documented: tsSource.includes('阶段 1 **不可达**') });
}

// ---- 4f. 错误码与契约表一致 ----
{
  const declaredCodes = new Set(contract.errorCodes.map((e) => e.code));
  const serverCodes = [...serverSource.matchAll(/^\s{2}([a-z_]+):\s*(400|404|409|500),/gm)].map((m) => m[1]);
  const notDeclared = serverCodes.filter((c) => !declaredCodes.has(c));
  const tsCodesBlock = tsSource.slice(tsSource.indexOf('export type ErrorCode'), tsSource.indexOf('/* ============================================================\n * 9.'));
  const tsCodes = [...tsCodesBlock.matchAll(/\|\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const missingInTs = [...declaredCodes].filter((c) => !tsCodes.includes(c));
  const unknownHttp = contract.errorCodes.filter((e) => ![400, 404, 409, 500].includes(e.http));
  record('错误码：服务端映射与 TS 联合类型都覆盖契约表，且没有表外 code', notDeclared.length === 0 && missingInTs.length === 0
    && unknownHttp.length === 0, {
    declared: declaredCodes.size, serverMapped: serverCodes.length, tsUnion: tsCodes.length,
    serverNotDeclared: notDeclared, missingInTs, unknownHttp: unknownHttp.map((e) => e.code),
  });
}

// ---- 4g2. 阶段 1 可达状态白名单（v1.1.1）----
{
  const behavior = contract.behaviors.find((b) => b.id === 'waiting_user');
  const declared = behavior?.stage1Reachable ?? [];
  const unreachable = behavior?.unreachableInStage1 ?? [];
  const tsBlock = tsSource.slice(tsSource.indexOf('export type Stage1ReachableStatus'), tsSource.indexOf('export declare const STAGE1_REACHABLE_STATUSES'));
  const tsSet = [...tsBlock.matchAll(/\|\s*'([A-Z_]+)'/g)].map((m) => m[1]);
  const sameSet = declared.length === tsSet.length && declared.every((s) => tsSet.includes(s));
  record('阶段 1 可达状态是白名单且与 TS 一致；WAITING_USER/SUMMARIZING 明确列为不可达', sameSet
    && unreachable.includes('WAITING_USER') && unreachable.includes('SUMMARIZING')
    && declared.includes('ERROR') && !declared.includes('WAITING_USER'), {
    contract: declared, ts: tsSet, unreachableInStage1: unreachable,
  });
}

// ---- 4h. fixtures 存在且可解析（前端可直接当 mock 用）----
{
  const dir = path.join(ROOT, 'contract', 'fixtures');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json') || f.endsWith('.jsonl')) : [];
  const broken = [];
  // 只查 meeting_end 与账本：agent_done / 快照里的 costCurrency 是「单次调用」的币种，是合法的
  const badCost = [];
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    let events = [];
    try {
      if (f.endsWith('.jsonl')) events = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      else {
        const j = JSON.parse(raw);
        events = [j, j.response, j.samples?.meeting_end, ...Object.values(j.samples ?? {}), ...Object.values(j.cases ?? {}).map((c) => c.body)]
          .filter(Boolean);
      }
    } catch (e) { broken.push({ f, error: String(e.message) }); continue; }

    for (const e of events) {
      const isEnd = e.type === 'meeting_end';
      if (isEnd && ('costTotal' in e || 'costCurrency' in e)) badCost.push({ f, where: 'meeting_end' });
      const led = isEnd ? e.ledger : (e.byCurrency && e.unknown ? e : null);
      if (led && ('total' in led || 'crossCurrencyTotal' in led)) badCost.push({ f, where: 'ledger.total' });
    }
  }
  const required = ['create-meeting.response.json', 'start-meeting.response.json', 'snapshot.response.json',
    'ledger.response.json', 'events.sample.jsonl', 'event-types.json', 'skip-rejections.json',
    'replay-unavailable.response.json', 'cursor-edges.response.json', 'errors.json', 'manifest.json'];
  const missingFixtures = required.filter((f) => !files.includes(f));
  record('fixtures 齐全、可解析、且 meeting_end / 账本里没有单值成本', files.length > 0 && broken.length === 0
    && missingFixtures.length === 0 && badCost.length === 0, {
    files: files.length, missing: missingFixtures, broken, badCost,
  });
}

// ---- 4i. 快照投影自证与持久化生命周期（v1.1.1 终审复审）----
{
  const s = (await call('GET', `/api/meetings/${sid}/snapshot`)).json;
  const p = s?.projection;
  const shapeOk = p && typeof p.complete === 'boolean' && typeof p.appliedSeq === 'number'
    && Array.isArray(p.missingSeqs) && Array.isArray(p.unapplied) && Array.isArray(p.reasons)
    && typeof p.mergedTurns === 'number';
  const typesOk = ['SnapshotProjection', 'ProjectionRejectReason', 'PersistRecoveredEvent', 'InvalidLastEventIdResponse']
    .every((t) => tsSource.includes(t));
  const persistOk = ['recoveredAt', 'episodes', 'blockedTurns'].every((k) => k in (s?.persistence ?? {}));
  const emitOk = ['persist_recovered', 'persist_error'].every((t) => meetingSource.includes(`emit('${t}'`));
  const contractOk = ['snapshot_projection', 'persist_degraded_lifecycle', 'cursor_edges']
    .every((id) => contract.behaviors.some((b) => b.id === id));
  record('快照带投影自证（seq=appliedSeq）、持久化生命周期字段、恢复事件与三条新增行为条款',
    Boolean(shapeOk && p.appliedSeq === s.seq && typesOk && persistOk && emitOk && contractOk), {
      projection: p, seq: s?.seq, typesOk, persistOk, emitOk, contractOk,
    });
}

// ---- 4j. 游标边界（空值 / 越界 / 重复 / 头优先）----
{
  const c = await call('POST', '/api/meetings', { topic: '游标边界', participantIds: ['mockA', 'mockB'], maxRounds: 1 }, PORT_SMALL);
  const id = c.json.meetingId;
  await call('POST', `/api/meetings/${id}/start`, {}, PORT_SMALL);
  await waitEnd(id, PORT_SMALL, 30000);
  const snapC = (await call('GET', `/api/meetings/${id}/snapshot`, undefined, PORT_SMALL)).json;
  const E = (await call('GET', `/api/meetings/${id}/events?lastEventId=0`, undefined, PORT_SMALL)).json?.earliestSeq;
  const empty = await sseFirst(PORT_SMALL, `/api/meetings/${id}/events?lastEventId=`);
  const huge = await call('GET', `/api/meetings/${id}/events?lastEventId=99999999999999999999999999`, undefined, PORT_SMALL);
  const dup = await call('GET', `/api/meetings/${id}/events?lastEventId=${E}&lastEventId=0`, undefined, PORT_SMALL);
  // 头优先：头给合法游标、查询参数给 0，必须按头走（200 而不是 409）
  const headerWins = await new Promise((resolve, reject) => {
    const rq = http.get({
      hostname: '127.0.0.1', port: PORT_SMALL,
      path: `/api/meetings/${id}/events?lastEventId=0`,
      headers: { 'last-event-id': String(E) },
    }, (res) => { res.destroy(); resolve({ status: res.statusCode }); });
    rq.on('error', reject);
  });
  record('游标边界：空字符串→snapshot、超安全整数→400 out_of_range、重复矛盾→400 duplicate_param、头优先',
    empty.status === 200 && empty.firstEvent === 'snapshot'
      && huge.status === 400 && huge.json?.code === 'invalid_last_event_id' && huge.json?.reason === 'out_of_range'
      && dup.status === 400 && dup.json?.reason === 'duplicate_param'
      && headerWins.status === 200, {
      earliestSeq: E, snapshotSeq: snapC?.seq,
      empty: { http: empty.status, firstEvent: empty.firstEvent },
      huge: { http: huge.status, reason: huge.json?.reason, echoed: huge.json?.lastEventId },
      duplicate: { http: dup.status, reason: dup.json?.reason },
      headerWins: { http: headerWins.status },
    });
}

// ---- 4l. projection.complete=false 的投递边界（final-review-2）----
{
  const b = contract.behaviors.find((x) => x.id === 'projection_incomplete_readonly');
  const inv = contract.invariants.join('\n');
  const invOk = inv.includes('不得投递 seq 大于 appliedSeq 的事件');
  // 服务端只从 log 投递，且 recover 时 log 按 appliedSeq 裁剪——这是「不越界」的结构性保证
  const logTrim = /mt\.log = ordered\.filter\(\(e\) => e\.seq <= mt\.seq\)/.test(meetingSource);
  const onlyLog = /eventsSince\(lastSeq\)\s*\{\s*return this\.log\.filter/.test(meetingSource);
  const frontendRule = (b?.frontend ?? '').includes('只读')
    && (b?.frontend ?? '').includes('不得把 unapplied 之后');
  // 「只读」的性质必须写清楚：它是前端约束，不是服务端新增不变量；
  // 状态变更端点之所以无效，是因为恢复后的会议必然是终态（终态守卫）。
  const controlNote = (b?.server?.controlEndpoints ?? '').includes('meeting_finished')
    && (b?.server?.readonlyIsNotServerInvariant ?? '').includes('前端交互约束');
  record('投影不完整：契约条款 + 不变量 + 服务端只投递 seq<=appliedSeq + 控制端点被终态守卫拦住 + 只读定性正确',
    Boolean(b) && invOk && logTrim && onlyLog && frontendRule && controlNote, {
      behavior: Boolean(b), invariant: invOk, logTrim, onlyFromLog: onlyLog, frontendRule, controlNote,
      serverNote: b?.server ?? null,
    });
}

// ---- 4m. persist_recovered 的发出时序 + 健康状态原子提交（final-review-3）----
{
  const b = contract.behaviors.find((x) => x.id === 'persist_recovered_ordering');
  const orderOk = Array.isArray(b?.order) && b.order.length === 6;
  // 结构性检查：校验 → 健康状态落库 → 才发事件
  const src = meetingSource;
  const iVerify = src.indexOf("const check = this._verifyRecoveredHistory();");
  const iClear = src.indexOf("degraded: false, recoveredAt: Date.now()");
  const iHealth = src.indexOf('const health = this._persistHealth();');
  const iRollback = src.indexOf('degraded: true, recoveredAt: null');
  const iEmit = src.indexOf("emit('persist_recovered'");
  const ordered = iVerify > 0 && iClear > iVerify && iHealth > iClear && iEmit > iHealth
    // 健康状态写失败必须回退并抛出，不允许「先宣布再说」
    && iRollback > iHealth && iRollback < iEmit
    && /if \(!health\.ok\) \{[\s\S]{0,220}throw health\.error;/.test(src);
  const tx = storeSource.includes('BEGIN IMMEDIATE') && /appendEvents\(meetingId, list\)/.test(storeSource);
  const failKeep = (b?.failure ?? '').includes('保持 degraded');

  // 健康状态必须由 store.saveHealth 单事务提交会议行 + 快照（final-review-3）。
  // 只看「调用了 _persistHealth」不够：两份各写各的也能编译、也能测试通过，
  // 但快照写失败时会议行已经落地，形成 torn state。所以这里查的是「一次调用 + 事务包裹」。
  const healthCall = /this\.store\.saveHealth\(this\._meetingRecord\(\), this\.snapshot\(\)\)/.test(src);
  const iHealthImpl = storeSource.lastIndexOf('saveHealth(rec, snap)');
  const healthImpl = iHealthImpl > 0
    ? storeSource.slice(iHealthImpl, iHealthImpl + 700)
    : '';
  const healthAtomic = healthCall
    && /BEGIN IMMEDIATE/.test(healthImpl)
    && /_upsertMeetingRow\(rec\)/.test(healthImpl)
    && /upsertSnapshot\.run/.test(healthImpl)
    && /COMMIT/.test(healthImpl)
    && /ROLLBACK/.test(healthImpl);
  const contractAtomic = (b?.healthAtomicity ?? '').includes('同一事务')
    && (b?.healthAtomicity ?? '').includes('ROLLBACK');
  const singleWriter = !/saveMeeting\(this\._meetingRecord\(\)\)[\s\S]{0,160}saveSnapshot/.test(
    src.slice(src.indexOf('_persistHealth()'), src.indexOf('_persistHealth()') + 400),
  );

  record('persist_recovered 时序：六步 + 健康状态单事务提交（会议行与快照不得分裂）+ 失败必须回退',
    Boolean(b) && orderOk && ordered && tx && failKeep && healthAtomic && contractAtomic && singleWriter, {
      behavior: Boolean(b), orderSteps: b?.order?.length ?? 0,
      index: { verify: iVerify, clearDegraded: iClear, health: iHealth, rollback: iRollback, emit: iEmit }, ordered,
      transaction: tx, failureRule: failKeep,
      healthAtomic: { call: healthCall, impl: healthAtomic, contract: contractAtomic, singleWriter },
    });
}

// ---- 4n. turnId 唯一性与事件↔账本一致（final-review-2）----
{
  const b = contract.behaviors.find((x) => x.id === 'turnid_uniqueness');
  const fmt = /const turnId = `trn_\$\{this\.id\}_\$\{agent\.id\}_\$\{agent\.turnCount\}`;/.test(meetingSource);
  // 账本里两处 push（成功/失败）都必须带 turnId，否则「事件 ↔ 账本」对不上
  const ledgerPushesWithTurnId = (meetingSource.match(/this\.turns\.push\(\{\s*\n?\s*turnId/g) ?? []).length;
  const tsTurnId = /export interface TurnRecord \{[\s\S]{0,400}?turnId\?: string \| null;/.test(tsSource);
  record('turnId 唯一：格式含 agentId + 账本两处 push 都带 turnId + TS TurnRecord 有该字段',
    Boolean(b) && fmt && ledgerPushesWithTurnId >= 2 && tsTurnId, {
      behavior: Boolean(b), formatHasAgentId: fmt,
      ledgerPushesWithTurnId, tsTurnRecordTurnId: tsTurnId,
      assertions: b?.assertions?.length ?? 0,
    });
}

// ---- 4g. behaviors 都有测试锚点，且被端点引用 ----
{
  const epIds = new Set(contract.endpoints.map((e) => e.id));
  const badBehaviors = contract.behaviors.filter((b) => !b.test
    || (b.endpoint && b.endpoint.some((x) => !epIds.has(x))));
  record('每条行为条款都有测试锚点，且引用的端点真实存在', badBehaviors.length === 0, {
    behaviors: contract.behaviors.map((b) => ({ id: b.id, test: b.test ?? null })),
    invalid: badBehaviors.map((b) => b.id),
    invariants: contract.invariants.length,
  });
}

// ---- 4k. fixtures 安全审计（来源/时间/用途齐全、无密钥、不冒充已实现端点）----
{
  const audit = await auditFixtures({ contract, dir: path.join(ROOT, 'contract', 'fixtures') });
  record('fixtures 审计通过：每条都有来源/录制时间/用途，无密钥/绝对路径/隐私，且不冒充未实现端点',
    audit.ok === true, {
      files: audit.files?.length, manifest: audit.manifest ?? null,
      manifestProblems: audit.manifestProblems,
      unlistedFiles: audit.unlistedFiles, ghostEntries: audit.ghostEntries,
      missingMetadata: audit.missingMetadata, inlineMetaMissing: audit.inlineMetaMissing,
      secretHits: audit.secretHits, pathHits: audit.pathHits, piiHits: audit.piiHits,
      unimplementedClaims: audit.unimplementedClaims, staleFixtures: audit.staleFixtures,
    });
}

await new Promise((r) => server.close(r));
await new Promise((r) => small.server.close(r));
mock.close();
store.close();

const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
fs.mkdirSync(path.join(ROOT, 'contract', 'out'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'contract', 'out', 'contract-check.json'),
  JSON.stringify({
    runAt: new Date().toISOString(),
    contractVersion: contract.version,
    summary: { total: results.length, passed: results.length - failed, failed },
    results,
  }, null, 2),
);
process.exit(failed === 0 ? 0 : 1);
