// v1.1.4 会后补总结。
// 覆盖：无 summary 的 COMPLETED 会议补生成、默认选未参会模型、显式复用参会模型、
//      会议不存在 404、未完成会议 400。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';
import { estimateInputTokens } from '../src/adapters.mjs';

const price = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const prices = { 'm-a': price, 'm-b': price, 'm-c': price };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, { summaryFinish = 'stop', env = {}, failCheckpoint = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-v114-'));
  const file = path.join(temp, 'meetings.db');
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const summary = body.messages[0].content.includes('圆桌会议总结者');
      const finish = summary ? summaryFinish : body.model === 'm-b' ? 'length' : 'stop';
      requests.push({ url: req.url, body, summary });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = JSON.stringify({
        choices: [{ delta: { content: '综合结论：采纳 A 的方案，首选方案 X。' }, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
      setTimeout(() => res.end(`data: ${frame}\n\ndata: [DONE]\n\n`), summary ? 80 : 0);
    });
  });
  const baseURL = await listen(upstream);
  const create = (settings = {}) => createServer({
    env: { ...env, ...settings, ROUNDTABLE_DB: file },
    models: [
      { id: 'a', name: '模型 A', vendor: 'V', model: 'm-a', kind: 'mock', providerType: 'mock', baseURL, billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32 },
      { id: 'b', name: '模型 B', vendor: 'V', model: 'm-b', kind: 'mock', providerType: 'mock', baseURL, billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32 },
      { id: 'c', name: '模型 C', vendor: 'V', model: 'm-c', kind: 'mock', providerType: 'mock', baseURL, billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 32 },
    ],
    priceTable: prices,
  });
  let service = create();
  if (failCheckpoint) service.store.saveCompletedSummary = () => { throw new Error('injected checkpoint failure'); };
  t.after(async () => {
    await service.close();
    const closed = new Promise((resolve) => upstream.close(resolve));
    upstream.closeAllConnections();
    await closed;
    for (const entry of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, entry));
    fs.rmdirSync(temp);
  });
  return {
    base: await listen(service.server), requests,
    async reopen(settings) {
      await service.close();
      service = create(settings);
      return listen(service.server);
    },
  };
}

async function call(base, pathname, options = {}) {
  const response = await fetch(base + pathname, options);
  return { status: response.status, body: await response.json() };
}

const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('v114: 默认选未参会模型并结算，仅发送一次且重启后账本与总结都可读', async (t) => {
  const { base, requests, reopen } = await fixture(t);
  const created = await call(base, '/api/meetings', post({
    topic: '选题讨论', maxRounds: 1, participantIds: ['a', 'b'],
    attachments: [{ kind: 'text', name: '证据.txt', mime: 'text/plain', size: 5, text: 'proof' }],
  }));
  assert.equal(created.status, 201);
  const id = created.body.meetingId;
  await call(base, `/api/meetings/${id}/start`, post({}));
  const deadline = Date.now() + 10_000;
  let snap;
  do {
    snap = (await call(base, `/api/meetings/${id}/snapshot`)).body;
    if (snap.status === 'COMPLETED' || snap.status === 'ERROR') break;
    await new Promise((resolve) => setTimeout(resolve, 80));
  } while (Date.now() < deadline);
  assert.equal(snap.status, 'COMPLETED');
  assert.equal(snap.summary, undefined, '建会未开启总结时快照不应有 summary');

  const seqBefore = snap.seq;
  const resultPath = `/api/meetings/${id}/summary`;
  const [result, duplicate] = await Promise.all([call(base, resultPath, post({})), call(base, resultPath, post({}))]);
  assert.equal(result.status, 200);
  assert.deepEqual(duplicate, result);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.summary.status, 'completed');
  assert.equal(result.body.summary.text.includes('综合结论'), true);
  assert.equal(result.body.summary.modelId, 'c', '默认应选未参会模型');
  assert.equal(result.body.reusedParticipant, false);

  const after = (await call(base, `/api/meetings/${id}/snapshot`)).body;
  assert.equal(after.summary.status, 'completed');
  assert.equal(after.summary.text.length > 0, true);
  assert.equal(after.seq, seqBefore, '补总结不应推进事件 seq');
  const sent = requests.filter((r) => r.summary);
  assert.equal(sent.length, 1);
  const context = JSON.parse(sent[0].body.messages.at(-1).content);
  assert.match(context.attachments, /proof/);
  assert.equal(context.evidence.find((entry) => entry.agentId === 'b').truncated, true);
  const ledger = (await call(base, `/api/meetings/${id}/ledger`)).body;
  const summaryTurn = ledger.turns.find((turn) => turn.turnId === result.body.summary.turnId);
  assert.equal(summaryTurn.usage.outputTokens, 10);
  assert.ok(Math.abs(summaryTurn.cost - 0.00003) < 1e-12);
  assert.equal(ledger.calls.c, 1);
  const restarted = await reopen();
  const persisted = (await call(restarted, `/api/meetings/${id}/snapshot`)).body;
  assert.equal(persisted.projection.complete, true);
  assert.deepEqual(persisted.summary, result.body.summary);
  assert.deepEqual((await call(restarted, `/api/meetings/${id}/ledger`)).body, ledger);
  assert.deepEqual(await call(restarted, resultPath, post({ modelId: 'a' })), result);
  assert.equal(requests.filter((r) => r.summary).length, 1);
});

test('v114: 显式复用参会模型；未完成会议 400；不存在 404', async (t) => {
  const { base } = await fixture(t);
  const created = await call(base, '/api/meetings', post({ topic: '复用总结', maxRounds: 1, participantIds: ['a', 'b'] }));
  const id = created.body.meetingId;
  await call(base, `/api/meetings/${id}/start`, post({}));
  const deadline = Date.now() + 10_000;
  let snap;
  do {
    snap = (await call(base, `/api/meetings/${id}/snapshot`)).body;
    if (snap.status === 'COMPLETED' || snap.status === 'ERROR') break;
    await new Promise((resolve) => setTimeout(resolve, 80));
  } while (Date.now() < deadline);

  const reused = await call(base, `/api/meetings/${id}/summary`, post({ modelId: 'a' }));
  assert.equal(reused.status, 200);
  assert.equal(reused.body.summary.modelId, 'a');
  assert.equal(reused.body.reusedParticipant, true);

  const idle = await call(base, '/api/meetings', post({ topic: '未开始', maxRounds: 1, participantIds: ['a'] }));
  const denied = await call(base, `/api/meetings/${idle.body.meetingId}/summary`, post({}));
  assert.equal(denied.status, 400);
  assert.equal(denied.body.code, 'invalid_request');

  const missing = await call(base, '/api/meetings/nope/summary', post({}));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'meeting_not_found');
});

async function completedDiscussion(base) {
  const created = await call(base, '/api/meetings', post({
    topic: '讨论与费用测试', maxRounds: 1, participantIds: ['a'], summaryModelId: null,
    attachments: [{ kind: 'text', name: '历史材料.txt', mime: 'text/plain', size: 5, text: 'proof' }],
  }));
  assert.equal(created.status, 201);
  const route = '/api/meetings/' + created.body.meetingId;
  assert.equal((await call(base, route + '/start', post({}))).status, 200);
  for (let attempt = 0; attempt < 125; attempt++) {
    if ((await call(base, route + '/snapshot')).body.status === 'COMPLETED') return route;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.fail('讨论未正常完成');
}

test('v114: 单次预算在实时和重启后都阻止会后总结出站', async (t) => {
  const { base, requests, reopen } = await fixture(t, { env: { REQUEST_BUDGET_PER_CALL: '0.003' } });
  const route = await completedDiscussion(base);
  const originalLedger = (await call(base, route + '/ledger')).body;
  const verifyBlocked = async (location) => {
    const denied = await call(location, route + '/summary', post({ modelId: 'a' }));
    assert.equal(denied.status, 400);
    assert.equal(denied.body.code, 'invalid_budget');
    assert.deepEqual((await call(location, route + '/ledger')).body, originalLedger);
  };
  await verifyBlocked(base);
  await verifyBlocked(await reopen());
  assert.equal(requests.filter(({ summary }) => summary).length, 0);
});

test('v114: 重启后的总额预留扣除原讨论的已知费用', async (t) => {
  const control = await fixture(t);
  const controlRoute = await completedDiscussion(control.base);
  const controlCold = await control.reopen();
  assert.equal((await call(controlCold, controlRoute + '/summary', post({ modelId: 'a' }))).status, 200);
  const { body } = control.requests.find((request) => request.summary);
  const reserve = (estimateInputTokens(body.messages) + 256 + 2 * body.max_tokens) / 1e6;

  const capped = await fixture(t);
  const route = await completedDiscussion(capped.base);
  const cold = await capped.reopen({ REQUEST_BUDGET_TOTAL: String(reserve + 0.00001) });
  const denied = await call(cold, route + '/summary', post({ modelId: 'a' }));
  assert.equal(denied.body.code, 'invalid_budget');
  assert.equal(capped.requests.filter((request) => request.summary).length, 0);
});

for (const [summaryFinish, message] of [['length', /长度上限/], ['content_filter', /内容过滤/]]) {
  test(`v114: ${summaryFinish} 保留部分总结和费用，并标注历史附件原件缺失`, async (t) => {
    const { base, requests, reopen } = await fixture(t, { summaryFinish });
    const route = await completedDiscussion(base);
    const cold = await reopen();
    const failed = await call(cold, route + '/summary', post({ modelId: 'a' }));
    assert.equal(failed.status, 502);
    assert.match(failed.body.message, message);
    const summary = (await call(cold, route + '/snapshot')).body.summary;
    assert.equal(summary.status, 'failed');
    assert.match(summary.text, /综合结论/);
    const [sent] = requests.filter((request) => request.summary);
    const context = JSON.parse(sent.body.messages.at(-1).content);
    assert.match(context.attachments, /历史材料.*正文未随会议恢复加载/);
    const restarted = await reopen();
    assert.deepEqual((await call(restarted, route + '/snapshot')).body.summary, summary);
    const ledger = (await call(restarted, route + '/ledger')).body;
    assert.ok(Math.abs(ledger.turns.find(({ turnId }) => turnId === summary.turnId).cost - 0.00003) < 1e-12);
    assert.equal((await call(restarted, route + '/summary', post({ modelId: 'c' }))).status, 502);
    assert.equal(requests.filter((request) => request.summary).length, 1);
  });
}

test('v114: 终态快照写失败后，重启按发送日志恢复总结与费用而不重发', async (t) => {
  const { base, requests, reopen } = await fixture(t, { failCheckpoint: true });
  const route = await completedDiscussion(base);
  assert.equal((await call(base, route + '/summary', post({ modelId: 'c' }))).status, 500);
  const cold = await reopen();
  const snapshot = (await call(cold, route + '/snapshot')).body;
  assert.equal(snapshot.projection.complete, true);
  assert.equal(snapshot.summary.status, 'completed');
  const ledger = (await call(cold, route + '/ledger')).body;
  assert.ok(Math.abs(ledger.turns.find(({ turnId }) => turnId === snapshot.summary.turnId).cost - 0.00003) < 1e-12);
  assert.equal((await call(cold, route + '/summary', post({}))).status, 200);
  assert.equal(requests.filter((request) => request.summary).length, 1);
});
