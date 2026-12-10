import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';
import { createServer as createBackend, createSharedMockServer } from '../../phase05/src/server.mjs';
import { startMock } from '../../phase05/src/mock-upstream.mjs';
import { bounded, launchBrowser, onceAsync, removeBrowserWork, withCleanup } from './browser-lifecycle.mjs';

const project = fileURLToPath(new URL('../../', import.meta.url));
const work = await mkdtemp(join(tmpdir(), 'roundtable-browser-'));
const screenshotDirectory = resolve(process.env.ROUND_BROWSER_OUTPUT ?? work);
const browserBinary = process.env.ROUND_BROWSER_BINARY ??
  (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : 'microsoft-edge');
console.log('Screenshot directory:', screenshotDirectory);
const stop = new AbortController();
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]);
const onInterrupt = () => stop.abort(new Error('Browser acceptance interrupted'));
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, onInterrupt);
const fault = process.env.ROUND_BROWSER_TEST_FAULT;
const fetch = (url, options = {}) => globalThis.fetch(url, {
  ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn, label, timeout = 12000) {
  const end = Date.now() + timeout;
  do {
    signal.throwIfAborted();
    const value = await fn();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

async function listen(server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
}

async function checkClosed(port) {
  await bounded(new Promise((resolve, reject) => {
    const probe = createConnection({ host: '127.0.0.1', port });
    probe.once('connect', () => {
      probe.destroy();
      reject(Error('Test port still accepts connections: ' + port));
    });
    probe.once('error', (error) => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    probe.setTimeout(1000, () => probe.destroy(Error('Port probe timed out: ' + port)));
  }), 'test port ' + port, 2000);
}

let backendPort;
const counts = { start: 0, snapshots: 0 };
let createFailure = true;
let forceReplay = true;
let noCursor = false;
let replayCursor = null;
let rebuiltCursor = null;
let unavailableMeeting = null;
let unavailableAttempts = 0;
let dropFirstStream = true;
let layoutMeeting = null;
const trace = [];
let snapshotScenario;
let f1Route;
let f1Port;
const f1Responses = [];
const snapshotRequests = [];
const gateway = createServer(async (req, res) => {
  const { pathname, search } = new URL(req.url, 'http://localhost');
  const isEvents = pathname.endsWith('/events');
  const cursor = req.headers['last-event-id'];
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (isEvents) trace.push({ cursor: cursor ?? null, search });
    const f1Meeting = f1Route && pathname.startsWith(f1Route + '/');
    const f1 = isEvents && f1Meeting;
    if (f1) {
      // Let the initial React effect cancellation settle before counting an attempt.
      await delay(85);
      if (res.destroyed) return;
    }
    if (isEvents && snapshotScenario && pathname === "/api/meetings/" + snapshotScenario.id + "/events") {
      await delay(85);
      if (res.destroyed) return;
      snapshotRequests.push({ id: snapshotScenario.id, cursor: cursor ?? null });
      const headers = { "Content-Type": "text/event-stream" };
      // This separate fixture exercises legacy unmarked EOF responses.
      if (snapshotScenario.live) {
        res.writeHead(200, headers);
        res.write("event: snapshot\ndata: " + JSON.stringify(snapshotScenario.snapshot) + "\n\n");
        return;
      }
      res.writeHead(200, headers);
      return res.end(cursor === undefined ? "event: snapshot\ndata: " + JSON.stringify(snapshotScenario.snapshot) + "\n\n" : "");
    }
    if (isEvents && pathname === `/api/meetings/${unavailableMeeting}/events`) {
      await delay(85);
      if (res.destroyed) return;
      unavailableAttempts++;
      return send(409, { ok: false, code: 'replay_unavailable' });
    }
    if (req.method === 'POST' && pathname === '/api/meetings' && createFailure) {
      createFailure = false;
      req.resume();
      return send(500, { ok: false, code: 'persist_failed' });
    }
    if (pathname.endsWith('/start')) {
      counts.start++;
      await delay(250);
    }
    if (pathname.endsWith('/snapshot')) counts.snapshots++;
    if (isEvents && cursor === undefined && !search) noCursor = true;
    if (isEvents && cursor !== undefined && forceReplay) {
      forceReplay = false;
      replayCursor = cursor;
      assert.equal(search, '');
      return send(409, { ok: false, code: 'replay_unavailable' });
    }
    if (isEvents && cursor !== undefined && !forceReplay) rebuiltCursor = cursor;
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const options = { method: req.method, signal: abort.signal };
    if (req.method === 'POST') {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      options.body = Buffer.concat(body);
      options.headers = { 'Content-Type': 'application/json' };
    }
    if (cursor !== undefined) options.headers = { ...options.headers, 'Last-Event-ID': cursor };
    const upstream = await fetch(`http://127.0.0.1:${f1Meeting ? f1Port : backendPort}${pathname}${search}`, options);
    if (isEvents && pathname === `/api/meetings/${layoutMeeting}/events`) {
      await upstream.body.cancel();
      const snapshot = await fetch(`http://127.0.0.1:${backendPort}/api/meetings/${layoutMeeting}/snapshot`).then((response) => response.json());
      snapshot.agents[0].text = [
        'longtext_'.repeat(85), '', '| 字段 | 内容 |', '| --- | --- |',
        `| 范例 | ${'unbroken'.repeat(35)} |`, '', '```js',
        `const example = "${'data'.repeat(85)}";`, '```',
      ].join('\n');
      snapshot.status = 'COMPLETED';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
      return;
    }
    const headers = { 'Content-Type': upstream.headers.get('content-type') };
    const mode = upstream.headers.get('x-roundtable-stream-mode');
    if (mode) headers['X-Roundtable-Stream-Mode'] = mode;
    res.writeHead(upstream.status, headers);
    if (f1) {
      const attempt = { cursor: cursor ?? null, mode, status: upstream.status };
      f1Responses.push(attempt);
      const activeCount = f1Responses.filter(({ mode }) => mode === null).length;
      // Forward the actual snapshot, then simulate EOF. The next four live
      // reconnects close silently while the real Mock Provider is still held.
      if (mode === null && activeCount >= 2 && activeCount <= 5) {
        res.flushHeaders();
        res.end();
        await upstream.body.cancel();
        return;
      }
      if (mode === null && activeCount === 1) {
        const decoder = new TextDecoder();
        let frame = '';
        for await (const chunk of upstream.body) {
          res.write(chunk);
          frame += decoder.decode(chunk, { stream: true });
          if (frame.includes('\n\n')) break;
        }
        assert.match(frame, /^event: snapshot/);
        res.end();
        return;
      }
      res.flushHeaders();
    }
    for await (const chunk of upstream.body) {
      res.write(chunk);
      if (!f1 && isEvents && cursor === undefined && dropFirstStream) {
        res.flushHeaders();
        await delay(200);
        if (res.destroyed || abort.signal.aborted) return;
        dropFirstStream = false;
        res.end();
        return;
      }
    }
    res.end();
  } catch (error) {
    trace.push({ pathname, error: String(error) });
    if (!res.destroyed && !res.headersSent) send(502, { error: String(error) });
    else res.destroy();
  }
});

let socket;
let browser;
let browserPid;
let browserPort;
let mock;
let backend;
let vite;
let gatewayPort;
let frontendPort;
let f1Owner;
let f1Peer;
let f1Mock;
const f1Ports = [];
const cleanup = onceAsync(async () => {
  const errors = [];
  async function step(label, fn) {
    try { await bounded(Promise.resolve().then(fn), label, 32_000); }
    catch (error) { errors.push(Error(label, { cause: error })); }
  }
  await step('DevTools socket', () => socket?.close());
  let browserVerified = !browser;
  if (browser) await step('Edge process tree', async () => {
    const result = await browser.close();
    if (result.remaining.length) throw Error('Owned browser members still alive');
    browserVerified = true;
    console.log('[browser cleanup]', JSON.stringify({ pid: browserPid, ...result }));
  });
  await step('gateway', () => closeServer(gateway));
  if (backend) await step('API', () => backend.close());
  if (f1Peer) await step('F1 peer API', () => f1Peer.close());
  if (f1Owner) await step('F1 owner API', () => f1Owner.close());
  if (f1Mock) await step('F1 mock upstream', () => closeServer(f1Mock));
  if (mock) await step('mock upstream', () => closeServer(mock.server));
  if (vite) await step('Vite', () => vite.close());
  const ports = [browserPort, frontendPort, backendPort, gatewayPort, mockPort, ...f1Ports].filter(Boolean);
  await step('loopback port verification', async () => {
    await Promise.all(ports.map(checkClosed));
    console.log('[browser cleanup] released ports:', ports.join(','));
  });
  if (browserVerified) await step('temporary profile', async () => {
    await removeBrowserWork(work);
    console.log('[browser cleanup] removed:', work);
  });
  else errors.push(Error('Profile retained because process tree exit was not verified: ' + work));
  if (fault === 'cleanup-failure') errors.push(Error('Injected cleanup failure'));
  if (errors.length) throw new AggregateError(errors, 'Browser acceptance cleanup failed');
});
let mockPort;

async function run() {
  await mkdir(screenshotDirectory, { recursive: true });
  signal.throwIfAborted();
  mock = await startMock(0);
  mockPort = mock.server.address().port;
  signal.throwIfAborted();
  backend = createBackend({ env: { MOCK_BASE_URL: mock.url }, includeMock: true, storeKind: 'memory' });
  backendPort = await listen(backend.server);
  gatewayPort = await listen(gateway);
  signal.throwIfAborted();
  process.env.VITE_ROUNDTABLE_MOCK = '0';
  process.env.VITE_ROUNDTABLE_UPSTREAM = 'mock';
  process.env.VITE_API_BASE = '';
  vite = await createVite({
    root: join(project, 'frontend'),
    cacheDir: join(work, 'vite-cache'),
    server: {
      host: '127.0.0.1', port: 0, strictPort: true, watch: null, hmr: false,
      proxy: { '/api': { target: 'http://127.0.0.1:' + gatewayPort, changeOrigin: false } },
    },
  });
  signal.throwIfAborted();
  await vite.listen();
  frontendPort = vite.httpServer.address().port;
  const base = 'http://127.0.0.1:' + frontendPort;
  const browserDir = await mkdtemp(join(work, 'edge-'));
  signal.throwIfAborted();
  browser = launchBrowser(browserBinary, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + browserDir,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--no-proxy-server',
    'about:blank',
  ], work);
  browserPid = await browser.ready;
  console.log('[browser start]', JSON.stringify({ pid: browserPid, profile: browserDir, ports: [backendPort, frontendPort, gatewayPort, mockPort] }));
  const port = await until(async () => {
    const activePort = await readFile(join(browserDir, 'DevToolsActivePort'), 'utf8')
      .then((data) => Number(data.split(/\r?\n/)[0]), () => null);
    if (activePort) return activePort;
    if (!(await browser.status()).rootAlive) throw Error('Edge exited before DevTools became ready');
    return null;
  }, 'Edge DevTools');
  browserPort = port;
  if (fault === 'early-exit') {
    await browser.stopRoot();
    if (!(await browser.status()).rootAlive) throw Error('Edge exited early (injected)');
  }
  if (fault === 'assertion' || fault === 'cleanup-failure') assert.fail('Injected assertion failure');
  if (fault === 'timeout') await until(() => false, 'injected browser step', 80);
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  assert(target.webSocketDebuggerUrl, 'Edge did not open the test tab');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await bounded(new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(Error('DevTools connection failed')), { once: true });
  }), 'DevTools WebSocket', 10000);
  const pending = new Map();
  const exceptions = [];
  const consoleErrors = [];
  const requests = [];
  let requestId = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method === 'Runtime.exceptionThrown') exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') consoleErrors.push(params.args.map((arg) => arg.description ?? arg.value).join(' '));
    if (method === 'Network.requestWillBeSent') requests.push({ url: params.request.url, method: params.request.method, body: params.request.postData });
    if (!pending.has(id)) return;
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    if (error) reject(error);
    else resolve(result);
  });
  const rejectPending = () => {
    for (const call of pending.values()) call.reject(Error('DevTools socket closed'));
    pending.clear();
  };
  socket.addEventListener('close', rejectPending);
  socket.addEventListener('error', rejectPending);
  const cdp = (method, params = {}) => {
    signal.throwIfAborted();
    const id = ++requestId;
    const response = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    return bounded(response, 'DevTools ' + method, 15000).finally(() => pending.delete(id));
  };
  const evaluate = async (expression) => {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, userGesture: true, awaitPromise: true });
    if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  async function capture(name, width, height, mobile = false) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await delay(220);
    const result = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
    await writeFile(join(screenshotDirectory, name), Buffer.from(result.data, 'base64'));
  }
  const navigation = await cdp('Page.navigate', { url: base });
  assert(!navigation.errorText, navigation.errorText);
  try {
    await until(() => evaluate('Boolean(document.querySelector(".workspace-home"))'), 'workspace home');
  } catch (error) {
    console.log({ page: await evaluate('({ url: location.href, text: document.body?.innerText })'), exceptions });
    throw error;
  }
  await capture('02-workspace-desktop.png', 1440, 980);
  await evaluate('document.querySelector("[data-new-meeting]").click()');
  try {
    await until(() => evaluate('Boolean(document.querySelector(".model input:enabled"))'), 'model rows');
  } catch (error) {
    console.log(await evaluate('({ url: location.href, text: document.body?.innerText })'));
    throw error;
  }
  const widths = [320, 360, 390, 768, 1024, 1440];
  async function measure(page) {
    const failures = [];
    for (const width of widths) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
      const scroll = await evaluate('document.documentElement.scrollWidth');
      if (scroll > width) failures.push({ width, scroll });
    }
    console.log(JSON.stringify({ page, widths, failures }));
    return failures;
  }
  const configFailures = await measure('config');
  await evaluate(`(() => {
    const input = document.querySelector('.input-wide');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '架构评审：如何降低服务回滚成本？');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const checkboxes = [...document.querySelectorAll('.model input[type=checkbox]:enabled')];
    for (const checkbox of checkboxes.slice(0, 2)) checkbox.click();
    const rounds = document.querySelector('input[type=number]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rounds, '3');
    rounds.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(".btn-primary").click()');
  await until(() => evaluate('Boolean(document.querySelector(".banner-bad"))'), 'persist_failed UI');
  assert.equal(await evaluate('location.hash'), '#/new');
  assert.equal(await evaluate('Boolean(document.querySelector(".card-ok"))'), false);
  console.log('PASS create persist_failed stays on config');
  await evaluate('document.querySelector(".btn-primary").click()');
  await until(() => evaluate('Boolean(document.querySelector(".card-ok"))'), 'created meeting');
  await evaluate('(() => { const button = document.querySelector(".card-ok .btn-primary"); button.click(); button.click(); })()');
  await until(() => evaluate('Boolean(document.querySelector(".col"))'), 'meeting participants');
  const meetingFailures = await measure('meeting');
  try {
    await until(() => counts.snapshots && !forceReplay, 'replay 409 and snapshot rebuild');
  } catch (error) {
    console.log({ trace, counts, text: await evaluate('document.body.innerText.slice(0, 1200)') });
    throw error;
  }
  await until(() => evaluate('Boolean(document.querySelector(".ledger-table"))'), 'completed ledger');
  assert.equal(await evaluate('[...document.querySelectorAll(".col .discussion-text")].filter((node) => node.textContent.trim()).length'), 2);
  await capture('03-roundtable-desktop.png', 1440, 980);
  await capture('04-roundtable-iphone-viewport.png', 390, 844, true);
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".agent-slot")).filter((element) => getComputedStyle(element).display !== "none").length'), 1);
  await evaluate('document.querySelectorAll(".agent-tabs button")[1].click()');
  await until(() => evaluate('document.querySelector(".agent-slot[data-mobile-current=true]")?.innerText.includes("Mock-乙")'), 'iPhone model switch');
  await evaluate('[...document.querySelectorAll(".segmented button")].find((button) => button.textContent.includes("时间线")).click()');
  await until(() => evaluate('Boolean(document.querySelector(".discussion-timeline article,.discussion-timeline ol li"))'), 'timeline content');
  await evaluate('document.querySelector(".theme-button").click()');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
  await capture('05-roundtable-dark.png', 1440, 980);
  await cdp('Page.reload');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已结束" && Boolean(document.querySelector(".ledger-table"))'), 'completed meeting restored after reload');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
  await evaluate('document.querySelector(".theme-button").click()');
  console.log('PASS iPhone-width model tabs, timeline, theme persistence and completed meeting reload');
  assert.equal(counts.start, 1);
  assert(noCursor);
  assert(replayCursor !== null);
  console.log(JSON.stringify({ startPosts: counts.start, noCursor, replayCursor, snapshots: counts.snapshots, rebuiltCursor }));
  assert(rebuiltCursor !== null);
  assert.deepEqual([...configFailures, ...meetingFailures], []);
  const pendingMeeting = await fetch(`${base}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'Unrecoverable stream', participantIds: ['mockA'] }),
  }).then((response) => response.json());
  unavailableMeeting = pendingMeeting.meetingId;
  assert(unavailableMeeting);
  const snapshotsBefore = counts.snapshots;
  await cdp('Page.navigate', { url: `${base}/#/m/${unavailableMeeting}` });
  await until(() => evaluate('document.body.innerText.includes("连接连续失败，请手动重试")'), 'retry limit');
  await delay(800);
  assert.equal(unavailableAttempts, 5);
  assert.equal(counts.snapshots - snapshotsBefore, 4);
  console.log('PASS persistent 409 stops at 5 SSE attempts and 4 snapshots');
  const controlMeeting = await fetch(`${base}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: '讨论控制演练',
      participantIds: ['mockB'],
      maxRounds: 3,
      budget: { unknownPolicy: { mode: 'call_cap', maxCallsPerParticipant: 3 } },
    }),
  }).then((response) => response.json());
  assert(controlMeeting.meetingId);
  await cdp('Page.navigate', { url: `${base}/#/m/${controlMeeting.meetingId}` });
  await until(() => evaluate('document.querySelector(".status")?.innerText === "待启动"'), 'idle meeting');
  const startResponse = await fetch(`${base}/api/meetings/${controlMeeting.meetingId}/start`, { method: 'POST' });
  assert.equal(startResponse.status, 200);
  const button = (name) => `Array.from(document.querySelectorAll('.controls button')).find(b => b.textContent.trim() === ${JSON.stringify(name)})`;
  async function click(name) {
    await until(() => evaluate(`Boolean(${button(name)}?.matches(':enabled'))`), name);
    await evaluate(`${button(name)}.click()`);
  }
  await click('冻结画面');
  await click('暂停发言');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已暂停发言" && document.body.innerText.includes("已冻结")'), 'both pause axes');
  await capture('06-live-controls-desktop.png', 1440, 980);
  await capture('07-live-controls-iphone-viewport.png', 390, 844, true);
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  await cdp('Emulation.clearDeviceMetricsOverride');
  await click('恢复画面');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已暂停发言" && document.body.innerText.includes("实时推送中")'), 'only display resumed');
  const skip = '[...document.querySelectorAll(".col-actions button:enabled")].find((item) => item.textContent.trim() === "跳过下一轮")';
  await until(() => evaluate(`Boolean(${skip})`), 'skip only after the active turn settles');
  await evaluate(`${skip}.click()`);
  await until(() => evaluate('document.body.innerText.includes("已跳过第 2 轮")'), 'skip result from backend');
  console.log('PASS skip enabled after the current turn settled and showed backend round');
  await click('恢复发言');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "讨论中"'), 'meeting resumed');
  await evaluate(`(() => {
    const input = document.querySelector('[aria-label="用户插话"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Compare rollback costs');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click('发送');
  const stop = '[...document.querySelectorAll(".col-actions button:enabled")].find((item) => item.textContent.trim() === "停止这条")';
  await until(() => evaluate(`Boolean(${stop})`), 'active turn stop');
  await evaluate(`${stop}.click()`);
  await until(() => requests.some((request) => request.url.endsWith('/agent/mockB/stop') && request.method === 'POST'), 'stop networking');
  await click('结束会议');
  await click('确认结束');
  await until(() => requests.some((request) => request.url.endsWith('/end') && request.method === 'POST'), 'end networking');
  assert(requests.some((request) => request.url.endsWith('/interject') && request.body?.includes('Compare rollback costs')));
  console.log('PASS browser sent interject, single-model stop and confirmed end');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已结束"'), 'natural completion');
  console.log('PASS display and meeting pause can coexist and resume independently');
  const comparison = await fetch(base + '/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: '三模型对照与定向讨论', participantIds: ['mockA', 'mockB', 'mockPartial'],
      maxRounds: 1, budget: { unknownPolicy: { mode: 'call_cap', maxCallsPerParticipant: 3 } } }),
  }).then((response) => response.json());
  assert(comparison.meetingId);
  const comparisonUrl = base + '/api/meetings/' + comparison.meetingId;
  await cdp('Page.navigate', { url: base + '/#/m/' + comparison.meetingId });
  await until(() => evaluate('document.querySelector(".status")?.innerText === "待启动"'), 'three-model snapshot');
  await evaluate('[...document.querySelectorAll(".segmented button")].find(b => b.textContent === "首轮结果").click()');
  assert.equal((await fetch(comparisonUrl + '/start', { method: 'POST' })).status, 200);
  const first = '[...document.querySelectorAll(".first-round-result[data-turn-id]")]';
  await until(() => evaluate(first + '.length === 3 && ' + first + '.every(node => node.querySelector(".discussion-text")?.textContent.trim())'), 'three independent first-round bodies');
  await click('暂停发言');
  const firstIds = await evaluate(first + '.map(node => node.dataset.turnId)');
  assert.equal(new Set(firstIds).size, 3);
  await evaluate('document.querySelectorAll(".col-actions button:first-child")[1].click()');
  assert.equal(await evaluate('document.querySelector("[aria-label=回复模型]").value'), 'mockB');
  async function queue(text, label) {
    await evaluate('(() => { const field = document.querySelector("#interjection-text"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ' + JSON.stringify(text) + '); field.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await click('发送');
    await until(() => evaluate('document.querySelector(".controls [role=status]")?.textContent.includes(' + JSON.stringify(label) + ')'), 'queue acknowledged');
  }
  await queue('请乙模型说明依据', 'Mock-乙');
  await capture('phase3-10-first-round-directed.png', 1440, 980);
  await evaluate('(() => { const picker = document.querySelector("[aria-label=回复模型]"); picker.value = ""; picker.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await queue('请所有模型举出反例', '全体模型');
  assert.deepEqual(requests.filter(r => r.method === 'POST' && r.url === comparisonUrl + '/interject')
    .map(r => JSON.parse(r.body).target), ['mockB', null]);
  await click('恢复发言');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已结束"'), 'directed and broadcast rounds finished');
  assert.deepEqual(await evaluate(first + '.map(node => node.dataset.turnId)'), firstIds);
  const comparisonLedger = await fetch(comparisonUrl + '/ledger').then(r => r.json());
  const countsByAgent = Object.fromEntries(['mockA', 'mockB', 'mockPartial'].map(id => [id,
    comparisonLedger.turns.filter(turn => turn.agentId === id && turn.round > 1 && turn.turnId).length]));
  assert.deepEqual(countsByAgent, { mockA: 1, mockB: 2, mockPartial: 1 });
  assert.equal(await evaluate('Boolean(document.querySelector("#interjection-text"))'), false);
  await cdp('Page.reload');
  await until(() => evaluate('document.querySelector(".status")?.innerText === "已结束"'), 'comparison snapshot restored');
  await evaluate('[...document.querySelectorAll(".segmented button")].find(b => b.textContent === "首轮结果").click()');
  assert.equal(await evaluate('document.querySelectorAll(".first-round-result[data-turn-id]").length'), 0);
  assert(await evaluate('document.body.innerText.includes("当前为合并正文")'));
  console.log('PASS V1 three independent views, targeted and broadcast HTTP/SSE, ledger and snapshot fallback');
  // Both views use the actual backend and a shared temporary SQLite. The
  // Mock Provider is intentionally held while Edge exercises the reconnects.
  let pendingReply;
  let f1Calls = 0;
  f1Mock = createServer((req, res) => {
    req.resume();
    req.once('end', () => { f1Calls++; pendingReply = res; });
  });
  const upstreamPort = await listen(f1Mock);
  f1Ports.push(upstreamPort);
  process.env.ROUNDTABLE_TEST_SHARED_MOCK = '1';
  const f1Options = {
    env: { ROUNDTABLE_DB: join(work, 'f1.db') },
    models: [{
      id: 'f1', name: 'F1 Mock', model: 'f1', kind: 'mock', providerType: 'mock',
      baseURL: 'http://127.0.0.1:' + upstreamPort, maxTokens: 16,
      billing: { currency: 'USD', priceStatus: 'unknown' },
    }],
  };
  f1Owner = createSharedMockServer(f1Options);
  const ownerPort = await listen(f1Owner.server);
  f1Ports.push(ownerPort);
  const ownerOrigin = 'http://127.0.0.1:' + ownerPort;
  const response = await fetch(ownerOrigin + '/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'F1 冷投影验收', participantIds: ['f1'], maxRounds: 1 }),
  });
  assert.equal(response.status, 201);
  const { meetingId: f1Id } = await response.json();
  f1Route = '/api/meetings/' + f1Id;
  f1Peer = createSharedMockServer(f1Options);
  f1Port = await listen(f1Peer.server);
  f1Ports.push(f1Port);
  assert.equal((await fetch(ownerOrigin + f1Route + '/start', { method: 'POST' })).status, 200);
  await until(() => pendingReply, 'F1 Mock Provider received request');

  await cdp('Page.navigate', { url: base + '/#/m/' + f1Id });
  await until(() => evaluate('document.body.innerText.includes("当前没有可用的实时会议订阅")'), 'F1 actual cold snapshot');
  assert.equal(await evaluate('Boolean(document.querySelector(".controls"))'), false);
  assert.equal(await evaluate('document.querySelectorAll(".col-actions button:enabled").length'), 0);
  await delay(1400);
  assert.deepEqual(f1Responses, [{ cursor: null, mode: 'snapshot-only', status: 200 }]);

  f1Port = ownerPort;
  const reload = '[...document.querySelectorAll(".banners button")].find(b => b.textContent === "重新加载").click()';
  await evaluate(reload);
  await until(() => f1Responses.length >= 7, 'F1 bounded brief disconnects followed by a live stream');
  const activeResponses = f1Responses.slice(1);
  assert.equal(activeResponses.length, 6);
  assert.deepEqual(activeResponses[0], { cursor: null, mode: null, status: 200 });
  assert(activeResponses.slice(1).every(({ cursor, mode, status }) => Number(cursor) > 0 && mode === null && status === 200));
  pendingReply.writeHead(200, { 'Content-Type': 'text/event-stream' });
  pendingReply.end('data: {"choices":[{"delta":{"content":"F1 live restored"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n');
  await until(() => evaluate('document.body.innerText.includes("F1 live restored") && document.querySelector(".status")?.innerText === "已结束"'), 'F1 real live result after reconnect');
  assert.equal(f1Calls, 1);
  assert.equal(await evaluate('document.body.innerText.includes("连接多次结束且没有收到更新")'), false);

  const sample = await fetch(base + '/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'F1 无标记连续断线', participantIds: ['mockA'] }),
  }).then((res) => res.json());
  assert(sample.meetingId);
  const snapshot = await fetch(base + '/api/meetings/' + sample.meetingId + '/snapshot').then((res) => res.json());
  snapshotScenario = { id: sample.meetingId, snapshot: { ...snapshot, status: 'DISCUSSING' } };
  await cdp('Page.navigate', { url: base + '/#/m/' + sample.meetingId });
  await until(() => evaluate('document.body.innerText.includes("连接多次结束且没有收到更新")'), 'F1 unmarked EOF retry limit');
  await delay(1400);
  assert.equal(snapshotRequests.length, 6);
  snapshotScenario.live = true;
  await evaluate(reload);
  await until(() => snapshotRequests.length === 7 &&
    evaluate('Boolean(document.querySelector(".controls")) && document.querySelector(".meeting-details")?.textContent.includes("seq=0 · open")'),
  'manual reload restores live controls');
  assert.equal(snapshotRequests.at(-1).cursor, null);
  console.log('PASS F1 backend cold header stops after first request, manual reload survives short live EOFs, persistent EOF stays bounded');
  // 2 个参会者时，总结下拉必须允许复用参会模型（不是隐藏或只剩空列表）
  await cdp('Page.navigate', { url: base + '/#/new' });
  await until(() => evaluate('Boolean(document.querySelector(".model input:enabled"))'), 'two-participant summary configuration');
  await evaluate(`(() => {
    const input = document.querySelector('.input-wide');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '两个参会者也能选总结');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const boxes = [...document.querySelectorAll('.model input:enabled')];
    boxes[0].click();
    boxes[1].click();
    const summaryBox = [...document.querySelectorAll('label')].find(label => label.textContent.includes('讨论正常结束后自动总结')).querySelector('input');
    if (!summaryBox.checked) summaryBox.click();
  })()`);
  await until(() => evaluate(`(() => {
    const select = [...document.querySelectorAll('select')].find(item => [...item.options].some(o => o.value === 'mockB'));
    if (!select) return false;
    const values = [...select.options].map(option => option.value);
    return values.includes('mockA') && values.includes('mockB');
  })()`), 'two participants can select a participant as summarizer');
  console.log('PASS two-participant meeting can reuse a participant as summarizer option');
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate('Boolean(document.querySelector(".model input:enabled"))'), 'summary configuration models');
  await evaluate(`(() => {
    const input = document.querySelector('.input-wide');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '如何兼顾本地运行与费用控制？');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.model input:enabled').click();
    const summaryBox = [...document.querySelectorAll('label')].find(label => label.textContent.includes('讨论正常结束后自动总结')).querySelector('input');
    if (!summaryBox.checked) summaryBox.click();
  })()`);
  await until(() => evaluate('Boolean([...document.querySelectorAll("select")].find(select => [...select.options].some(o => o.value === "mockB")))'), 'configured summary selector');
  await evaluate(`(() => {
    const select = [...document.querySelectorAll('select')].find(item => [...item.options].some(o => o.value === 'mockB'));
    select.value = 'mockB';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.config-page .btn-primary').click();
  })()`);
  await until(() => evaluate('Boolean(document.querySelector(".card-ok .btn-primary"))'), 'summary meeting created');
  await evaluate('document.querySelector(".card-ok .btn-primary").click()');
  const summaryReady = 'document.querySelector("[aria-labelledby=summary-panel-title]")?.textContent.includes("下一步行动建议")';
  await until(() => evaluate('Boolean(document.querySelector(".summary-jump"))'), 'summary entry in meeting header');
  // 讨论视图里不得出现总结正文：只有入口提示和讨论列。
  assert.equal(await evaluate('document.querySelectorAll("[aria-labelledby=summary-panel-title]").length'), 0);
  assert.equal(await evaluate('document.querySelectorAll("[aria-labelledby=meeting-summary-title]").length'), 0);
  assert.equal(await evaluate('Boolean(document.querySelector(".summary-notice"))'), true);
  assert.equal(await evaluate('document.querySelectorAll(".agent-slot").length'), 1);
  assert.equal(await evaluate('document.querySelector(".agent-slot")?.textContent.includes("下一步行动建议")'), false);
  // 只看总结：切到独立视图后讨论列必须隐藏，正文只在总结面板。
  await evaluate('document.querySelector(".summary-jump").click()');
  await until(() => evaluate(summaryReady), 'summary visible in its own panel');
  assert.equal(await evaluate('document.querySelectorAll("[aria-labelledby=summary-panel-title] .discussion-text h3").length'), 6);
  assert.equal(await evaluate('document.querySelectorAll(".columns").length'), 0);
  assert.equal(await evaluate('document.querySelectorAll(".agent-slot").length'), 0);
  assert.equal(await evaluate('Boolean(document.querySelector(".meeting-dock"))'), false);
  const summaryRoute = await evaluate('location.hash.split("/").at(-1)');
  const summaryLedger = await fetch(base + '/api/meetings/' + summaryRoute + '/ledger').then(res => res.json());
  assert.equal(summaryLedger.turns.length, 2);
  assert.equal(summaryLedger.calls.mockB, 1);
  const previousDocument = await evaluate('performance.timeOrigin');
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate('performance.timeOrigin > ' + previousDocument + ' && Boolean(document.querySelector(".summary-jump"))'),
    'summary entry survives a full browser reload');
  assert.equal(await evaluate('document.querySelectorAll("[aria-labelledby=summary-panel-title]").length'), 0);
  await evaluate('document.querySelector(".summary-jump").click()');
  await until(() => evaluate(summaryReady), 'summary text survives a full browser reload');
  const reloadedLedger = await fetch(base + '/api/meetings/' + summaryRoute + '/ledger').then(res => res.json());
  assert.deepEqual(reloadedLedger, summaryLedger);
  await evaluate('window.scrollTo(0, 0)');
  await capture('v1-meeting-summary.png', 1440, 1250);
  console.log('PASS V1 separate automatic summary panel, external summarizer, ledger and browser reload');

  const manualMeeting = await fetch(base + '/api/meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: '会后补总结', participantIds: ['mockA'], summaryModelId: null, maxRounds: 1 }),
  }).then((res) => res.json());
  const manualUrl = base + '/api/meetings/' + manualMeeting.meetingId;
  assert.equal((await fetch(manualUrl + '/start', { method: 'POST' })).status, 200);
  await until(async () => (await fetch(manualUrl + '/snapshot').then((res) => res.json())).status === 'COMPLETED',
    'manual summary discussion finished');
  await cdp('Page.navigate', { url: base + '/#/m/' + manualMeeting.meetingId });
  await until(() => evaluate('Boolean(document.querySelector(".summary-jump"))'), 'manual summary entry');
  await evaluate('document.querySelector(".summary-jump").click()');
  await until(() => evaluate('document.querySelector(".summary-model-field select")?.value === "mockB"'),
    'manual summary defaults to a configured nonparticipant');
  assert.equal(await evaluate('document.querySelector(".summary-model-field select option[value=mockB]").textContent.includes("未参会")'), true);
  await evaluate('document.querySelector(".summary-empty-body .btn-primary").click()');
  await until(() => evaluate(summaryReady), 'manual summary visible after generation');
  const manualSummary = await fetch(manualUrl + '/snapshot').then((res) => res.json());
  const manualLedger = await fetch(manualUrl + '/ledger').then((res) => res.json());
  assert.equal(manualSummary.summary.modelId, 'mockB');
  assert.equal(manualLedger.turns.filter((turn) => turn.turnId === manualSummary.summary.turnId).length, 1);
  const manualReloadTime = await evaluate('performance.timeOrigin');
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate('performance.timeOrigin > ' + manualReloadTime + ' && Boolean(document.querySelector(".summary-jump"))'),
    'manual summary reload');
  await evaluate('document.querySelector(".summary-jump").click()');
  await until(() => evaluate(summaryReady), 'manual summary survives reload');
  assert.equal(requests.filter(({ url, method }) => method === 'POST' && url === manualUrl + '/summary').length, 1);
  console.log('PASS V1 manual summary selects an external model, settles once and survives browser reload');

  // 附件：选择文件 → 清单 → 建会 → 会议页附件区
  await cdp('Page.navigate', { url: base + '/#/new' });
  await until(() => evaluate('Boolean(document.querySelector(".model input:enabled"))'), 'attachment configuration');
  await evaluate(`(() => {
    const input = document.querySelector('.input-wide');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '附件评审');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.model input:enabled').click();
    const dt = new DataTransfer();
    dt.items.add(new File(['附件正文：键盘预算上限 500 元，优先本地运行。'], '预算说明.txt', { type: 'text/plain' }));
    dt.items.add(new File(['fake-image'], '截图.png', { type: 'image/png' }));
    const fileInput = document.querySelector('.attachment-card input[type=file]');
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => evaluate('document.querySelectorAll(".attachment-list li").length === 2'), 'attachments listed');
  assert.equal(await evaluate('document.querySelector(".attachment-list")?.textContent.includes("预算说明.txt")'), true);
  assert.equal(await evaluate('document.querySelector(".attachment-list")?.textContent.includes("截图.png")'), true);
  await evaluate('document.querySelector(".config-page .btn-primary").click()');
  await until(() => evaluate('Boolean(document.querySelector(".card-ok .btn-primary"))'), 'attachment meeting created');
  await evaluate('document.querySelector(".card-ok .btn-primary").click()');
  await until(() => evaluate('Boolean(document.querySelector(".attachment-summary"))'), 'attachment summary in meeting');
  const attachmentText = await evaluate('document.querySelector(".attachment-summary")?.textContent ?? ""');
  assert.equal(attachmentText.includes('预算说明.txt'), true);
  assert.equal(attachmentText.includes('截图.png'), true);
  assert.equal(attachmentText.includes('文本已进入讨论与总结上下文'), true);
  await capture('v1-meeting-attachments.png', 1440, 1250);
  console.log('PASS V1 attachments upload, list and meeting-side attachment summary');

  const layoutCase = await fetch(`${base}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: '移动端长内容测试', participantIds: ['mockA'] }),
  }).then((response) => response.json());
  layoutMeeting = layoutCase.meetingId;
  assert(layoutMeeting);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp('Page.navigate', { url: `${base}/#/m/${layoutMeeting}` });
  await until(() => evaluate('Boolean(document.querySelector(".discussion-text .table-scroll table") && document.querySelector(".code-block code"))'), 'long content, Markdown table and code rendering');
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  console.log('PASS long text, Markdown table and code block stay within iPhone-width page');
  await cdp('Page.navigate', { url: `${base}/#/manual` });
  await until(() => evaluate('Boolean(document.querySelector(".manual-model"))'), 'Manual Web');
  await cdp('Browser.grantPermissions', { origin: base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await evaluate(`(() => {
    const input = document.querySelector('.manual-config input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Manual browser test');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const answer = document.querySelector('.manual-model textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(answer, 'Keep rollback reversible');
    answer.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate('[...document.querySelectorAll(".manual-footer button")][0].click()');
  await until(() => evaluate('document.querySelector(".manual-round-title").innerText.includes("第 2 轮")'), 'next manual round');
  await evaluate('[...document.querySelectorAll(".manual-model button")][1].click()');
  assert(await evaluate('document.querySelector(".prompt-preview").value.includes("Keep rollback reversible")'));
  await cdp('Page.bringToFront');
  const copyPoint = await evaluate(`(() => {
    const button = document.querySelector('.manual-model button');
    button.scrollIntoView({ block: 'center' });
    const bounds = button.getBoundingClientRect();
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  })()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...copyPoint, button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...copyPoint, button: 'left', clickCount: 1 });
  const clipboardFeedback = await until(() => evaluate(`[...document.querySelectorAll('.manual-page [role=status]')]
    .map((element) => element.textContent).find((value) => /已复制提示词|浏览器未允许自动复制/.test(value))`), 'copy prompt feedback');
  if (clipboardFeedback === '已复制提示词') {
    assert(await evaluate('navigator.clipboard.readText().then(text => text.includes("Keep rollback reversible"))'));
    console.log('PASS Manual Web prompt copied to clipboard');
  } else {
    assert(await evaluate('document.querySelector(".prompt-preview").value.includes("Keep rollback reversible")'));
    console.log('PASS Manual Web shows selectable prompt when clipboard access is unavailable');
  }
  assert.equal(await evaluate('document.querySelector(".manual-model a").href'), 'https://chatgpt.com/');
  await evaluate('[...document.querySelectorAll(".manual-footer button")][1].click()');
  assert(await evaluate('document.querySelector("[aria-label=总结提示词]").value.includes("Keep rollback reversible")'));
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: browserDir });
  await evaluate('(() => { const summary = [...document.querySelectorAll(".manual-config textarea")].at(-1); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(summary, "Browser summary <img src=x>"); summary.dispatchEvent(new Event("input", { bubbles: true })); })()');
  for (const [button, extension] of [['下载 JSON', 'json'], ['下载 Markdown', 'md']]) {
    await evaluate('[...document.querySelectorAll(".manual-config button")].find(button => button.textContent === ' + JSON.stringify(button) + ').click()');
    const exported = await until(() => readFile(join(browserDir, 'roundtable-manual.' + extension), 'utf8').catch(() => null), button);
    if (extension === 'json') {
      const record = JSON.parse(exported);
      assert.equal(record.rounds[0].answers[0].text, 'Keep rollback reversible');
      assert.equal(record.summary.text, 'Browser summary <img src=x>');
      assert.equal(record.cost, null);
    } else {
      assert(exported.includes('Keep rollback reversible'));
      assert(exported.includes('Browser summary &#60;img src=x&#62;'));
    }
  }
  console.log('PASS Manual Web JSON and Markdown downloads');
  assert(!requests.some((request) => request.url.includes('undefined/api')));
  assert.deepEqual(exceptions, []);
  assert.deepEqual(consoleErrors, []);
  console.log('PASS Manual Web round context and summary; no uncaught browser exceptions or application console errors');
}

try {
  const interrupted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await withCleanup(() => Promise.race([run(), interrupted]), cleanup);
} finally {
  for (const event of ['SIGINT', 'SIGTERM']) process.removeListener(event, onInterrupt);
}
