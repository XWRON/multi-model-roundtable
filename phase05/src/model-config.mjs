// 模型配置持久化（v1.1.3）。
//
// 设计边界：
// - 只存模型元数据与「凭据环境变量名」（apiKeyEnv），绝不存明文 API Key。
// - 文件默认在数据目录下 models.json，与 roundtable.db 同级；可用 ROUNDTABLE_MODELS_FILE 覆盖。
// - `.env` 里已有的模型仍由 registry 生成；本文件只做两件事：
//   1) 追加用户新建的模型；2) 记录被停用的模型 id（disabled），实现界面删除。
// - 删除是软删除：历史会议不受影响，重新启用只需把 id 从 disabled 移除。

import fs from 'node:fs';
import path from 'node:path';

const EMPTY = { models: [], disabled: [] };

export function modelConfigPath(env = {}, databaseFile = null) {
  if (env.ROUNDTABLE_MODELS_FILE) return env.ROUNDTABLE_MODELS_FILE;
  if (databaseFile && databaseFile !== ':memory:') {
    return path.join(path.dirname(path.resolve(databaseFile)), 'models.json');
  }
  return null;
}

export function loadModelConfig(file) {
  if (!file || !fs.existsSync(file)) return { ...EMPTY };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      models: Array.isArray(raw.models) ? raw.models : [],
      disabled: Array.isArray(raw.disabled) ? raw.disabled.filter((id) => typeof id === 'string') : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

export function saveModelConfig(file, config) {
  if (!file) throw new Error('模型配置文件路径未设置');
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = JSON.stringify({
    models: config.models ?? [],
    disabled: [...new Set(config.disabled ?? [])],
  }, null, 2);
  fs.writeFileSync(temp, body, 'utf8');
  fs.renameSync(temp, file);
}

/**
 * 找到可写的服务端 .env：
 * 1) 显式 ROUNDTABLE_ENV_FILE；2) 正式库同级的上一级目录（phase05/.env）。
 * 找不到就返回 null：此时界面不允许直接填 Key，只能填环境变量名。
 */
export function envFilePath(env = {}, databaseFile = null) {
  if (env.ROUNDTABLE_ENV_FILE) return env.ROUNDTABLE_ENV_FILE;
  if (databaseFile && databaseFile !== ':memory:') {
    const candidate = path.join(path.dirname(path.dirname(path.resolve(databaseFile))), '.env');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 把一次性输入的 Key 追加到 .env，变量名由调用方生成。
 * models.json 只保存变量名，永不保存 Key 值；日志与响应也不回显。
 */
export function writeEnvSecret(envFile, varName, value) {
  if (!envFile) throw new Error('没有可写的 .env 文件');
  const current = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  const pattern = new RegExp(`^\\s*${varName}\\s*=`);
  const lines = current.split(/\r?\n/);
  const index = lines.findIndex((line) => pattern.test(line));
  const assignment = `${varName}=${value}`;
  if (index >= 0) {
    lines[index] = assignment;
    fs.writeFileSync(envFile, lines.join('\n'), 'utf8');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const base = current && !current.endsWith('\n') ? `${current}\n` : current;
  const prefix = base ? `${base}\n` : '';
  fs.writeFileSync(envFile, `${prefix}# 界面添加的模型凭据（${stamp}）\n${assignment}\n`, 'utf8');
}

/** 校验一条新建模型配置；返回 { ok, errors, value, apiKey }，不抛异常。 */
export function validateModelConfig(input, env = {}, { envFile = null } = {}) {
  const errors = [];
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const vendor = typeof input?.vendor === 'string' ? input.vendor.trim() : '';
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  const baseURL = typeof input?.baseURL === 'string' ? input.baseURL.trim() : '';
  const apiKeyEnv = typeof input?.apiKeyEnv === 'string' ? input.apiKeyEnv.trim() : '';
  const apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!name || name.length > 60) errors.push('name 须为 1 至 60 字符');
  if (!vendor || vendor.length > 40) errors.push('vendor 须为 1 至 40 字符');
  if (!model || model.length > 120) errors.push('model 须为 1 至 120 字符');
  if (baseURL && !/^https?:\/\//.test(baseURL)) errors.push('baseURL 须为 http(s) 地址');
  if (!baseURL) errors.push('baseURL 必填');
  if (apiKey) {
    if (apiKey.length < 8 || apiKey.length > 4000 || /\s/.test(apiKey)) {
      errors.push('apiKey 须为 8 至 4000 字符且不含空白');
    }
    if (!envFile) errors.push('服务端未找到可写的 .env 文件，无法保存 Key；请改用 apiKeyEnv');
  } else {
    if (apiKeyEnv && !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) errors.push('apiKeyEnv 须为大写环境变量名');
    if (apiKeyEnv && !env[apiKeyEnv]) errors.push(`环境变量 ${apiKeyEnv} 当前没有值`);
    if (!apiKeyEnv) errors.push('请填写 API Key，或填写已有的凭据环境变量名');
  }
  if (input?.maxTokens != null && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens <= 0)) {
    errors.push('maxTokens 须为正整数');
  }
  if (input?.thinking != null && !['enabled', 'disabled'].includes(input.thinking)) {
    errors.push('thinking 只能是 enabled / disabled');
  }
  return {
    ok: errors.length === 0, errors,
    value: { name, vendor, model, baseURL, apiKeyEnv, maxTokens: input?.maxTokens ?? null, thinking: input?.thinking ?? null },
    apiKey: apiKey || null,
  };
}
