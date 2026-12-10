// v1.1.5：模型接入向导的厂商预设。
// 名单按各厂商官方文档核对到 2026-12-09；模型名与 Base URL 都可以改，最终以厂商控制台为准。
export type VendorPreset = {
  id: string;
  label: string;
  vendor: string;
  baseURL: string;
  apiKeyEnv: string;
  keyHint: string;
  models: string[];
  note?: string;
};

export const VENDOR_PRESETS: VendorPreset[] = [
  {
    id: 'deepseek', label: 'DeepSeek（深度求索）', vendor: 'DeepSeek',
    baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY',
    keyHint: 'sk-…（DeepSeek 控制台）',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    note: '官方 2026-12-09 名单：deepseek-flash（DeepSeek-V4.1-Flash-1017）与 deepseek-v4-pro（DeepSeek-V4-Pro-0813）；旧名 deepseek-chat / deepseek-reasoner 已于 2026-07-24 下线。',
  },
  {
    id: 'dashscope', label: '阿里云百炼（通义千问）', vendor: '阿里云',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY',
    keyHint: 'sk-…（百炼控制台）',
    models: ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus'],
    note: '官方 2026-12-09 推荐名单；百炼同时托管 deepseek-v4.1-flash-1017、glm-5.3、kimi-k3.1-pro 等第三方模型，可在“自定义输入…”里直接填。',
  },
  {
    id: 'openai', label: 'OpenAI', vendor: 'OpenAI',
    baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY',
    keyHint: 'sk-…（OpenAI Platform）',
    models: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    note: '官方 API 2026-12-09：GPT-6.2 Astra / Sol、GPT-6.1 Terra、GPT-6 Luna；Chat Completions 与 Responses 都可用。',
  },
  {
    id: 'anthropic', label: 'Anthropic Claude', vendor: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1/', apiKeyEnv: 'ANTHROPIC_API_KEY',
    keyHint: 'sk-ant-…（Claude Console）',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
    note: '官方 2026-12-09 名单。Claude 提供 OpenAI SDK 兼容层，Base URL 指到 Claude API 即可接入；生产环境建议改用原生 Messages API 或 OpenRouter。',
  },
  {
    id: 'gemini', label: 'Google Gemini', vendor: 'Google',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'GEMINI_API_KEY',
    keyHint: 'AIza…（Google AI Studio）',
    models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite'],
    note: '官方 2026-12-09：Gemini 3.8 Flash 为当前 GA；3.1 Pro 仍是 preview。旧 3.7 Flash 已弃用并自动路由到 3.8。',
  },
  {
    id: 'xai', label: 'xAI Grok', vendor: 'xAI',
    baseURL: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY',
    keyHint: 'xai-…（Grok Console）',
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
    note: '官方 2026-12-09：Grok 4.7 为当前旗舰（500K 上下文，文本+图片输入）；4.6 / 4.5 / 4.3 仍可用。',
  },
  {
    id: 'openrouter', label: 'OpenRouter（聚合网关）', vendor: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY',
    keyHint: 'sk-or-…（OpenRouter Keys）',
    models: ['anthropic/claude-opus-5', 'openai/gpt-6.1-terra', 'google/gemini-3.8-flash', 'openai/gpt-6.2-sol'],
    note: '聚合网关，一个 Key 可接 Claude、GPT、Gemini 等；模型 ID 以 OpenRouter 模型页为准。',
  },
  {
    id: 'moonshot', label: '月之暗面 Kimi', vendor: '月之暗面',
    baseURL: 'https://api.moonshot.cn/v1', apiKeyEnv: 'MOONSHOT_API_KEY',
    keyHint: 'sk-…（Moonshot 控制台）',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    note: '官方 2026-12-09：Kimi K3.1 Pro 与 K3.1 Pro Highspeed 为当前主力；K3 仍可用。',
  },
  {
    id: 'zhipu', label: '智谱 GLM', vendor: '智谱',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'ZHIPU_API_KEY',
    keyHint: '…（智谱开放平台）',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx'],
    note: '官方 2026-12-09：GLM-5.4 于 2026-12-02 API 上线（1M 上下文、原生多模态）；GLM-5.3 系列仍可用。',
  },
  {
    id: 'ark', label: '火山方舟（豆包）', vendor: '火山方舟',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3', apiKeyEnv: 'ARK_API_KEY',
    keyHint: '…（火山方舟控制台）',
    models: ['doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-turbo-260628', 'doubao-seed-evolving'],
    note: '官方 2026-12-09：Seed 2.1 系列与统一 ID doubao-seed-evolving；部分 2.0 型号即将下线。',
  },
  {
    id: 'custom', label: '自定义厂商 / 自建网关', vendor: '自定义',
    baseURL: '', apiKeyEnv: '',
    keyHint: '填你自己的 Key；留空则使用下方环境变量名',
    models: [],
    note: '适用于 Ollama、vLLM、OneAPI、New API 等 OpenAI 兼容网关。',
  },
];

export function presetById(id: string): VendorPreset {
  return VENDOR_PRESETS.find((item) => item.id === id) ?? VENDOR_PRESETS[0];
}
