// v1.1.5 模型接入向导：厂商 → 模型 → API Key。
// 覆盖：POST /api/participants 接受只写 apiKey，写入临时 .env；models.json / 响应不回显明文；
//      apiKeyEnv 旧路径仍可用；没有可写 .env 时明确拒绝。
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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-v115-'));
  const dbFile = path.join(temp, 'meetings.db');
  const modelsFile = path.join(temp, 'models.json');
  const envFile = path.join(temp, '.env');
  fs.writeFileSync(envFile, 'EXISTING_KEY=existing-value\n', 'utf8');
  const services = [];
  t.after(async () => {
    for (const service of services.reverse()) await service.close();
    for (const entry of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, entry));
    fs.rmdirSync(temp);
  });
  return {
    modelsFile, envFile,
    async boot(extraEnv = {}) {
      const service = createServer({
        env: {
          ROUNDTABLE_DB: dbFile,
          ROUNDTABLE_MODELS_FILE: modelsFile,
          MOCK_BASE_URL: 'http://127.0.0.1:9',
          ...extraEnv,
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

test('v115: 只写 apiKey 写入 .env，models.json 与响应都不含明文', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot({ ROUNDTABLE_ENV_FILE: f.envFile, EXISTING_KEY: 'existing-value' });
  const secret = 'sk-test-1234567890abcdef';
  const created = await jsonFetch(base, '/api/participants', post({
    name: 'DeepSeek-flash', vendor: 'DeepSeek', model: 'deepseek-flash',
    baseURL: 'https://api.deepseek.com', apiKey: secret,
  }));
  assert.equal(created.status, 201);
  assert.equal(created.body.configured, true);
  assert.equal(JSON.stringify(created.body).includes(secret), false, '响应不得回显 Key');

  const saved = fs.readFileSync(f.modelsFile, 'utf8');
  assert.equal(saved.includes(secret), false, 'models.json 绝不能落 Key 明文');
  assert.match(saved, /RT_CFG_[A-Z0-9]+_KEY/, 'models.json 只保存变量名');

  const envText = fs.readFileSync(f.envFile, 'utf8');
  assert.equal(envText.includes(secret), true, 'Key 必须写入 .env');
  assert.match(envText, /RT_CFG_[A-Z0-9]+_KEY=sk-test-1234567890abcdef/);

  const list = await jsonFetch(base, '/api/models');
  assert.equal(JSON.stringify(list.body).includes(secret), false, 'GET /api/models 不得回显 Key');
  assert.equal(list.body.models.some((m) => m.id === created.body.id && m.configured === true), true);
});

test('v115: 旧 apiKeyEnv 路径仍可用；没有 apiKey 且无环境变量时拒绝', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot({ ROUNDTABLE_ENV_FILE: f.envFile, EXISTING_KEY: 'existing-value' });
  const viaEnv = await jsonFetch(base, '/api/participants', post({
    name: '旧路径', vendor: '测试云', model: 'env-model',
    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'EXISTING_KEY',
  }));
  assert.equal(viaEnv.status, 201);
  assert.equal(viaEnv.body.configured, true);

  const noKey = await jsonFetch(base, '/api/participants', post({
    name: '缺 Key', vendor: '测试云', model: 'no-key',
    baseURL: 'http://127.0.0.1:9/v1',
  }));
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, 'invalid_request');

  const badKey = await jsonFetch(base, '/api/participants', post({
    name: '坏 Key', vendor: '测试云', model: 'bad-key',
    baseURL: 'http://127.0.0.1:9/v1', apiKey: 'has space',
  }));
  assert.equal(badKey.status, 400);
});

test('v115: 服务端没有可写 .env 时明确拒绝 apiKey', async (t) => {
  const f = fixture(t);
  const { base } = await f.boot();
  const created = await jsonFetch(base, '/api/participants', post({
    name: '无 env', vendor: '测试云', model: 'no-env',
    baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-1234567890abcdef',
  }));
  assert.equal(created.status, 400);
  assert.equal(created.body.code, 'invalid_request');
  assert.equal(Array.isArray(created.body.errors), true);
  assert.match(created.body.errors.join('；'), /\.env/);
});
