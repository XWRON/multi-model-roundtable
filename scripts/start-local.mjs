import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from '../frontend/node_modules/vite/dist/node/index.js';
import { startMock } from '../phase05/src/mock-upstream.mjs';
import { loadEnv } from '../phase05/src/registry.mjs';
import { createLocalServer, createServer } from '../phase05/src/server.mjs';
import { installShutdown, shutdownDeadline, withinShutdownDeadline } from '../phase05/src/shutdown.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const mode = process.argv[2] ?? '--mock';
const port = Number(process.env.ROUNDTABLE_PORT ?? 5173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('ROUNDTABLE_PORT 必须是 1 到 65535 之间的整数');
}
if (!['--mock', '--api'].includes(mode)) throw new Error('请指定 --mock 或 --api');
const mock = mode === '--mock' ? await startMock(0) : null;
const backend = mock
  ? createServer({ env: { MOCK_BASE_URL: mock.url }, includeMock: true })
  : createLocalServer({ env: { ...loadEnv(path.join(root, 'phase05')), ...process.env } });
let vite;
const cleanup = async (options) => {
  await Promise.all([backend.close(options), vite?.close()]);
  await mock?.close();
};
try {
  backend.server.listen(0, '127.0.0.1');
  await once(backend.server, 'listening');
  process.env.ROUNDTABLE_API = `http://127.0.0.1:${backend.server.address().port}`;
  // 即使开发环境已有 fixtures 回放配置，启动器也走完整的服务端 HTTP 和 SSE。
  process.env.VITE_ROUNDTABLE_MOCK = '0';
  process.env.VITE_ROUNDTABLE_UPSTREAM = mock ? 'mock' : 'api';
  vite = await createVite({ root: path.join(root, 'frontend'), server: { host: '127.0.0.1', port, strictPort: Boolean(process.env.ROUNDTABLE_PORT) } });
  await vite.listen();
} catch (error) {
  const deadline = shutdownDeadline();
  await withinShutdownDeadline(() => cleanup({ deadline }), deadline);
  throw error;
}
console.log(mock ? '本机模拟上游 · 会议仅保存在内存' : 'API 模式 · 启动会议后会调用所选厂商');
vite.printUrls();

installShutdown(cleanup);
