import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';

const lowPrice = { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2 };
const prices = { a: lowPrice, b: lowPrice, c: lowPrice };
const fullAnswer = '有归属的原始发言。'.repeat(200);
const finishedSummary = [
  '## 核心综合结论', '## 各模型主要观点', '## 已形成的共识',
  '## 尚未解决的分歧', '## 证据、不确定性及缺失信息', '## 下一步行动建议',
].join('\n');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, reply = () => ({})) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-summary-'));
  const file = path.join(temp, 'meetings.db');
  const instances = [];
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const summary = body.messages[0].content.startsWith('你是圆桌会议总结者');
    const round = summary ? null : Number(body.messages[0].content.match(/第 (\d+) 轮/)?.[1]);
    const request = { model: body.model, messages: body.messages, summary, round };
    requests.push(request);
    const override = await reply(request);
    if (res.destroyed || override?.hold) return;
    const text = override?.text ?? (summary ? finishedSummary : '发言-' + body.model + '-' + round);
    const reason = override?.reason ?? 'stop';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"reasoning_content":"PRIVATE-REASONING"}}]}\n\n');
    const data = { choices: [{ delta: { content: text }, finish_reason: reason }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } };
    res.end('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n');
  });
  const baseURL = await listen(upstream);
  t.after(async () => {
    for (const service of instances.reverse()) await service.close();
    const closed = new Promise((resolve) => upstream.close(resolve));
    upstream.closeAllConnections();
    await closed;
    for (const entry of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, entry));
    fs.rmdirSync(temp);
  });
  return {
    requests,
    async boot({ env = {}, summaryMax = 32 } = {}) {
      const models = ['a', 'b', 'c'].map(id => ({
        id, name: '模型 ' + id.toUpperCase(), model: id, kind: 'mock', providerType: 'mock', baseURL,
        billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: id === 'c' ? summaryMax : 32,
      }));
      const service = createServer({ env: { ...env, ROUNDTABLE_DB: file }, models, priceTable: prices });
      instances.push(service);
      return { ...service, base: await listen(service.server) };
    },
  };
}

async function api(base, route, method = 'GET', body) {
  const response = await fetch(base + route, {
    method, signal: AbortSignal.timeout(5000), ...(body !== undefined ? {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : {}),
  });
  return { status: response.status, body: await response.json() };
}

async function create(base, options) {
  const created = await api(base, '/api/meetings', 'POST', {
    topic: '原始议题', participantIds: ['a', 'b'], maxRounds: 2, ...options,
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.participantIds, options.participantIds ?? ['a', 'b']);
  return '/api/meetings/' + created.body.meetingId;
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail('timed out waiting for meeting state');
}

async function terminal(base, route) {
  return until(async () => {
    const { body } = await api(base, route + '/snapshot');
    return ['COMPLETED', 'ERROR'].includes(body.status) && body;
  });
}

test('external summarizer gets complete attributed discussion and ledger evidence, then restores without re-dispatch', async (t) => {
  let openRound;
  const firstRound = new Promise(resolve => { openRound = resolve; });
  const rig = await fixture(t, async (req) => {
    if (req.round === 1) await firstRound;
    if (req.model === 'a' && req.round === 1) return { text: fullAnswer, reason: 'length' };
    if (req.model === 'b' && req.round === 2) return { text: '部分可见正文', reason: 'content_filter' };
    return {};
  });
  const original = await rig.boot();
  const route = await create(original.base, { summaryModelId: 'c' });
  assert.deepEqual(rig.requests, []);
  assert.equal((await api(original.base, route + '/snapshot')).body.summary.status, 'pending');
  assert.equal((await api(original.base, route + '/start', 'POST')).status, 200);
  await until(() => rig.requests.length === 2);
  assert.equal((await api(original.base, route + '/interject', 'POST', { text: '用户的独立追问', target: 'b' })).status, 200);
  openRound();
  const finished = await terminal(original.base, route);
  assert.equal(finished.status, 'COMPLETED');
  assert.deepEqual(finished.agents.map(agent => agent.id), ['a', 'b']);
  assert.equal(finished.summary.status, 'completed');
  assert.equal(finished.summary.modelId, 'c');
  assert.equal(finished.summary.text, finishedSummary);
  assert.equal(rig.requests.length, 6);
  const final = rig.requests.at(-1);
  assert.equal(final.model, 'c');
  assert.equal(final.summary, true);
  assert.equal(rig.requests.filter(r => r.summary).length, 1);
  const transcript = JSON.parse(final.messages[1].content);
  assert.equal(transcript.topic, '原始议题');
  assert.match(final.messages[0].content, /共识.*分歧.*缺失信息.*下一步/);
  assert.doesNotMatch(final.messages[1].content, /PRIVATE-REASONING/);
  const turns = transcript.evidence.filter(e => e.type === 'turn');
  assert.deepEqual(turns.map(e => e.round).sort(), [1, 1, 2, 2, 3]);
  assert.deepEqual(turns.find(e => e.agentId === 'a' && e.round === 1).text, fullAnswer);
  assert.equal(turns.find(e => e.agentId === 'a' && e.round === 1).truncated, true);
  const incomplete = turns.find(e => e.agentId === 'b' && e.round === 2);
  assert.equal(incomplete.status, 'error');
  assert.equal(incomplete.text, '部分可见正文');
  assert.match(incomplete.error.message, /过滤/);
  assert.deepEqual(transcript.evidence.find(e => e.type === 'user_message'),
    { type: 'user_message', text: '用户的独立追问', target: 'b' });

  const { body: ledger } = await api(original.base, route + '/ledger');
  assert.equal(ledger.turns.length, 6);
  const turn = ledger.turns.find(item => item.turnId === finished.summary.turnId);
  assert.equal(turn.cost, 0.00002);
  assert.equal(ledger.calls.c, 1);
  const events = original.store.eventsSince(finished.meetingId, 0);
  const start = events.find(event => event.purpose === 'summary');
  assert.equal(start.turnId, turn.turnId);
  assert.equal(events.filter(event => event.purpose === 'summary').length, 1);
  assert.equal(original.store.loadProviderTurns(finished.meetingId).filter(item => item.turnId === turn.turnId).length, 1);
  assert(events.some(event => event.type === 'agent_done' && event.turnId === turn.turnId));
  assert(!finished.agents.some(agent => agent.text.includes(finishedSummary)));
  await original.close();

  const reopened = await rig.boot();
  const restored = (await api(reopened.base, route + '/snapshot')).body;
  assert.deepEqual(restored.summary, finished.summary);
  assert.equal(restored.projection.complete, true);
  assert.deepEqual((await api(reopened.base, route + '/ledger')).body, ledger);
  const replay = await fetch(reopened.base + route + '/events', {
    headers: { 'Last-Event-ID': String(start.seq - 1) }, signal: AbortSignal.timeout(3000),
  });
  assert.equal(replay.status, 200);
  const reader = replay.body.getReader();
  const decoder = new TextDecoder();
  let replayed = '';
  try {
    while (!replayed.includes('event: meeting_end')) {
      const { value, done } = await reader.read();
      if (done) break;
      replayed += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
  assert.match(replayed, /"purpose":"summary"/);
  assert.match(replayed, /event: meeting_end/);
  assert.equal((await api(reopened.base, route + '/start', 'POST')).status, 409);
  assert.equal(rig.requests.length, 6);
  t.diagnostic('discussion requests=5, summary=1, summary cost USD 0.00002, requests after reopen=0');
});

test('explicit opt-out preserves both discussion rounds even with legacy synthesis configured', async (t) => {
  const rig = await fixture(t);
  const service = await rig.boot({ env: { ROUNDTABLE_SYNTHESIS_PARTICIPANT: 'a' } });
  const route = await create(service.base, { summaryModelId: null });
  await api(service.base, route + '/start', 'POST');
  assert.equal((await terminal(service.base, route)).summary, null);
  assert.equal(rig.requests.length, 4);
  assert(rig.requests.every(request => !request.summary));
});

test('ending during discussion cancels pending summary before it can send', async (t) => {
  const rig = await fixture(t, () => ({ hold: true }));
  const service = await rig.boot();
  const route = await create(service.base, { summaryModelId: 'c', participantIds: ['a'] });
  await api(service.base, route + '/start', 'POST');
  await until(() => rig.requests.length === 1);
  assert.equal((await api(service.base, route + '/end', 'POST')).status, 200);
  const result = await terminal(service.base, route);
  assert.equal(result.summary.status, 'cancelled');
  await service.close();
  assert.deepEqual(rig.requests.map(request => request.model), ['a']);
});

test('summary budget rejection leaves discussion readable and creates no summary Turn', async (t) => {
  const rig = await fixture(t);
  const service = await rig.boot({ env: { REQUEST_BUDGET_PER_CALL: '0.001' }, summaryMax: 4096 });
  const route = await create(service.base, { summaryModelId: 'c', participantIds: ['a'], maxRounds: 1 });
  await api(service.base, route + '/start', 'POST');
  const result = await terminal(service.base, route);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.summary.status, 'budget_blocked');
  assert.equal(result.summary.turnId, null);
  assert.equal(result.agents[0].text, '发言-a-1');
  assert.equal((await api(service.base, route + '/ledger')).body.turns.length, 1);
  assert.equal(rig.requests.length, 1);
  await service.close();
  const reopened = await rig.boot();
  assert.equal((await api(reopened.base, route + '/snapshot')).body.summary.status, 'budget_blocked');
  assert.equal(rig.requests.length, 1);
});

test('summary provider failure preserves discussion and any observed Usage', async (t) => {
  const rig = await fixture(t, req => req.summary ? { text: '', reason: 'content_filter' } : {});
  const service = await rig.boot();
  const route = await create(service.base, { summaryModelId: 'c', participantIds: ['a'], maxRounds: 1 });
  await api(service.base, route + '/start', 'POST');
  const result = await terminal(service.base, route);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.summary.status, 'failed');
  assert.equal(result.agents[0].text, '发言-a-1');
  const { turns } = (await api(service.base, route + '/ledger')).body;
  assert.equal(turns.find(turn => turn.turnId === result.summary.turnId).cost, 0.00002);
  assert.equal(rig.requests.length, 2);
});

test('ending an in-flight summary aborts it and never replays the request after shutdown', async (t) => {
  const rig = await fixture(t, req => ({ hold: req.summary }));
  const service = await rig.boot();
  const route = await create(service.base, { summaryModelId: 'c', participantIds: ['a'], maxRounds: 1 });
  await api(service.base, route + '/start', 'POST');
  await until(() => rig.requests.length === 2);
  assert.equal((await api(service.base, route + '/snapshot')).body.summary.status, 'running');
  await api(service.base, route + '/end', 'POST');
  await service.close();
  const reopened = await rig.boot();
  assert.equal((await api(reopened.base, route + '/snapshot')).body.summary.status, 'cancelled');
  const { turns } = (await api(reopened.base, route + '/ledger')).body;
  assert.equal(turns.length, 2);
  assert.equal(turns[1].cost, null);
  assert.equal(rig.requests.length, 2);
});