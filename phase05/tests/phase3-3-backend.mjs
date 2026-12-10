import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.mjs';
import { MemoryStore, SqliteStore } from '../src/store.mjs';

const priceTable = { test: { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2, peakMultiplier: 1 } };
const usage = { prompt_tokens: 10, completion_tokens: 5 };
const text = (content) => ({ choices: [{ delta: { content } }] });
const finish = (finish_reason) => ({ choices: [{ delta: {}, finish_reason }] });
const trailer = (value = usage) => ({ choices: [], usage: value });
const anthropic = (event, data = {}) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const stop = anthropic('message_stop');
const anStart = anthropic('message_start', { message: { usage: { input_tokens: 10 } } });
const anText = anthropic('content_block_delta', { delta: { type: 'text_delta', text: 'kept' } });
const anUsage = anthropic('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
let wire;
const requests = [];
const upstream = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const model = JSON.parse(body);
  requests.push(model);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  await wire(req, res, model);
});
function frame(res, item) {
  res.write(typeof item === 'string' && item.startsWith('event:') ? item
    : `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`);
}
const returns = (...items) => async (_req, res) => {
  for (const item of items) frame(res, item);
  res.end();
};

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
const upstreamUrl = await listen(upstream);
const model = (id, kind = 'mock', overrides = {}) => ({
  id, name: id, model: 'test', providerType: 'mock', kind, baseURL: upstreamUrl, maxTokens: 16,
  billing: { currency: 'USD', priceStatus: 'verified' }, ...overrides,
});
async function api(base, route, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok, `${method} ${route}: ${response.status}`);
  return response.json();
}
async function until(fn) {
  for (let i = 0; i < 300; i++) {
    const result = await fn();
    if (result) return result;
    await wait(20);
  }
  throw new Error('waiting for production state');
}
async function start(base, participants, maxRounds = 1, budget) {
  const { meetingId } = await api(base, '/api/meetings', {
    topic: 'mock', participantIds: participants, maxRounds, budget,
  });
  await api(base, `/api/meetings/${meetingId}/start`, undefined, 'POST');
  return meetingId;
}
async function check(models, run, env = {}, storeKind = 'memory', store) {
  const service = createServer({ env, models, priceTable, storeKind, store });
  try {
    const base = await listen(service.server);
    return await run(base, service);
  } finally { await service.close(); }
}
async function completed(base, id) {
  const p = `/api/meetings/${id}`;
  return until(async () => {
    const ledger = await api(base, p + '/ledger');
    return ['COMPLETED', 'ERROR'].includes(ledger.status) && ledger;
  });
}
function stats(meeting, participant, baseline = 0) {
  const { local } = meeting.requestBudgets.forModel(participant).reconciliation();
  return {
    reserve: local.reserveAttempts, settle: local.entries.filter(e => !['reserved','released'].includes(e.status)).length,
    release: local.entries.filter(e => e.status === 'released').length, upstream: requests.length - baseline,
    denied: local.rejections, used: local.spent, reserved: local.reserved, unsettled: local.unsettled,
  };
}

try {
  for (const [id, kind, frames, status, errorCode, expectedUsage] of [
    ['S1', 'mock', [text('kept'), finish('stop'), trailer(), '[DONE]', '[DONE]'], 'done', null, 5],
    ['S2', 'mock', [text('kept'), finish('stop'), trailer(), finish('content_filter'), '[DONE]'], 'error', 'parse_error', 5],
    ['S3', 'mock', [text('kept'), finish('content_filter'), trailer(), finish('stop'), '[DONE]'], 'error', 'parse_error', 5],
    ['S4', 'mock', [text('kept'), finish('stop'), trailer(), '[DONE]', text('discard'), trailer({ prompt_tokens: 50, completion_tokens: 50 })], 'error', 'parse_error', 5],
    ['S5', 'anthropic', [anStart, anText, anUsage, stop, stop], 'done', null, 5],
    ['S6', 'anthropic', [anStart, anText, anUsage], 'error', 'network_error', 5],
    ['S7', 'anthropic', [anStart, anText, anUsage, '[DONE]'], 'error', 'parse_error', 5],
    ['S8', 'anthropic', [anStart, anText, anUsage, stop, anthropic('content_block_delta', { delta: { type: 'text_delta', text: 'discard' } })], 'error', 'parse_error', 5],
    ['S9', 'anthropic', [anStart, anText, anUsage, anthropic('message_delta'), stop], 'done', null, 5],
    ['S10','mock',[text('kept'), trailer(), {error:{code:'rate_limited'}}, finish('stop'), '[DONE]'], 'error','rate_limited',5],
    ['S11','mock',[text('kept'), trailer(), '[DONE]', {error:{code:'rate_limited'}}], 'error','parse_error',5],
    ['S13','anthropic',[anStart, anText, anUsage, stop, '[DONE]'], 'error','parse_error',5],
    ['S14','mock',[text('kept'), finish('stop'), trailer()], 'done',null,5],
  ]) {
    wire = returns(...frames);
    await check([model('a', kind)], async (base, service) => {
      const meetingId = await start(base, ['a']);
      const ledger = await completed(base, meetingId);
      const meeting = service.meetings.get(meetingId);
      const finals = meeting.log.filter(e => ['agent_done','agent_error','agent_aborted'].includes(e.type));
      assert.equal(finals.length, 1);
      assert.equal(ledger.turns.length, 1);
      assert.equal(ledger.turns[0].status, status);
      assert.equal(ledger.turns[0].error?.code ?? null, errorCode);
      assert.equal(ledger.turns[0].usage.outputTokens, expectedUsage);
      assert.equal(ledger.byCurrency.USD.knownCost, 0.000020);
      assert.equal(meeting.snapshot().agents[0].text, 'kept');
    });
    console.log('PASS', id, status, errorCode, expectedUsage);
  }
  wire = async (_req, res) => {
    frame(res, text('kept'));
    frame(res, trailer());
    frame(res, '[DONE]');
    await wait(25);
    res.destroy();
  };
  await check([model('a')], async (base) => {
    const ledger = await completed(base, await start(base, ['a']));
    assert.equal(ledger.turns[0].error.code, 'network_error');
    assert.equal(ledger.turns[0].usage.outputTokens, 5);
  });
  console.log('PASS S12 transport disconnected after marker');

  const participants = [model('a'), model('b')];
  wire = async (req, res) => { await wait(50); await returns(text('kept'), finish('stop'), trailer(), '[DONE]')(req,res); };
  await check(participants, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a','b']);
    await completed(base,id);
    const data = stats(service.meetings.get(id), participants[0], before);
    assert.deepEqual(data, {reserve:2, settle:1, release:0, upstream:1, denied:1, used:0.000020, reserved:0, unsettled:0});
    console.log('PASS B1 one-slot concurrency', JSON.stringify(data));
  }, { REQUEST_BUDGET_TOTAL:'0.0008' });

  await check(participants, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a','b']);
    await completed(base,id);
    const data = stats(service.meetings.get(id), participants[0], before);
    assert.deepEqual(data, {reserve:2, settle:0, release:0, upstream:0, denied:2, used:0, reserved:0, unsettled:0});
    console.log('PASS B2 simultaneous per-call denials', JSON.stringify(data));
  }, { REQUEST_BUDGET_PER_CALL:'0.000001' });

  await check(participants, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a','b'], 2);
    await completed(base,id);
    const data = stats(service.meetings.get(id), participants[0], before);
    assert.deepEqual(data, {reserve:4, settle:4, release:0, upstream:4, denied:0, used:0.000080, reserved:0, unsettled:0});
    console.log('PASS B3 repeated concurrent rounds', JSON.stringify(data));
  }, { REQUEST_BUDGET_TOTAL:'0.01' });

  wire = async (req,res) => {
    frame(res,text('kept')); frame(res,trailer());
    await wait(300);
    if (!res.destroyed) await returns(finish('stop'),'[DONE]')(req,res);
  };
  await check(participants, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a','b']);
    await until(() => requests.length === before + 2 && service.meetings.get(id).snapshot().agents.every(a=>a.text));
    await api(base,`/api/meetings/${id}/agent/a/stop`, undefined,'POST');
    const ledger = await completed(base,id);
    assert.deepEqual(ledger.turns.map(t=>t.status).sort(),['aborted','done']);
    const data = stats(service.meetings.get(id), participants[0], before);
    assert.deepEqual(data,{reserve:2,settle:2,release:0,upstream:2,denied:0,used:0.00004,reserved:0,unsettled:0});
    console.log('PASS B4 cancellation with observed usage', JSON.stringify(data));
  }, { REQUEST_BUDGET_TOTAL:'0.01' });

  wire = returns(text('kept'), '[DONE]');
  const unknown = model('b', 'mock', { model: 'unpriced', billing: { currency:'USD', priceStatus:'unknown' } });
  await check([participants[0], unknown], async (base, service) => {
    const before = requests.length;
    const id = await start(base,['a','b']);
    const ledger = await completed(base,id);
    const local=service.meetings.get(id).requestBudgets.forModel(participants[0]).reconciliation().local;
    const data=stats(service.meetings.get(id),participants[0],before);
    assert.equal(ledger.unknown.turns,2);
    assert.ok(ledger.turns.every(t=>t.cost===null));
    assert.equal(data.settle,2);
    assert.ok(data.used>0 && data.reserved===0);
    assert.equal(local.entries.find(e=>e.model==='unpriced').actualCost,null);
    console.log('PASS B5 unknown usage bounds and unknown price',JSON.stringify(data),JSON.stringify(local.entries.map(e=>e.settlementMode)));
  });

  const store = new MemoryStore();
  store.saveProviderTurn = () => { throw Error('injected storage failure before request'); };
  await check([participants[0]], async (base, service) => {
    const before = requests.length;
    const id = await start(base,['a']);
    await completed(base,id);
    const data=stats(service.meetings.get(id),participants[0],before);
    assert.deepEqual(data,{reserve:1,settle:0,release:1,upstream:0,denied:0,used:0,reserved:0,unsettled:0});
    console.log('PASS B6 pre-send failure releases',JSON.stringify(data));
  }, {}, 'memory', store);

  const realModels = ['a', 'b'].map((id) => model(id, 'openai-compatible', { providerType: 'api' }));
  wire = returns(text('kept'), finish('stop'), trailer(), '[DONE]');
  await check(realModels, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a', 'b'], 1, { amount: 0.0008, currency: 'USD' });
    await completed(base, id);
    const data = stats(service.meetings.get(id), realModels[0], before);
    assert.deepEqual(data, {reserve:2, settle:1, release:0, upstream:1, denied:1, used:0.00002, reserved:0, unsettled:0});
    assert.equal(requests.at(-1).max_tokens, 16);
    console.log('PASS B7 HTTP meeting budget gates Provider API path via loopback', JSON.stringify(data));
  });

  await check([realModels[0]], async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a']);
    const ledger = await completed(base, id);
    assert.equal(ledger.calls.a ?? 0, 0);
    const data = stats(service.meetings.get(id), realModels[0], before);
    assert.equal(data.upstream, 0);
    assert.equal(data.denied, 1);
    console.log('PASS B8 explicit budget rejects another currency', JSON.stringify(data));
  }, { REQUEST_BUDGET_TOTAL: '0.01', REQUEST_BUDGET_CURRENCY: 'CNY' });

  wire = async (req, res) => {
    await wait(50);
    await returns(text('kept'), finish('stop'), trailer({ prompt_tokens: 5000, completion_tokens: 3000 }), '[DONE]')(req, res);
  };
  await check(participants, async (base, service) => {
    const before = requests.length;
    const id = await start(base, ['a', 'b'], 2);
    const ledger = await completed(base, id);
    const budget = service.meetings.get(id).requestBudgets.forModel(participants[0]);
    const data = stats(service.meetings.get(id), participants[0], before);
    assert.deepEqual(data, {reserve:4, settle:2, release:0, upstream:2, denied:2, used:0.022, reserved:0, unsettled:0});
    assert.ok(budget.reconciliation().local.entries.every(entry => entry.overage > 0));
    assert.equal(ledger.byCurrency.USD.knownCost, 0.022);
    console.log('PASS B9 concurrent measured overruns block the next round', JSON.stringify(data));
  }, { REQUEST_BUDGET_TOTAL: '0.002' });

  const evidenceDir = fileURLToPath(new URL('../../reports/phase3-3-evidence/',import.meta.url));
  fs.mkdirSync(evidenceDir,{recursive:true});
  const databases = fs.mkdtempSync(path.join(evidenceDir,'sqlite-'));
  const childScript = new URL('./fixtures/phase3-3-crash-child.mjs',import.meta.url);
  for (const [id,boundary,withUsage] of [['R1','event',true],['R2','event',false],['R3','transaction',true]]) {
    wire = returns(text('kept'),finish('content_filter'),...(withUsage ? [trailer()] : []),'[DONE]');
    const filename=path.join(databases,id+'.db');
    const child=spawn(process.execPath,[fileURLToPath(childScript),filename,upstreamUrl,boundary],
      { stdio:['ignore','ignore','inherit','ipc'],env:{SystemRoot:process.env.SystemRoot} });
    const stopped=once(child,'exit');
    const messages=[];
    child.on('message',event=>messages.push(event));
    let meetingId;
    try {
      const ready=await until(()=>messages.find(e=>e.kind==='ready'));
      meetingId=await start('http://127.0.0.1:'+ready.port,['a']);
      await until(()=>messages.some(e=>e.kind===boundary));
    } finally { child.kill('SIGKILL'); }
    const [,signal]=await stopped;
    assert.equal(signal,'SIGKILL');
    let first;
    for(let i=0;i<2;i++){
      const repo=new SqliteStore(filename);
      if(i===0){
        assert.equal(repo.loadProviderTurns(meetingId)[0].terminal,boundary==='event');
        assert.equal(repo.loadLedger(meetingId).turns.length,0);
      }
      await check([model('a')],async(base)=>{
        const result=await api(base,`/api/meetings/${meetingId}/ledger`);
        assert.equal(result.turns.length,1);
        assert.equal(result.turns[0].status,boundary==='event'?'error':'aborted');
        assert.equal(result.calls.a,1);
        assert.equal(result.turns[0].cost,withUsage && boundary==='event' ? 0.00002 : null);
        assert.equal(result.unknown.turns,withUsage && boundary==='event' ? 0 : 1);
        if(result.unknown.turns)assert.equal(result.unknown.reasons.usage_missing,1);
        const data={id:result.turns[0].turnId,status:result.turns[0].status,
          usage:result.turns[0].usage,known:result.byCurrency.USD?.knownCost??null, unknown:result.unknown.turns,calls:result.calls.a};
        if(i===0)first=data;
        else assert.deepEqual(data,first);
      },{},'sqlite',repo);
    }
    console.log('PASS',id,boundary,'SIGKILL and two reopens',JSON.stringify(first));
  }
} finally {
  upstream.closeAllConnections();
  await new Promise((resolve)=>upstream.close(resolve));
}
