// 终审复审 P1 · projection.complete=false 的服务端投递边界
//
// 复审要求确认：服务端 SSE 重连行为不会让客户端「越过无法应用的事件继续拼接正文」。
// 这里不靠文档承诺，而是构造一个真实的残缺投影（把某条 delta 的 agentId 改成不存在的 ghost），
// 然后像前端那样发起各种重连，逐帧检查服务端到底投递了什么：
//
//   I1 快照自证：complete=false、appliedSeq 停在坏事件前、unapplied/reasons 可读
//   I2 从 appliedSeq 续连：必须 0 帧（后续事件不得因「重连」被追投）
//   I3 全量重放：帧里最大 seq <= appliedSeq，拼出的正文 == 可信前缀（不多一个字）
//   I4 超前游标（客户端拿旧快照的 maxEventSeq）：200 + 0 帧，不 500、不伪造
//   I5 无游标首帧：snapshot，且与 /snapshot 的投影逐字一致
//   I6 源码防回归：恢复时 log 必须按 seq<=appliedSeq 裁剪
//
// 用法：node tests/v111-projection-incomplete.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8855;
const BASE_PORT = 8856;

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
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(s || 'null'); } catch { json = { raw: s }; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    rq.on('error', reject);
    if (payload) rq.write(payload);
    rq.end();
  });
}

/** 收一小段 SSE，按帧返回 {event, data}；心跳（`:` 开头）忽略 */
function sseFrames(port, p, ms = 300) {
  const frames = [];
  const rq = http.get({ hostname: '127.0.0.1', port, path: p, agent: false }, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const evLine = raw.split('\n').find((l) => l.startsWith('event:'));
        const dLine = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!dLine) continue;
        try {
          frames.push({
            event: evLine ? evLine.slice(6).trim() : null,
            data: JSON.parse(dLine.slice(5).trim()),
          });
        } catch { /* 心跳或非 JSON */ }
      }
    });
  });
  rq.on('error', () => {});
  return sleep(ms).then(() => { rq.destroy(); return frames; });
}

function withRaw(file, fn) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file);
  try { fn(db); } finally { db.close(); }
}

async function boot(dbFile, port, models) {
  const s = createServer({
    env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, ROUNDTABLE_DB: dbFile },
    models, storeKind: 'sqlite',
  });
  await new Promise((r) => s.server.listen(port, '127.0.0.1', r));
  return s;
}

async function waitEnd(port, id, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await api(port, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(40);
  }
  return null;
}

const textOf = (events, agentId, { maxSeq = Infinity } = {}) => events
  .filter((e) => e.type === 'agent_delta' && e.agentId === agentId && e.seq <= maxSeq)
  .map((e) => e.text)
  .join('');

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 900));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  const dir = path.join(ROOT, '.tmp', `v111-incomplete-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'ghost.db');
  const runPort = BASE_PORT;
  const readPort = BASE_PORT + 1;

  // ---- 先跑一场正常会议，然后把一条 delta 的 agentId 改成 ghost，制造「无法应用的事件」----
  const s1 = await boot(dbFile, runPort, models);
  const c = await api(runPort, 'POST', '/api/meetings', { topic: '不完整投影', participantIds: ['mockA'], maxRounds: 1 });
  const id = c.body.meetingId;
  await api(runPort, 'POST', `/api/meetings/${id}/start`);
  await waitEnd(runPort, id);
  const events = s1.store.eventsSince(id, 0);
  s1.server.closeAllConnections?.();
  await s1.close();

  const deltas = events.filter((e) => e.type === 'agent_delta');
  const victim = deltas[3];
  withRaw(dbFile, (raw) => {
    raw.prepare('UPDATE events SET payload = ? WHERE meeting_id = ? AND seq = ?')
      .run(JSON.stringify({ ...victim, agentId: 'ghost' }), id, victim.seq);
  });

  const s2 = await boot(dbFile, readPort, models);
  const snap = (await api(readPort, 'GET', `/api/meetings/${id}/snapshot`)).body;
  const maxEventSeq = events.at(-1).seq;
  const trusted = textOf(events, 'mockA', { maxSeq: victim.seq - 1 });

  /* ---------------------------------------------------------------- I1 */
  await test('I1 残缺投影自证：complete=false、appliedSeq=坏事件前一条、unapplied 指向该条', async () => {
    const p = snap.projection;
    return {
      pass: p?.complete === false
        && p.appliedSeq === victim.seq - 1
        && snap.seq === p.appliedSeq
        && p.unapplied?.length === 1
        && p.unapplied[0].seq === victim.seq
        && p.unapplied[0].reason === 'unknown_agent'
        && p.reasons.includes('unknown_agent'),
      status: snap.status, seq: snap.seq, ghostSeq: victim.seq, maxEventSeq,
      projection: p,
    };
  });

  /* ---------------------------------------------------------------- I2 */
  await test('I2 从 appliedSeq 续连：0 帧（后续事件不得因重连被追投）', async () => {
    const frames = await sseFrames(readPort, `/api/meetings/${id}/events?lastEventId=${snap.seq}`, 300);
    const evFrames = frames.filter((f) => f.data?.type);
    return {
      pass: frames.length === 0 && evFrames.length === 0,
      frames: frames.length, eventFrames: evFrames.length, requested: snap.seq,
    };
  });

  /* ---------------------------------------------------------------- I3 */
  await test('I3 全量重放：帧里最大 seq <= appliedSeq，拼出的正文 == 可信前缀', async () => {
    const frames = await sseFrames(readPort, `/api/meetings/${id}/events?lastEventId=1&mode=replay`, 320);
    const evFrames = frames.filter((f) => f.data?.type);
    const seqs = evFrames.map((f) => f.data.seq);
    const maxDelivered = seqs.length ? Math.max(...seqs) : 0;
    const text = evFrames
      .filter((f) => f.data.type === 'agent_delta' && f.data.agentId === 'mockA')
      .map((f) => f.data.text).join('');
    // 重放里出现了坏事件本身吗？服务端不得把 unapplied 那条当成正常事件发出来
    const ghostDelivered = evFrames.some((f) => f.data.agentId === 'ghost');
    return {
      pass: evFrames.length > 0
        && maxDelivered <= snap.projection.appliedSeq
        && seqs.every((s) => s <= snap.projection.appliedSeq)
        && text === trusted
        && ghostDelivered === false,
      appliedSeq: snap.projection.appliedSeq,
      delivered: evFrames.length, maxDelivered, ghostDelivered,
      textEqual: text === trusted, chars: text.length,
    };
  });

  /* ---------------------------------------------------------------- I4 */
  await test('I4 超前游标（客户端拿着旧 maxEventSeq）：200 + 0 帧，不 500、不伪造内容', async () => {
    const frames = await sseFrames(readPort, `/api/meetings/${id}/events?lastEventId=${maxEventSeq}`, 300);
    const evFrames = frames.filter((f) => f.data?.type);
    return {
      pass: frames.length === 0 && evFrames.length === 0,
      requested: maxEventSeq, frames: frames.length, eventFrames: evFrames.length,
    };
  });

  /* ---------------------------------------------------------------- I5 */
  await test('I5 无游标首帧：event=snapshot，投影与 /snapshot 逐字一致', async () => {
    const frames = await sseFrames(readPort, `/api/meetings/${id}/events`, 320);
    const first = frames[0];
    return {
      pass: first?.event === 'snapshot'
        && first.data?.meetingId === id
        && JSON.stringify(first.data?.projection) === JSON.stringify(snap.projection)
        && first.data?.seq === snap.seq,
      firstEvent: first?.event ?? null,
      sameProjection: JSON.stringify(first?.data?.projection) === JSON.stringify(snap.projection),
      projection: first?.data?.projection,
    };
  });

  /* ---------------------------------------------------------------- I6 */
  await test('I6 源码防回归：恢复时 log 必须按 seq<=appliedSeq 裁剪，投递只走 log', async () => {
    const src = fs.readFileSync(path.join(HERE, '..', 'src', 'meeting.mjs'), 'utf8');
    const trimmed = /mt\.log = ordered\.filter\(\(e\) => e\.seq <= mt\.seq\)/.test(src);
    // 事件投递只能从 log 取；不得出现「绕过 log 直接读库/读全量事件」的路径
    const eventsSinceBody = src.slice(src.indexOf('eventsSince(lastSeq)'), src.indexOf('eventsSince(lastSeq)') + 120);
    return {
      pass: trimmed && /this\.log\.filter/.test(eventsSinceBody),
      logTrimmed: trimmed,
      eventsSince: eventsSinceBody.split('\n')[0]?.trim(),
    };
  });

  /* ---------------------------------------------------------------- I7 */
  await test('I7 受损会议的状态变更端点全部无效（409）：不产生新事件、不改 seq/账本/正文', async () => {
    const before = {
      snap: (await api(readPort, 'GET', `/api/meetings/${id}/snapshot`)).body,
      ledger: JSON.stringify((await api(readPort, 'GET', `/api/meetings/${id}/ledger`)).body),
      eventCount: s2.store.eventsSince(id, 0).length,
      maxSeq: s2.store.eventsSince(id, 0).at(-1)?.seq ?? 0,
    };

    // 覆盖终审点名的全部状态变更端点（含确定性与幂等型）
    const calls = [
      ['POST', '/display/hold'],
      ['POST', '/display/release'],
      ['POST', '/meeting/pause'],
      ['POST', '/meeting/resume'],
      ['POST', '/agent/mockA/stop'],
      ['POST', '/agent/mockA/skip'],
      ['POST', '/interject', { text: '还能说话吗' }],
      ['POST', '/end'],
      ['POST', '/start'],                         // 已启动过：不得重新启动（否则等于重复扣费）
      ['POST', '/stop', { agentId: 'mockA' }],    // /stop 别名，与 /agent/{id}/stop 同实现
      ['POST', '/pause'],                         // legacy 路由，恒 409
    ];
    const got = [];
    for (const [method, suffix, body] of calls) {
      const r = await api(readPort, method, `/api/meetings/${id}${suffix}`, body ?? {});
      got.push({ path: suffix, http: r.status, code: r.status === 200 ? (r.body?.code ?? 'ok') : r.body?.code });
    }

    const after = {
      snap: (await api(readPort, 'GET', `/api/meetings/${id}/snapshot`)).body,
      ledger: JSON.stringify((await api(readPort, 'GET', `/api/meetings/${id}/ledger`)).body),
      eventCount: s2.store.eventsSince(id, 0).length,
      maxSeq: s2.store.eventsSince(id, 0).at(-1)?.seq ?? 0,
    };

    const blocked = got.filter((g) => g.http !== 200);
    // release 在「未冻结」时按设计返回 200 + already:true，必须是纯 no-op
    const releaseNoop = got.find((g) => g.path === '/display/release');
    const noMutation = after.eventCount === before.eventCount
      && after.maxSeq === before.maxSeq
      && after.ledger === before.ledger
      && JSON.stringify(after.snap.projection) === JSON.stringify(before.snap.projection)
      && after.snap.seq === before.snap.seq
      && after.snap.agents.every((a, i) => a.text === before.snap.agents[i].text);

    return {
      pass: blocked.length === calls.length - 1
        && blocked.every((g) => g.http === 409)
        && releaseNoop?.http === 200 && releaseNoop.code === 'display_not_held'
        && noMutation,
      calls: got,
      releaseIsNoop: releaseNoop,
      seq: { before: before.snap.seq, after: after.snap.seq },
      eventCount: { before: before.eventCount, after: after.eventCount },
      noMutation,
    };
  });

  /* ---------------------------------------------------------------- I8 */
  await test('I8 源码核对：所有状态变更端点都被终态守卫拦住（没有绕道入口）', async () => {
    const src = fs.readFileSync(path.join(HERE, '..', 'src', 'meeting.mjs'), 'utf8');
    // 六个会改状态的方法都必须先判 _finished()
    const mustGuard = ['holdDisplay', 'pauseMeeting', 'resumeMeeting', 'abortAgent', 'skip', 'interject', 'end'];
    const missing = mustGuard.filter((fn) => {
      const i = src.indexOf(`  ${fn}(`);
      const body = src.slice(i, i + 320);
      return i < 0 || !body.includes('_finished()');
    });
    // releaseDisplay 不要 _finished()（收尾时会内部调用它刷正文），但它必须在未冻结时早退
    const rel = src.indexOf('  releaseDisplay()');
    const relBody = src.slice(rel, rel + 260);
    const releaseEarlyExit = /if \(!this\.displayHeld\) return \{ ok: true, already: true/.test(relBody);
    // 恢复时必须把两个开关复位，否则「暂停中」的假象会成为可操作入口
    const resets = /mt\.displayHeld = false;\s*\n\s*mt\.meetingPaused = false;/.test(src);
    return {
      pass: missing.length === 0 && releaseEarlyExit && resets,
      guarded: mustGuard.filter((x) => !missing.includes(x)),
      missingGuard: missing,
      releaseEarlyExit,
      flagsResetOnRecover: resets,
    };
  });

  s2.server.closeAllConnections?.();
  await s2.close();

  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-incomplete.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-projection-incomplete',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0, results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-incomplete.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
