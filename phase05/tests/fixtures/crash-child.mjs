// 崩溃恢复试验的夹具：一个真的会被 SIGKILL 的服务器进程。
//
//   run   —— 起假上游 + 服务器，建会、启动、跑到一半直接 SIGKILL 自己
//   serve —— 用同一份 SQLite 文件重新起服务器，读出快照/账本/turns/事件后退出
//
// 父子进程必须共用同一套 participantId 与模型定义，否则 recover() 无法把会议行映射回模型。

import http from 'node:http';
import { startMock } from '../../src/mock-upstream.mjs';
import { createServer } from '../../src/server.mjs';

const [mode, dbFile, portStr, meetingIdArg] = process.argv.slice(2);
const port = Number(portStr);
const mock = mode === 'run' ? await startMock(port + 1000) : null;

const MODELS = [
  {
    id: 'cA', name: '崩-甲', vendor: 'Local', providerType: 'mock', channel: 'api',
    kind: 'mock', baseURL: mock?.url ?? 'http://127.0.0.1:1', model: 'mock-a', apiKeyEnv: null,
    billing: { currency: null, priceStatus: 'unknown', source: null },
  },
  {
    id: 'cB', name: '崩-乙', vendor: 'Local', providerType: 'mock', channel: 'api',
    kind: 'mock', baseURL: mock?.url ?? 'http://127.0.0.1:1', model: 'mock-b-slow', apiKeyEnv: null,
    billing: { currency: null, priceStatus: 'unknown', source: null },
  },
];

const env = { ROUNDTABLE_DB: dbFile };
const { server, store } = createServer({ env, models: MODELS, storeKind: 'sqlite' });
await new Promise((r) => server.listen(port, '127.0.0.1', r));

const call = (method, p, body) => new Promise((resolve, reject) => {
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
      try { resolve({ status: res.statusCode, body: JSON.parse(s || '{}') }); }
      catch { resolve({ status: res.statusCode, body: { raw: s } }); }
    });
  });
  rq.on('error', reject);
  if (payload) rq.write(payload);
  rq.end();
});

if (mode === 'run') {
  const c = await call('POST', '/api/meetings', { topic: '崩溃恢复试验', participantIds: ['cA', 'cB'], maxRounds: 1 });
  const id = c.body.meetingId;
  await call('POST', `/api/meetings/${id}/start`);
  console.log(`READY ${id}`);
  // 之后什么都不做：等父进程从外部 SIGKILL 掉自己。
  // 不在子进程里自杀是因为 Windows 上 process.kill(pid,'SIGKILL') 语义不稳，
  // 由父进程杀更接近「进程被运维/系统干掉」的真实场景，也不会走任何收尾代码。
  setInterval(() => {}, 1000);
} else {
  const id = meetingIdArg;
  const snap = (await call('GET', `/api/meetings/${id}/snapshot`)).body;
  const ledger = (await call('GET', `/api/meetings/${id}/ledger`)).body;
  const events = store.eventsSince(id, 0);
  const replay = {};
  const turnStartIds = [];
  for (const ev of events) {
    if (ev.type === 'agent_delta') replay[ev.agentId] = (replay[ev.agentId] ?? '') + ev.text;
    if (ev.type === 'turn_start') turnStartIds.push(ev.turnId);
  }
  // 重启后再次 start 必须被拒：崩溃恢复不能变成重复扣费
  const restart = await call('POST', `/api/meetings/${id}/start`);
  console.log(JSON.stringify({
    snapshot: snap,
    ledger,
    turns: store.loadTurns(id),
    replay: { ...replay, turnStartIds },
    maxEventSeq: events.length ? events[events.length - 1].seq : 0,
    eventCount: events.length,
    recordSeq: store.loadMeeting(id)?.seq ?? null,
    restart: { http: restart.status, code: restart.body?.code },
  }));
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  store.close();
}
