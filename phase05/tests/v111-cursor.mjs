// 终审复审 P3 · SSE 游标边界（真实服务器 + 真实保留窗口裁剪）
//
// 游标的五种形态必须给出**不同且可判定**的结果，不能靠 Number() 兜底成「从头重放」：
//   没有游标 / 空字符串      → 200 + 首帧 snapshot
//   显式 0                   → 409 replay_unavailable（窗口已裁剪时）
//   非法（abc / 负数 / 小数） → 400 invalid_last_event_id（reason 区分）
//   超安全整数               → 400 out_of_range（不得取整后当巨大游标）
//   重复且矛盾               → 400 duplicate_param（不替用户猜）
//
// 用法：node tests/v111-cursor.mjs

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock-upstream.mjs';
import { createServer } from '../src/server.mjs';
import { buildRegistry } from '../src/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOCK_PORT = 8865;
const PORT = 8866;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const t0 = Date.now();

/** 原始请求：能带任意 header，也能带重复查询参数（path 原样传） */
function raw(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ hostname: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
      const type = String(res.headers['content-type'] || '');
      if (type.includes('text/event-stream')) {
        let buf = '';
        let done = false;
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        const finish = () => {
          if (done) return;
          done = true;
          const frames = buf.split('\n\n').filter(Boolean);
          const dataFrames = frames.filter((f) => f.split('\n').some((l) => l.startsWith('data:')));
          const first = dataFrames[0] ?? '';
          const evLine = first.split('\n').find((l) => l.startsWith('event:'));
          const dataLine = first.split('\n').find((l) => l.startsWith('data:'));
          resolve({
            status: res.statusCode, sse: true,
            firstEvent: evLine ? evLine.slice(6).trim() : null,
            firstData: dataLine ? dataLine.slice(5).trim() : null,
            frames: dataFrames.length,
          });
        };
        // 不等 close：零事件的连接（游标比最新还大）在某些版本上 close 要等到下一次心跳
        const timer = setTimeout(() => { try { res.destroy(); } catch { /* 已关闭 */ } finish(); }, 180);
        res.on('close', finish);
        res.on('end', finish);
        return;
      }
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
    rq.end();
  });
}

const json = (port, method, p, body) => new Promise((resolve, reject) => {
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
      let j = null;
      try { j = JSON.parse(s || 'null'); } catch { j = { raw: s }; }
      resolve({ status: res.statusCode, body: j });
    });
  });
  rq.on('error', reject);
  if (payload) rq.write(payload);
  rq.end();
});

async function waitEnd(id, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = (await json(PORT, 'GET', `/api/meetings/${id}/snapshot`)).body;
    if (s?.status === 'COMPLETED' || s?.status === 'ERROR') return s;
    await sleep(50);
  }
  return null;
}

async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const pass = detail?.pass !== false;
    results.push({ name, pass, ms: Date.now() - started, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  (${Date.now() - started}ms)`);
    if (!pass) console.log('      ', JSON.stringify(detail).slice(0, 800));
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - started, detail: { error: String(e.message || e) } });
    console.log(`FAIL  ${name}  -> ${e.message}`);
  }
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  const models = buildRegistry({ MOCK_BASE_URL: mock.url }, { includeMock: true });
  // 保留窗口压到 40 条，确保「客户端落后」这一步一定会发生（不是靠假设）
  const { server, store } = createServer({
    env: { MOCK_BASE_URL: mock.url, EVENT_LOG_LIMIT: '40', EVENT_LOG_TRIM: '25' },
    models, storeKind: 'memory',
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  const c = await json(PORT, 'POST', '/api/meetings', { topic: '游标边界', participantIds: ['mockA', 'mockB'], maxRounds: 1 });
  const id = c.body.meetingId;
  await json(PORT, 'POST', `/api/meetings/${id}/start`);
  const snap = await waitEnd(id);

  const base = `/api/meetings/${id}/events`;
  const zero = await json(PORT, 'GET', `${base}?lastEventId=0`);
  const E = zero.body?.earliestSeq ?? null;
  const S = snap.seq;

  /* ---------------------------------------------------- 1. 空值 vs 显式 0 */
  await test('C1 没有游标 / 空字符串 / 全空白 → 200 + snapshot；显式 0 → 409', async () => {
    const noCursor = await raw(PORT, base);
    const emptyQuery = await raw(PORT, `${base}?lastEventId=`);
    const blankQuery = await raw(PORT, `${base}?lastEventId=%20%20`);
    const emptyHeader = await raw(PORT, base, { headers: { 'last-event-id': '' } });
    const explicitZero = zero;

    const snapshotFrame = (r) => {
      let parsed = null;
      try { parsed = JSON.parse(r.firstData ?? 'null'); } catch { /* ignore */ }
      return r.status === 200 && r.firstEvent === 'snapshot' && parsed?.seq === S;
    };
    return {
      pass: snapshotFrame(noCursor) && snapshotFrame(emptyQuery) && snapshotFrame(blankQuery) && snapshotFrame(emptyHeader)
        && explicitZero.status === 409 && explicitZero.body?.code === 'replay_unavailable',
      noCursor: { http: noCursor.status, firstEvent: noCursor.firstEvent },
      emptyQuery: { http: emptyQuery.status, firstEvent: emptyQuery.firstEvent },
      blankQuery: { http: blankQuery.status, firstEvent: blankQuery.firstEvent },
      emptyHeader: { http: emptyHeader.status, firstEvent: emptyHeader.firstEvent },
      explicitZero: { http: explicitZero.status, code: explicitZero.body?.code },
      earliestSeq: E, snapshotSeq: S,
    };
  });

  /* ---------------------------------------------------- 2. 窗口边界 */
  await test('C2 窗口边界：earliest-2 → 409，earliest-1 / earliest / snapshotSeq → 200', async () => {
    const minus2 = await json(PORT, 'GET', `${base}?lastEventId=${E - 2}`);
    const minus1 = await raw(PORT, `${base}?lastEventId=${E - 1}`);
    const atE = await raw(PORT, `${base}?lastEventId=${E}`);
    const atSnap = await raw(PORT, `${base}?lastEventId=${S}`);
    const ahead = await raw(PORT, `${base}?lastEventId=${S + 5000}`);
    return {
      pass: minus2.status === 409 && minus2.body?.code === 'replay_unavailable'
        && minus1.status === 200 && minus1.firstEvent !== 'snapshot'
        && atE.status === 200 && atSnap.status === 200
        // 游标比最新还大：安全整数，返回 200 空重放（不虚构事件，也不当 409）
        && ahead.status === 200 && ahead.frames === 0,
      earliestSeq: E, snapshotSeq: S,
      matrix: {
        [E - 2]: minus2.status, [E - 1]: minus1.status, [E]: atE.status, [S]: atSnap.status, [`${S}+5000`]: ahead.status,
      },
      aheadFrames: ahead.frames,
      // 任务书里的具体数字：E=26 时 24→409、25→200、50→200
      requestedNumbers: E === 26 ? { 0: zero.status, 24: minus2.status, 25: minus1.status, 50: atSnap.status } : null,
    };
  });

  /* ---------------------------------------------------- 3. 非法形态 */
  await test('C3 非法游标：abc / 负数 / 小数 / 加号 → 400，reason 可区分', async () => {
    const cases = [
      ['abc', 'not_integer'],
      ['1.5', 'not_integer'],
      ['+26', 'not_integer'],
      ['-1', 'negative'],
      ['1e3', 'not_integer'],
    ];
    const got = [];
    for (const [v, reason] of cases) {
      const r = await json(PORT, 'GET', `${base}?lastEventId=${encodeURIComponent(v)}`);
      got.push({ v, http: r.status, code: r.body?.code, reason: r.body?.reason, echoed: r.body?.lastEventId });
      got[got.length - 1].ok = r.status === 400 && r.body?.code === 'invalid_last_event_id'
        && r.body?.reason === reason && r.body?.lastEventId === v;
    }
    return { pass: got.every((g) => g.ok), got };
  });

  /* ---------------------------------------------------- 4. 超安全整数 */
  await test('C4 超出安全整数 → 400 out_of_range；安全上限本身仍可解析', async () => {
    const huge = '999999999999999999999999999999';       // 30 位
    const unsafe = '9007199254740992';                    // 2^53
    const maxSafe = '9007199254740991';                   // 2^53-1
    const rHuge = await json(PORT, 'GET', `${base}?lastEventId=${huge}`);
    const rUnsafe = await json(PORT, 'GET', `${base}?lastEventId=${unsafe}`);
    const rMax = await raw(PORT, `${base}?lastEventId=${maxSafe}`);
    return {
      pass: rHuge.status === 400 && rHuge.body?.reason === 'out_of_range'
        && rUnsafe.status === 400 && rUnsafe.body?.reason === 'out_of_range'
        // 2^53-1 是合法整数，只是「比最新还大」→ 200 空重放
        && rMax.status === 200 && rMax.frames === 0,
      huge: { value: huge, http: rHuge.status, reason: rHuge.body?.reason },
      unsafe: { value: unsafe, http: rUnsafe.status, reason: rUnsafe.body?.reason },
      maxSafe: { value: maxSafe, http: rMax.status, frames: rMax.frames },
    };
  });

  /* ---------------------------------------------------- 5. 重复参数 */
  await test('C5 重复且矛盾 → 400 duplicate_param；相同重复按一个处理；头优先', async () => {
    const dupDiff = await json(PORT, 'GET', `${base}?lastEventId=${E}&lastEventId=0`);
    const dupSame = await raw(PORT, `${base}?lastEventId=${E}&lastEventId=${E}`);
    // Node 会把多个 Last-Event-ID 头合并成 "E, 0"
    const mergedHeader = await raw(PORT, base, { headers: { 'last-event-id': `${E}, 0` } });
    // 头与查询参数同时给：头优先（有定义，不是歧义）
    const headerWins = await raw(PORT, `${base}?lastEventId=0`, { headers: { 'last-event-id': String(E) } });
    return {
      pass: dupDiff.status === 400 && dupDiff.body?.code === 'invalid_last_event_id'
        && dupDiff.body?.reason === 'duplicate_param'
        && dupSame.status === 200 && dupSame.firstEvent !== 'snapshot'
        && mergedHeader.status === 400 && mergedHeader.body?.reason === 'duplicate_param'
        && headerWins.status === 200 && headerWins.firstEvent !== 'snapshot',
      duplicateDifferent: { http: dupDiff.status, reason: dupDiff.body?.reason, echoed: dupDiff.body?.lastEventId },
      duplicateSame: { http: dupSame.status },
      mergedHeader: { http: mergedHeader.status, reason: mergedHeader.body?.reason },
      headerPrecedence: { http: headerWins.status, firstEvent: headerWins.firstEvent },
      earliestSeq: E,
    };
  });

  /* ---------------------------------------------------- 6. 409 之后的回落 */
  await test('C6 409 之后的官方回落：拉 snapshot 整屏重建，从 snapshot.seq 续连零重复', async () => {
    const rejected = await json(PORT, 'GET', `${base}?lastEventId=0`);
    const fresh = (await json(PORT, 'GET', `/api/meetings/${id}/snapshot`)).body;
    const resumed = await raw(PORT, `${base}?lastEventId=${fresh.seq}`);
    // 错误体必须能支撑前端做这个决定：四个字段齐全
    const body = rejected.body ?? {};
    const fieldsOk = ['code', 'message', 'lastEventId', 'earliestSeq', 'snapshotSeq'].every((k) => k in body);
    return {
      pass: rejected.status === 409 && fieldsOk && body.snapshotSeq === fresh.seq
        && resumed.status === 200 && resumed.frames === 0,
      http: rejected.status, fields: Object.keys(body),
      earliestSeq: body.earliestSeq, snapshotSeq: body.snapshotSeq, snapshotSeqActual: fresh.seq,
      eventsAfterResume: resumed.frames,
    };
  });

  /* ---------------------------------------------------- 7. 前后端理解一致 */
  await test('C7 错误码与契约表一致：invalid_last_event_id 的 4 个 reason 都被声明', async () => {
    const cj = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'contract', 'contract.json'), 'utf8'));
    const entry = cj.errorCodes.find((e) => e.code === 'invalid_last_event_id');
    const ts = fs.readFileSync(path.join(ROOT, '..', 'contract', 'roundtable.types.ts'), 'utf8');
    const declared = entry?.reasons ?? [];
    const want = ['not_integer', 'negative', 'out_of_range', 'duplicate_param'];
    return {
      pass: entry?.http === 400 && want.every((r) => declared.includes(r))
        && ts.includes('InvalidLastEventIdResponse') && ts.includes("'out_of_range'")
        && ts.includes('空字符串 / 全空白'),
      declaredReasons: declared, http: entry?.http,
      tsHasInterface: ts.includes('InvalidLastEventIdResponse'),
    };
  });

  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  mock.close();
  store.close();

  const failed = results.filter((r) => !r.pass).length;
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'test', 'v111-cursor.json'), JSON.stringify({
    runAt: new Date().toISOString(),
    suite: 'v111-cursor',
    total: results.length, passed: results.length - failed, failed,
    tookMs: Date.now() - t0,
    earliestSeq: E, snapshotSeq: S,
    results,
  }, null, 2));
  console.log(`\n${results.length - failed}/${results.length} 通过 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('摘要: test/v111-cursor.json');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
