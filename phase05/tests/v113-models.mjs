// v1.1.3 模型增删 + 服务端会议列表。
// 覆盖：POST /api/participants（校验、落盘、去重）、DELETE（config 删除 / env 软停用、404）、
//      GET /api/meetings（分页、limit 校验、成本字段），以及重启后 disabled 仍生效。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-v113-'));
  const dbFile = path.join(temp, 'meetings.db');
  const modelsFile = path.join(temp, 'models.json');
  const services = [];
  t.after(async () => {
    for (const service of services.reverse()) await service.close();
    for (const entry of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, entry));
    fs.rmdirSync(temp);
  });
  return {
    modelsFile,
    async boot() {
      const service = createServer({
        env: {
          ROUNDTABLE_DB: dbFile,
          ROUNDTABLE_MODELS_FILE: modelsFile,
          MOCK_BASE_URL: 'http://127.0.0.1:9',
          ROUNDTABLE_TEST_KEY: 'test-only',
        },
        includeMock: true,
      });
      services.push(service);
      return { ...service, base: await listen(service.server) };
    },
  };
}

async function jsonFetch(base, pathname, options = {}) {
  const response = await fetch(base + pathname, options);
  return { status: response.status, body: await response.json() };
}

const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('v113: 添加模型 → 落盘 → 出现在列表；重复配置被拒绝', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot();
  const created = await jsonFetch(base, '/api/participants', post({
    name: '测试模型', vendor: '测试云', model: 'mock-cfg',
    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'ROUNDTABLE_TEST_KEY',
  }));
  assert.equal(created.status, 201);
  assert.match(created.body.id, /^cfg_/);
  assert.equal(created.body.source, 'config');
  assert.equal(created.body.configured, true);

  const saved = JSON.parse(fs.readFileSync(f.modelsFile, 'utf8'));
  assert.equal(saved.models.length, 1);
  assert.equal(saved.models[0].apiKeyEnv, 'ROUNDTABLE_TEST_KEY');
  assert.equal(JSON.stringify(saved).includes('test-only'), false, '明文 Key 绝不能落盘');

  const list = await jsonFetch(base, '/api/models');
  assert.equal(list.body.models.some((m) => m.id === created.body.id && m.source === 'config'), true);

  const duplicate = await jsonFetch(base, '/api/participants', post({
    name: '另一个名字', vendor: '测试云', model: 'mock-cfg',
    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'ROUNDTABLE_TEST_KEY',
  }));
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.body.code, 'invalid_request');
});

test('v113: 缺 apiKeyEnv / 明文 apiKey 被拒绝', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot();
  const noEnv = await jsonFetch(base, '/api/participants', post({
    name: 'X', vendor: 'Y', model: 'z', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-plain-text',
  }));
  assert.equal(noEnv.status, 400);
  assert.equal(noEnv.body.code, 'invalid_request');

  const badEnv = await jsonFetch(base, '/api/participants', post({
    name: 'X', vendor: 'Y', model: 'z', baseURL: 'not-a-url', apiKeyEnv: 'ROUNDTABLE_TEST_KEY',
  }));
  assert.equal(badEnv.status, 400);
});

test('v113: 删除 config 模型是真删除；env 模型是软停用且重启后仍隐藏', async (t) => {
  const f = fixture(t);
  const first = await f.boot();
  const created = await jsonFetch(first.base, '/api/participants', post({
    name: '待删模型', vendor: '测试云', model: 'mock-cfg-del',
    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'ROUNDTABLE_TEST_KEY',
  }));

  const removed = await jsonFetch(first.base, '/api/participants/' + created.body.id, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.softDeleted, true);
  assert.equal(JSON.parse(fs.readFileSync(f.modelsFile, 'utf8')).models.length, 0);

  const envRemoved = await jsonFetch(first.base, '/api/participants/mockA', { method: 'DELETE' });
  assert.equal(envRemoved.status, 200);
  const saved = JSON.parse(fs.readFileSync(f.modelsFile, 'utf8'));
  assert.equal(saved.disabled.includes('mockA'), true);

  const list = await jsonFetch(first.base, '/api/models');
  assert.equal(list.body.models.some((m) => m.id === 'mockA'), false);

  await first.close();
  const second = await f.boot();
  const afterRestart = await jsonFetch(second.base, '/api/models');
  assert.equal(afterRestart.body.models.some((m) => m.id === 'mockA'), false, '软停用必须持久化');
  assert.equal(afterRestart.body.models.some((m) => m.id === 'mockB'), true);

  const missing = await jsonFetch(second.base, '/api/participants/nope-404', { method: 'DELETE' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'participant_not_found');
});

test('v113: GET /api/meetings 分页与成本字段', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot();
  for (const topic of ['会议一', '会议二', '会议三']) {
    const created = await jsonFetch(base, '/api/meetings', post({ topic, maxRounds: 1, participantIds: ['mockA'] }));
    assert.equal(created.status, 201);
  }
  const page = await jsonFetch(base, '/api/meetings?limit=2');
  assert.equal(page.status, 200);
  assert.equal(page.body.items.length, 2);
  assert.equal(page.body.nextCursor, '2');
  const item = page.body.items[0];
  for (const key of ['meetingId', 'topic', 'status', 'createdAt', 'completedAt', 'participantCount', 'rounds']) {
    assert.equal(key in item, true, '缺少字段 ' + key);
  }
  assert.equal(typeof item.cost.byCurrency, 'object');
  assert.equal(typeof item.cost.unknownTurns, 'number');

  const invalid = await jsonFetch(base, '/api/meetings?limit=0');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'invalid_request');
});
