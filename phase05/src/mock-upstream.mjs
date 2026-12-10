// 可控的本地「假上游」：只用来证明验证器本身没 bug，不冒充真实厂商。
// 它会记录「socket 何时被客户端关闭」，这是验证「真取消」的独立证据源。

import http from 'node:http';

export function startMock(port = 8799) {
  const probe = [];
  let requests = 0;   // 「创建会议是否产生上游请求」需要数请求，而不是数已关闭的连接

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/__probe') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ closes: probe, requests }));
    }

    if (url.pathname !== '/chat/completions' || req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{"error":"not_found"}');
    }

    requests += 1;

    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* ignore */ }

      const model = parsed.model || 'mock-a';
      const streaming = parsed.stream === true;
      const wantUsage = parsed.stream_options?.include_usage === true;

      if (model === 'mock-html-500') {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<html><body><h1>500</h1> upstream exploded</body></html>');
      }

      if (model === 'err-model') {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'invalid_request_error', message: 'Model Not Exist' } }));
      }

      if (!streaming) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          choices: [{ message: { content: 'non-stream' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
      }

      const systemPrompt = parsed.messages?.[0]?.content;
      if (typeof systemPrompt === 'string' && systemPrompt.startsWith('你是圆桌会议总结者')) {
        const content = [
          '## 核心综合结论', '优先本地运行，在启动前确认本场预算。',
          '## 各模型主要观点', '讨论模型建议先验证本机流程，再逐项扩大调用范围。',
          '## 已形成的共识', '实际费用应归入当前会议账本。',
          '## 尚未解决的分歧', '不同使用频率下应保留多少预算尚无定论。',
          '## 证据、不确定性及缺失信息', '本页为模拟数据，缺少真实用量。',
          '## 下一步行动建议', '用少量请求验证暂停、停止和费用显示。',
        ].join('\n\n');
        const response = { choices: [{ delta: { content }, finish_reason: 'stop' }],
          ...(wantUsage ? { usage: { prompt_tokens: 120, completion_tokens: 40 } } : {}) };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n');
        return;
      }

      const slow = model === 'mock-b-slow';
      // usage 变体：专门用来验证「缺失字段不得补 0」
      const usageMode = model === 'mock-partial-in' ? 'partial_in'
        : model === 'mock-no-usage' ? 'none'
          : model === 'mock-zero-usage' ? 'zero' : 'normal';
      const n = slow ? 26 : 16;
      const delay = slow ? 55 : 22;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      });

      let i = 0;
      let closed = false;
      let timer = null;

      const cleanup = (reason) => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        probe.push({ model, reason, tokensSent: i, closedAt: Date.now() });
      };

      res.on('close', () => cleanup('client_closed'));
      req.on('aborted', () => cleanup('client_aborted'));

      // 适配器专项场景：只测「流里到底收到了什么」，不改变默认 mock-a / mock-b-slow
      // 的时序，避免影响既有 E2E 的 ttft / 取消断言。
      const special = {
        'mock-reasoning-content': {
          frames: [
            { reasoning_content: '思考一 ' }, { reasoning_content: '思考二 ' }, { reasoning_content: '思考三 ' },
            { content: '答一 ' }, { content: '答二 ' }, { content: '答三 ' },
          ],
          finish: 'stop',
        },
        'mock-reasoning-only': {
          frames: [
            { reasoning_content: '思考一 ' }, { reasoning_content: '思考二 ' },
            { reasoning_content: '思考三 ' }, { reasoning_content: '思考四 ' },
          ],
          finish: 'length',
        },
        'mock-empty': { frames: [], finish: 'stop' },
        'mock-content-filter': { frames: [], finish: 'content_filter' },
        'mock-length': {
          frames: [{ content: '半句一 ' }, { content: '半句二 ' }, { content: '半句三 ' }],
          finish: 'length',
        },
        'mock-disconnect': {
          frames: [{ content: '断开前 ' }, { content: '第二段 ' }],
          finish: null,
        },
        // 协议结束证据缺失：有正文/无正文，但 HTTP 只是普通结束。
        'mock-partial-no-terminal': {
          frames: [{ content: '前缀一 ' }, { content: '前缀二 ' }],
          finish: null, noTerminal: true,
        },
        'mock-empty-no-terminal': {
          frames: [], finish: null, noTerminal: true,
        },
        // 正常结束标记重复：只能完成一次，不能重复发终态。
        'mock-double-done': {
          frames: [{ content: '双标记 ' }], finish: 'stop', doubleDone: true,
        },
        // 非正常结束原因：即使已经有正文，也不能算 agent_done。
        'mock-filter-with-content': {
          frames: [{ content: '过滤前正文 ' }], finish: 'content_filter',
        },
        'mock-filter-no-usage': {
          frames: [{ content: '过滤无用量 ' }], finish: 'content_filter', noUsage: true,
        },
        'mock-vendor-aborted': {
          frames: [{ content: '厂商中止前正文 ' }], finish: 'aborted',
        },
        'mock-resource-exhausted': {
          frames: [{ content: '资源不足前正文 ' }], finish: 'insufficient_system_resource',
        },
        'mock-unknown-finish': {
          frames: [{ content: '未知结束前正文 ' }], finish: 'provider_specific_stop',
        },
        // finish_reason 缺失但 [DONE] 存在：协议完成，允许正常 done。
        'mock-finish-missing': {
          frames: [{ content: '无原因但有结束标记 ' }], finish: null,
        },
        // 完整 Usage 后跟一个缺输入 Token 的尾帧：后者不得覆盖前者。
        'mock-usage-after-complete': {
          frames: [{ content: '用量完整 ' }], finish: 'stop', usageAfterComplete: true,
        },
        'mock-reasoning-alias': {
          frames: [{ reasoning_content: '', reasoning: '别名推理 ' }], finish: 'stop',
        },
      }[model];

      if (special) {
        let k = 0;
        timer = setInterval(() => {
          if (closed) return;
          if (k < special.frames.length) {
            const delta = special.frames[k];
            k += 1;
            res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta }] })}\n\n`);
            return;
          }
          clearInterval(timer);
          if (model === 'mock-disconnect') {
            cleanup('upstream_destroyed');
            res.destroy();
            return;
          }
          if (special.finish != null) {
            res.write(`data: ${JSON.stringify({
              id: 'mock', choices: [{ index: 0, delta: {}, finish_reason: special.finish }],
            })}\n\n`);
          }
          if (wantUsage && !special.noUsage) {
            res.write(`data: ${JSON.stringify({
              choices: [], usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
            })}\n\n`);
            if (special.usageAfterComplete) {
              // 后续部分帧：缺 prompt_tokens，归一化层必须拒绝用它覆盖完整值。
              res.write(`data: ${JSON.stringify({
                choices: [], usage: { completion_tokens: 12, total_tokens: 12 },
              })}\n\n`);
            }
          }
          if (special.noTerminal) {
            res.end();
            cleanup('completed_without_terminal');
            return;
          }
          res.write('data: [DONE]\n\n');
          if (special.doubleDone) res.write('data: [DONE]\n\n');
          res.end();
          cleanup('completed');
        }, 25);
        return;
      }

      timer = setInterval(() => {
        if (closed) return;
        if (i >= n) {
          clearInterval(timer);
          if (wantUsage && usageMode !== 'none') {
            const usage = usageMode === 'partial_in'
              ? { completion_tokens: n, total_tokens: n }              // 缺 prompt_tokens
              : usageMode === 'zero'
                ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }  // 真实的 0，不是缺失
                : { prompt_tokens: 180, completion_tokens: n, total_tokens: 180 + n };
            res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
          cleanup('completed');
          return;
        }
        const piece = `${slow ? '乙' : '甲'}${i} `;
        res.write(`data: ${JSON.stringify({
          id: 'mock', choices: [{ index: 0, delta: { content: piece } }],
        })}\n\n`);
        i += 1;
      }, delay);
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({
      server,
      probe,
      url: `http://127.0.0.1:${server.address().port}`,
      requestCount: () => requests,
      exportProbe: () => probe.slice(),
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}
