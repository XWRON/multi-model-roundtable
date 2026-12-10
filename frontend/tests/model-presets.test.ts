import { describe, expect, it } from 'vitest';
import { VENDOR_PRESETS, presetById } from '../src/model-presets';

describe('厂商模型预设（2026-12-09 官方名单）', () => {
  it('覆盖 11 个入口且每个厂商至少有一个可用模型', () => {
    expect(VENDOR_PRESETS).toHaveLength(11);
    for (const vendor of VENDOR_PRESETS.filter((item) => item.id !== 'custom')) {
      expect(vendor.models.length).toBeGreaterThan(0);
      expect(vendor.baseURL).toMatch(/^https:\/\//);
    }
  });

  it('主流厂商的新旗舰都在名单里，且没有重复模型', () => {
    const expected: Record<string, string> = {
      deepseek: 'deepseek-flash',
      dashscope: 'qwen4-max',
      openai: 'gpt-6.2-astra',
      anthropic: 'claude-opus-5-5',
      gemini: 'gemini-3.8-flash',
      xai: 'grok-4.7',
      moonshot: 'kimi-k3.1-pro',
      zhipu: 'glm-5.4',
      ark: 'doubao-seed-2-1-pro-260915',
    };
    for (const [id, model] of Object.entries(expected)) {
      const vendor = presetById(id);
      expect(vendor.models).toContain(model);
      expect(new Set(vendor.models).size).toBe(vendor.models.length);
    }
  });

  it('DeepSeek 不再出现已下线的旧模型名', () => {
    const models = presetById('deepseek').models;
    expect(models).not.toContain('deepseek-chat');
    expect(models).not.toContain('deepseek-reasoner');
  });
});
