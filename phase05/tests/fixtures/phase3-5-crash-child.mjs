import { once } from 'node:events';
import { createServer } from '../../src/server.mjs';
import { SqliteStore } from '../../src/store.mjs';

const [file, upstream, boundary] = process.argv.slice(2);
const store = new SqliteStore(file);
const model = {
  id: 'usd', name: 'usd', model: 'usd', providerType: 'mock', kind: 'mock',
  baseURL: upstream, maxTokens: 16, billing: { currency: 'USD', priceStatus: 'verified' },
};
const priceTable = { usd: { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2, peakMultiplier: 1 } };
const service = createServer({ env: {}, models: [model], store, priceTable });

if (boundary === 'reserved') {
  const save = store.saveProviderTurn.bind(store);
  store.saveProviderTurn = (id, turn) => {
    if (!turn.terminal) {
      const { local } = service.meetings.get(id).requestBudgets.forModel(model).reconciliation();
      process.send({ kind: 'reserved', local });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return save(id, turn);
  };
}

service.server.listen(0, '127.0.0.1');
await once(service.server, 'listening');
process.send({ kind: 'ready', port: service.server.address().port });
