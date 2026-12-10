import { once } from 'node:events';
import { createServer } from '../../src/server.mjs';
import { SqliteStore } from '../../src/store.mjs';

const [file, upstream, boundary] = process.argv.slice(2);
const store = new SqliteStore(file);
const block = (kind) => {
  process.send({ kind });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
if (boundary === 'event') {
  const append = store.appendEvent.bind(store);
  store.appendEvent = (id, event) => {
    append(id, event);
    if (event.type === 'agent_error') block('event');
  };
} else {
  const save = store.saveProviderTurn.bind(store);
  store.saveProviderTurn = (id, turn) => {
    if (!turn.terminal) return save(id, turn);
    store.db.exec('BEGIN IMMEDIATE');
    save(id, turn);
    block('transaction');
  };
}
const model = { id: 'a', name: 'Mock', model: 'test', providerType: 'mock', kind: 'mock', baseURL: upstream,
  billing: { currency: 'USD', priceStatus: 'verified' }, maxTokens: 16 };
const priceTable = { test: { currency: 'USD', per: 1e6, inputMiss: 1, inputHit: 1, output: 2, peakMultiplier: 1 } };
const service = createServer({ env: {}, models: [model], priceTable, store });
service.server.listen(0, '127.0.0.1');
await once(service.server, 'listening');
process.send({ kind: 'ready', port: service.server.address().port });
