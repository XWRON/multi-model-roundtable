// v1.1.1 终审修订的验收（全部打真实 HTTP 服务器，不用内存对象"自证"）
//
// D  重放游标边界：无游标 / 显式 0 / earliest-2 / earliest-1 / earliest / snapshotSeq / 非法
// E  meeting_end 不得携带单值成本；跨币种会议只能分币种记账
// P  持久化故障：建会失败 500 且回滚、启动失败 500 且不产生上游调用、
//    运行中降级可见（不许静默）、进程 SIGKILL 后重启一致
//
// 用法：node tests/v111-final.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';
import { createStore } from '../src/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8825;
const PORT = 8826;
const PORT_TINY = 8827;
const PORT_FLAKY = 8828;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const t0 = Date.now();

function api(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const rq = http.request({
      hostname: '127.0.0.1', port, path: p, method,
      agent: false,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      // SSE 是长连接：拿到状态码/首帧就断开，不能等 end
      if (String(res.headers['content-type'] || '').includes('text/event-stream')) {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        setTimeout(() => { res.destroy(); }, 120).unref?.();
        res.on('close', () => {
          const frames = buf.split('\n\n').filter(Boolean);
          const first = frames[0] ?? '';
          const evLine = first.split('\n').find((l) => l.startsWith('event:'));
          resolve({
            status: res.statusCode, sse: true, frames: frames.length,
            firstEvent: evLine ? evLine.slice(6).trim() : null,
            firstData: (first.split('\n').find((l) => l.startsWith('data:')) ?? '').slice(5).trim(),
          });
        });
        return;
      }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(s || '{}'); } catch { j = { raw: s }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

/** 收满一段时间的事件（mode=replay 从 0 全量） */
function collect(port, meetingId, ms = 3000) {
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

async function waitFor(pred, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(30); }
  return false;
}

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 700));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e), stack: String(e.stack).split('\n').slice(0, 3) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

/** 可注入故障的仓储：包住真实实现，读操作照旧，写操作按开关抛错 */
function flaky(inner) {
  const st = { file: inner.file, broken: false, writes: 0, failed: [] };
  const WRITE = new Set(['claimStart', 'saveCheckpoint', 'saveMeeting', 'saveSnapshot', 'saveLedger', 'saveTurns', 'appendEvent', 'saveProviderTurn']);
  for (const k of ['meetingIds', 'claimStart', 'saveRecovery', 'saveCheckpoint', 'hasRecoveredStartClaim', 'saveMeeting', 'loadMeeting', 'hasMeeting', 'appendEvent', 'eventsSince', 'earliestSeq',
    'saveSnapshot', 'loadSnapshot', 'saveLedger', 'loadLedger', 'saveTurns', 'loadTurns', 'saveProviderTurn', 'loadProviderTurns', 'deleteMeeting', 'close']) {
    st[k] = (...a) => {
      if (WRITE.has(k)) {
        st.writes += 1;
        if (st.broken) {
          st.failed.push(k);
          throw new Error(`injected ${k} failure`);
        }
      }
      return inner[k](...a);
    };
  }
  return st;
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const env = { MOCK_BASE_URL: mock.url };
  const models = buildRegistry(env, { includeMock: true });
  const servers = [];
  const boot = async (port, opts = {}) => {
    const s = createServer({
      env: { ...env, ...(opts.env ?? {}) }, models: opts.models ?? models,
      priceTable: opts.priceTable, store: opts.store, storeKind: opts.storeKind ?? 'memory',
    });
    await new Promise((r) => s.server.listen(port, '127.0.0.1', r));
    servers.push(s);
    return s;
  };
  const kill = async (s) => { s.server.closeAllConnections?.(); await new Promise((r) => s.server.close(r)); };
  const started = async (port, body, opts) => {
    const c = await api(port, 'POST', '/api/meetings', body);
    if (!c.body?.meetingId) return { create: c.body, createStatus: c.status };
    const s = await api(port, 'POST', `/api/meetings/${c.body.meetingId}/start`);
    return { create: c.body, createStatus: c.status, start: s, meetingId: c.body.meetingId };
  };

  // 保留窗口很小的服务器：用来制造「确实发生过裁剪」的重放场景
  const tiny = createServer({
    env: { ...env, EVENT_LOG_LIMIT: '40', EVENT_LOG_TRIM: '25' }, models, storeKind: 'memory',
  });
  await new Promise((r) => tiny.server.listen(PORT_TINY, '127.0.0.1', r));

  /* ============================================================
   * D. 重放游标的零边界
   * ========================================================== */

  await test('D0 无游标：首帧是 snapshot，不是重放', async () => {
    const { meetingId } = await started(PORT_TINY, { topic: 'D0', participantIds: ['mockA'], maxRounds: 1 });
    await waitFor(async () => ['COMPLETED', 'ERROR'].includes((await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/snapshot`)).body.status));
    const r = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events`);
    let parsed = null;
    try { parsed = JSON.parse(r.firstData); } catch { /* ignore */ }
    return {
      pass: r.status === 200 && r.firstEvent === 'snapshot' && parsed?.seq >= 1,
      http: r.status, firstEvent: r.firstEvent, snapshotSeq: parsed?.seq ?? null,
    };
  });

  await test('D1–D5 显式游标矩阵：0 与 earliest-2 必须 409，earliest-1 起必须 200', async () => {
    const { meetingId } = await started(PORT_TINY, { topic: 'D1', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
    await waitFor(async () => ['COMPLETED', 'ERROR'].includes((await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/snapshot`)).body.status), 30000);
    const snap = (await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/snapshot`)).body;

    const r0 = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=0`);
    const E = r0.body?.earliestSeq ?? null;

    const rE2 = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=${E - 2}`);
    const rE1 = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=${E - 1}`);
    const rE = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=${E}`);
    const rSnap = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=${snap.seq}`);

    // 显式 0 必须被拒：这正是 v1.1 的漏洞（lastId > 0 让 0 直接绕过检查）
    const zeroRejected = r0.status === 409 && r0.body.code === 'replay_unavailable'
      && r0.body.lastEventId === 0 && r0.body.earliestSeq === E && r0.body.snapshotSeq === snap.seq;
    // 显式 0 与「无游标」必须产生不同结果：无游标给 snapshot，显式 0 给 409
    const noCursor = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events`);
    const distinct = noCursor.status === 200 && noCursor.firstEvent === 'snapshot';

    return {
      pass: zeroRejected && distinct
        && rE2.status === 409 && rE2.body.code === 'replay_unavailable'
        && rE1.status === 200 && rE1.sse && rE1.firstEvent !== 'snapshot'
        && rE.status === 200 && rSnap.status === 200,
      earliestSeq: E, snapshotSeq: snap.seq,
      // 要求里给的具体数字：E=26 时 24→409、25→200、50→200
      exactAsRequested: E === 26,
      requestedNumbers: E === 26 ? { 0: r0.status, 24: rE2.status, 25: rE1.status, 50: rSnap.status } : null,
      matrix: {
        'no-cursor': { http: noCursor.status, firstEvent: noCursor.firstEvent },
        0: { http: r0.status, code: r0.body?.code },
        [E - 2]: { http: rE2.status, code: rE2.body?.code },
        [E - 1]: { http: rE1.status },
        [E]: { http: rE.status },
        [snap.seq]: { http: rSnap.status },
      },
      fields: r0.body ? Object.keys(r0.body) : null,
    };
  });

  await test('D6 非法游标（abc / 负数 / 小数）→ 400 invalid_last_event_id，不得被当成 0', async () => {
    const { meetingId } = await started(PORT_TINY, { topic: 'D6', participantIds: ['mockA'], maxRounds: 1 });
    const bad = ['abc', '-1', '1.5'];
    const got = [];
    for (const v of bad) {
      const r = await api(PORT_TINY, 'GET', `/api/meetings/${meetingId}/events?lastEventId=${encodeURIComponent(v)}`);
      got.push({ v, http: r.status, code: r.body?.code });
    }
    return {
      pass: got.every((g) => g.http === 400 && g.code === 'invalid_last_event_id'),
      got,
    };
  });

  /* ============================================================
   * E. meeting_end 不得有单值成本
   * ========================================================== */

  await test('E1 跨币种会议：ledger 分币种记账，meeting_end 无 costTotal / costCurrency', async () => {
    // 两个都「价目已核验」的模型，币种不同 —— 只有这种会议才能暴露「单值合计」的歧义
    const priceTable = {
      'mock-a': { currency: 'USD', per: 1_000_000, inputMiss: 1, inputHit: 1, output: 1, source: 'test_fixture' },
      'mock-b-slow': { currency: 'CNY', per: 1_000_000, inputMiss: 7, inputHit: 7, output: 7, source: 'test_fixture' },
    };
    const dual = [
      {
        id: 'usdA', name: 'USD-甲', vendor: 'Local', providerType: 'mock', channel: 'api',
        kind: 'mock', baseURL: mock.url, model: 'mock-a', apiKeyEnv: null,
        billing: { currency: 'USD', priceStatus: 'verified', priceRef: 'test_fixture' },
      },
      {
        id: 'cnyB', name: 'CNY-乙', vendor: 'Local', providerType: 'mock', channel: 'api',
        kind: 'mock', baseURL: mock.url, model: 'mock-b-slow', apiKeyEnv: null,
        billing: { currency: 'CNY', priceStatus: 'verified', priceRef: 'test_fixture' },
      },
    ];
    const s = await boot(PORT, { models: dual, priceTable });
    const { meetingId } = await started(PORT, { topic: 'E1 跨币种', participantIds: ['usdA', 'cnyB'], maxRounds: 1 });
    await waitFor(async () => ['COMPLETED', 'ERROR'].includes((await api(PORT, 'GET', `/api/meetings/${meetingId}/snapshot`)).body.status), 30000);
    await sleep(150);

    const ledger = (await api(PORT, 'GET', `/api/meetings/${meetingId}/ledger`)).body;
    const events = await collect(PORT, meetingId, 1200);
    const end = events.find((e) => e.type === 'meeting_end');
    const endKeys = end ? Object.keys(end) : [];

    const hasBoth = Object.keys(ledger.byCurrency ?? {}).sort().join(',') === 'CNY,USD';
    const noTotal = !('total' in ledger) && !endKeys.includes('costTotal') && !endKeys.includes('costCurrency');
    // 账本也不能偷偷给出「各币种相加」的结果
    const byCur = ledger.byCurrency ?? {};
    const noSum = typeof ledger.total === 'undefined';

    await kill(s);
    return {
      pass: Boolean(end) && hasBoth && noTotal && noSum
        && byCur.USD.knownCost > 0 && byCur.CNY.knownCost > 0,
      currencies: Object.keys(byCur), USD: byCur.USD?.knownCost, CNY: byCur.CNY?.knownCost,
      meetingEndKeys: endKeys, ledgerHasTotal: 'total' in ledger,
      ledgerCodeZero: ledger.unknown?.costIsZero,
    };
  });

  await test('E2 源码与契约里也不再有 costTotal / costCurrency 这两个字段', async () => {
    // 只看代码，不看注释：注释里会解释「为什么删掉」，那是应该保留的
    const stripComments = (s) => s
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    const meetingSrc = stripComments(fs.readFileSync(path.join(HERE, '..', 'src', 'meeting.mjs'), 'utf8'));
    const tsSrc = stripComments(fs.readFileSync(path.join(HERE, '..', '..', 'contract', 'roundtable.types.ts'), 'utf8'));
    const cj = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'contract', 'contract.json'), 'utf8'));
    const endEvent = cj.events.find((e) => e.type === 'meeting_end');
    const hits = [];
    if (/costTotal\s*:/.test(meetingSrc)) hits.push('meeting.mjs(emit)');
    if (/costTotal\s*[?:]/.test(tsSrc)) hits.push('roundtable.types.ts');
    if ((endEvent?.payload ?? []).includes('costTotal')) hits.push('contract.json(costTotal)');
    if ((endEvent?.payload ?? []).includes('costCurrency')) hits.push('contract.json(costCurrency)');
    return {
      pass: hits.length === 0 && (endEvent?.payload ?? []).includes('ledger'),
      offenders: hits,
      meetingEndPayload: endEvent?.payload ?? null,
    };
  });

  /* ============================================================
   * P. 持久化故障
   * ========================================================== */

  await test('P1 建会写库失败 → 500 persist_failed + 回滚，不得留下会议 ID', async () => {
    const dir = path.join(ROOT, '.tmp', `v111-p1-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const inner = createStore({ kind: 'sqlite', file: path.join(dir, 'p1.db') });
    const store = flaky(inner);
    store.broken = true;                       // 第一次写就失败
    const s = await boot(PORT_FLAKY, { store, storeKind: 'sqlite' });

    const c = await api(PORT_FLAKY, 'POST', '/api/meetings', { topic: 'P1', participantIds: ['mockA'], maxRounds: 1 });
    const id = c.body?.meetingId ?? null;

    await kill(s);
    let leftover = null;
    try { leftover = inner.loadMeeting(id ?? 'x'); } catch { /* ignore */ }
    inner.close();
    fs.rmSync(dir, { recursive: true, force: true });

    return {
      // 失败时不得返回 meetingId：返回了就等于告诉前端「会议建好了」
      pass: c.status === 500 && c.body.code === 'persist_failed'
        && !id && store.failed.length > 0 && leftover == null,
      http: c.status, code: c.body?.code, bodyKeys: Object.keys(c.body ?? {}),
      failedWrites: store.failed.slice(0, 3),
      returnedMeetingId: id,
      rowLeftInDb: leftover != null,
    };
  });

  await test('P2 /start 写库失败 → 500 persist_failed，状态回 IDLE，且零上游调用', async () => {
    const dir = path.join(ROOT, '.tmp', `v111-p2-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const inner = createStore({ kind: 'sqlite', file: path.join(dir, 'p2.db') });
    const store = flaky(inner);
    const s = await boot(PORT_FLAKY + 1, { store, storeKind: 'sqlite' });

    const c = await api(PORT_FLAKY + 1, 'POST', '/api/meetings', { topic: 'P2', participantIds: ['mockA'], maxRounds: 1 });
    const id = c.body.meetingId;
    const before = mock.requestCount();
    store.broken = true;                       // 建会成功，启动这一步写库失败
    const st = await api(PORT_FLAKY + 1, 'POST', `/api/meetings/${id}/start`);
    await sleep(500);
    const snap = (await api(PORT_FLAKY + 1, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const upstream = mock.requestCount() - before;

    await kill(s);
    inner.close();
    fs.rmSync(dir, { recursive: true, force: true });

    return {
      pass: st.status === 500 && st.body.code === 'persist_failed'
        && snap.status === 'IDLE' && upstream === 0 && snap.persistence?.degraded === true,
      start: { http: st.status, code: st.body?.code },
      statusAfter: snap.status, upstreamRequests: upstream,
      degraded: snap.persistence?.degraded, lastError: snap.persistence?.lastError,
    };
  });

  await test('P3 运行中写库失败 → 快照显式 degraded + persist_error 事件，不静默', async () => {
    const dir = path.join(ROOT, '.tmp', `v111-p3-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'p3.db');
    const inner = createStore({ kind: 'sqlite', file });
    const store = flaky(inner);
    const s = await boot(PORT, { store, storeKind: 'sqlite' });

    const { meetingId } = await started(PORT, { topic: 'P3 降级', participantIds: ['mockB'], maxRounds: 1 });
    await sleep(90);                 // 让至少一条 delta 落库
    store.broken = true;             // 之后所有写都失败
    const ok = await waitFor(async () => ['COMPLETED', 'ERROR'].includes((await api(PORT, 'GET', `/api/meetings/${meetingId}/snapshot`)).body.status), 30000);
    const snap = (await api(PORT, 'GET', `/api/meetings/${meetingId}/snapshot`)).body;
    const ledger = (await api(PORT, 'GET', `/api/meetings/${meetingId}/ledger`)).body;
    const events = await collect(PORT, meetingId, 900);
    const persistErr = events.filter((e) => e.type === 'persist_error');

    // 库里落后于内存：这正是「degraded」要表达的事实
    const dbSnap = inner.loadSnapshot(meetingId);
    const dbEvents = inner.eventsSince(meetingId, 0);
    const dbMaxSeq = dbEvents.length ? dbEvents[dbEvents.length - 1].seq : 0;
    const consistent = (dbSnap?.seq ?? 0) <= dbMaxSeq;

    await kill(s);
    inner.close();
    fs.rmSync(dir, { recursive: true, force: true });

    return {
      pass: ok && snap.persistence?.degraded === true && snap.persistence?.failures > 0
        && persistErr.length === 1 && consistent
        && (dbSnap?.seq ?? 0) < snap.seq && ledger.unknown?.costIsZero === false,
      degraded: snap.persistence?.degraded, failures: snap.persistence?.failures,
      lastError: snap.persistence?.lastError,
      persistErrorEvents: persistErr.length,
      inMemorySeq: snap.seq, persistedSeq: dbSnap?.seq ?? null, persistedMaxEventSeq: dbMaxSeq,
      noPhantomPersistedState: consistent,
      finalStatus: snap.status,
    };
  });

  await test('P4 进程 SIGKILL 后重启：仓储可恢复、状态不倒退、不得允许再次 start', async () => {
    const dir = path.join(ROOT, '.tmp', `v111-p4-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'crash.db');
    const runPort = 8841;
    const servePort = 8842;

    const run = spawn(process.execPath, [path.join(HERE, 'fixtures', 'crash-child.mjs'), 'run', dbFile, String(runPort)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    run.stdout.setEncoding('utf8');
    run.stderr.setEncoding('utf8');
    run.stderr.on('data', (d) => { out += d; });
    const meetingId = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child A 超时：${out.slice(-400)}`)), 20000);
      let buf = '';
      run.stdout.on('data', (d) => {
        buf += d;
        const m = buf.match(/READY (\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      run.on('exit', () => { clearTimeout(timer); reject(new Error(`child A 提前退出：${out.slice(-400)}`)); });
    });
    // 外部 SIGKILL：不给进程任何 flush/close 的机会（这正是要测的场景）
    await sleep(200);
    run.kill('SIGKILL');
    const exit = await new Promise((r) => run.on('exit', (code, signal) => r({ code, signal })));

    // 用同一份数据库起新进程，只读验证
    const serve = spawn(process.execPath, [path.join(HERE, 'fixtures', 'crash-child.mjs'), 'serve', dbFile, String(servePort), meetingId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let sOut = '';
    let sErr = '';
    serve.stdout.setEncoding('utf8');
    serve.stderr.setEncoding('utf8');
    serve.stdout.on('data', (d) => { sOut += d; });
    serve.stderr.on('data', (d) => { sErr += d; });
    const served = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child B 超时：${sErr.slice(-400)}`)), 20000);
      serve.on('exit', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(sOut.trim().split('\n').filter((l) => l.startsWith('{')).pop())); }
        catch { reject(new Error(`child B 输出无法解析：${sOut.slice(0, 400)}`)); }
      });
    });

    // 重启后再次 /start 必须被拒（否则崩溃恢复＝重复扣费）
    const restarted = served?.restart ?? { http: null, code: null };
    fs.rmSync(dir, { recursive: true, force: true });

    const snap = served?.snapshot;
    const replay = served?.replay ?? {};
    // 恢复后的文本必须与事件流逐字相等：崩溃时快照可能落后，不能拿快照当真相
    const textExact = (snap?.agents ?? []).every((a) => (replay[a.id] ?? '') === a.text);
    const turns = served?.turns ?? [];
    const turnStartIds = replay.turnStartIds ?? [];
    // 终止方式必须是「非正常退出」（exit code 非 0，或 signal 为 SIGKILL）；
    // 不能是 code 0，那说明它自己收尾了，测的就不是崩溃恢复
    const killed = exit.signal === 'SIGKILL' || (exit.code !== 0);

    return {
      pass: killed && Boolean(snap) && snap.meetingId === meetingId
        && textExact && snap.seq === served?.maxEventSeq
        // 僵死会议必须显式收成 ERROR + process_restart，而不是继续显示 DISCUSSING
        && snap.status === 'ERROR' && snap.stop?.reason === 'process_restart'
        && snap.persistence?.degraded === false
        && turns.length <= turnStartIds.length
        && restarted.http === 409,
      killedBy: exit.signal ?? `code:${exit.code}`,
      recoveredStatus: snap?.status, stopReason: snap?.stop?.reason,
      seq: snap?.seq, persistedMaxSeq: served?.maxEventSeq, eventCount: served?.eventCount,
      projection: snap?.projection, persistence: snap?.persistence, recordSeq: served?.recordSeq,
      seqEqualsMaxEvent: snap?.seq === served?.maxEventSeq,
      agents: (snap?.agents ?? []).map((a) => ({ id: a.id, status: a.status, chars: a.text.length, replayed: (replay[a.id] ?? '').length })),
      textExact, turns: turns.length, turnStarts: turnStartIds.length,
      restartStart: restarted,
    };
  });

  /* ============================================================
   * W. 阶段 1 可达状态
   * ========================================================== */

  await test('W2 整场会议观察到的 status 全部落在阶段 1 白名单内，且不出现 WAITING_USER', async () => {
    const ALLOWED = ['IDLE', 'INITIALIZING', 'DISCUSSING', 'PAUSED', 'COMPLETED', 'ERROR'];
    const c = await api(PORT_TINY, 'POST', '/api/meetings', { topic: 'W2 状态', participantIds: ['mockA'], maxRounds: 2 });
    const id = c.body.meetingId;
    const seen = new Set([c.body.status]);
    await api(PORT_TINY, 'POST', `/api/meetings/${id}/start`);
    const deadline = Date.now() + 25000;
    let last = null;
    while (Date.now() < deadline) {
      const s = (await api(PORT_TINY, 'GET', `/api/meetings/${id}/snapshot`)).body;
      seen.add(s.status);
      if (s.status === 'COMPLETED' || s.status === 'ERROR') { last = s; break; }
      await sleep(30);
    }
    const unexpected = [...seen].filter((s) => !ALLOWED.includes(s));
    return {
      pass: Boolean(last) && unexpected.length === 0 && !seen.has('WAITING_USER') && !seen.has('SUMMARIZING'),
      observed: [...seen], unexpected, finalStatus: last?.status,
    };
  });

  /* ============================================================
   * 收尾
   * ========================================================== */
  for (const s of servers) { try { await kill(s); } catch { /* 已关闭 */ } }
  await kill(tiny);
  mock.close();

  const failed = results.filter((r) => !r.pass).length;
  const outDir = path.join(ROOT, 'test');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'v111-final.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-final',
    total: results.length,
    passed: results.length - failed,
    failed,
    tookMs: Date.now() - t0,
    results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-final.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
