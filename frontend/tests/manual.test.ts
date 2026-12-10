import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DiscussionText } from '../src/components/DiscussionText';
import { MANUAL_PLATFORMS } from '../src/components/ManualPage';

it('发言支持代码块、表格，其他标记不创建标签或网络资源', () => {
  const text = ['~~~text', '代码', '~~~', '| 项目 | 值 |', '| --- | --- |', '| 模型 | 1 |',
    '<em>纯文本</em>', '![示意](https://example.com/image.png)'].join('\n');
  const html = renderToStaticMarkup(createElement(DiscussionText, { text }));
  expect(html).toContain('<code>代码</code>');
  expect(html).toContain('<td>模型</td>');
  expect(html).toContain('&lt;em&gt;纯文本&lt;/em&gt;');
  expect(html).not.toContain('<img');
});

it('Manual Web 覆盖 11 家厂商，且每家都有官方网页与当前模型', () => {
  expect(MANUAL_PLATFORMS).toHaveLength(11);
  for (const platform of MANUAL_PLATFORMS) {
    expect(platform.url).toMatch(/^https:\/\//);
    expect(platform.model.length).toBeGreaterThan(0);
    expect(platform.vendor.length).toBeGreaterThan(0);
    expect(['海外', '国内']).toContain(platform.region);
  }
  const models = MANUAL_PLATFORMS.map((platform) => platform.model);
  expect(models.some((model) => model.includes('GPT-6.2'))).toBe(true);
  expect(models.some((model) => model.includes('Claude Opus 5.5'))).toBe(true);
  expect(models.some((model) => model.includes('Gemini 3.8'))).toBe(true);
  expect(models.some((model) => model.includes('Qwen4-Max'))).toBe(true);
  expect(models.some((model) => model.includes('GLM-5.4'))).toBe(true);
  expect(models.some((model) => model.includes('K3.1 Pro'))).toBe(true);
  expect(new Set(MANUAL_PLATFORMS.map((platform) => platform.id)).size).toBe(11);
});
