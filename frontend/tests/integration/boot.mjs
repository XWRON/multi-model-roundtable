// 集成测试用的上游启动器：本地 mock 上游桩 + phase05 真实服务端。
//
// 说明：这是「真实 HTTP + 真实 SSE」，但上游模型是 phase05/src/mock-upstream.mjs 的本地桩，
// 不调用任何真实厂商 API。env 显式传入，不读 phase05/.env，因此不会用到任何真实凭据。
import { startMock } from '../../../phase05/src/mock-upstream.mjs';
import { createServer } from '../../../phase05/src/server.mjs';

const MOCK_PORT = Number(process.env.MOCK_PORT ?? 8799);
const PORT = Number(process.env.PORT ?? 8788);

const mock = await startMock(MOCK_PORT);
const { server } = createServer({
  includeMock: true,
  env: { MOCK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}` },
  storeKind: 'memory',
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`READY http://127.0.0.1:${PORT}\n`);
});

const shutdown = () => {
  try { server.close(); } catch {}
  try { mock.close?.(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
