import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bounded, launchBrowser, onceAsync, removeBrowserWork, withCleanup } from './browser-lifecycle.mjs';

const acceptance = fileURLToPath(new URL('./browser-acceptance.mjs', import.meta.url));
const runFile = promisify(execFile);
assert.equal(process.platform, 'win32', 'This probe verifies Windows process ownership');

function verifyCleanup(stdout) {
  const start = JSON.parse(stdout.match(/^\[browser start\] (.*)$/m)[1]);
  const closure = JSON.parse(stdout.match(/^\[browser cleanup\] (\{.*\})$/m)[1]);
  assert.equal(closure.pid, start.pid);
  assert.deepEqual(closure.remaining, []);
  assert.match(stdout, /^\[browser cleanup\] released ports: \d+(,\d+){4}$/m);
  assert.match(stdout, /^\[browser cleanup\] removed: /m);
  return { start, closure };
}

async function absent(path) {
  await assert.rejects(lstat(path), { code: 'ENOENT' });
}

for (const [number, fault, expected] of [
  ['E2', 'assertion', /AssertionError .*Injected assertion failure/],
  ['E3', 'timeout', /Timed out: injected browser step/],
  ['E4', 'early-exit', /Edge exited early \(injected\)/],
  ['E10', 'cleanup-failure', /AssertionError .*Injected assertion failure/],
]) {
  const env = { ...process.env, ROUND_BROWSER_TEST_FAULT: fault };
  delete env.ROUND_BROWSER_OUTPUT;
  delete env.ROUNDTABLE_SCREENSHOTS;
  const result = await runFile(process.execPath, [acceptance], { env, windowsHide: true, timeout: 90_000 })
    .then(() => assert.fail('The injected fault unexpectedly passed'), (error) => error);
  assert.equal(result.code, 1);
  assert.match(result.stderr, expected);
  if (fault === 'cleanup-failure') {
    assert.match(result.stderr, /\[browser cleanup\] AggregateError/);
    assert.match(result.stderr, /Injected cleanup failure/);
  }
  const { start, closure } = verifyCleanup(result.stdout);
  await absent(start.profile);
  for (const pid of new Set([start.pid, ...closure.before])) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  console.log(number + ' PASS', JSON.stringify({
    fault, pid: start.pid, membersBeforeClose: closure.before, remaining: closure.remaining,
    profile: start.profile, originalError: expected.source,
  }));
}

// Model the Windows orphan case deterministically. Chromium children often exit voluntarily
// when their root closes. This independent child has no such behaviour.
const work = await mkdtemp(join(tmpdir(), 'roundtable-browser-'));
const pidFile = join(work, 'child.pid');
const fixture = [
  "import { spawn } from 'node:child_process';",
  "import { writeFileSync } from 'node:fs';",
  "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
  "writeFileSync(process.argv[1], String(child.pid));",
  "setInterval(() => {}, 1000);",
].join('\n');
const browser = launchBrowser(process.execPath, ['--input-type=module', '-e', fixture, pidFile], work);
let root;
let child;
let afterRootExit;
let closure;
const cleanup = onceAsync(async () => {
  closure = await browser.close();
  assert.deepEqual(closure.remaining, []);
  await removeBrowserWork(work);
});
await withCleanup(async () => {
  root = await browser.ready;
  for (let index = 0; index < 50 && !child; index++) {
    child = await readFile(pidFile, 'utf8').then(Number, () => null);
    if (!child) await delay(100);
  }
  assert(child, 'The owned descendant was not started');
  const status = await browser.status();
  assert(status.members.includes(root));
  assert(status.members.includes(child));
  afterRootExit = await browser.stopRoot();
  assert.equal(afterRootExit.rootAlive, false);
  assert(afterRootExit.members.includes(child));
  assert(!afterRootExit.members.includes(root));
  assert.equal(cleanup(), cleanup(), 'Concurrent cleanup calls must reuse the same operation');
}, cleanup);
await cleanup();
assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
await absent(work);
console.log('E5 PASS', JSON.stringify({ root, child, afterRootExit, remaining: closure.remaining }));
console.log('E9 PASS', JSON.stringify({ profileRemoved: work, repeatedCleanup: 'same promise' }));

// Exercise the supervisor's EOF recovery with a real Edge subtree.
const workOnEof = await mkdtemp(join(tmpdir(), 'roundtable-browser-'));
const jobScript = fileURLToPath(new URL('./browser-job.ps1', import.meta.url));
const supervisor = spawn('powershell.exe', [
  '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', jobScript,
], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
const exited = once(supervisor, 'close');
try {
  const edge = process.env.ROUND_BROWSER_BINARY ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const ready = once(supervisor.stdout, 'data');
  supervisor.stdin.write(JSON.stringify({
    exe: edge, cwd: workOnEof,
    args: ['--headless=new', '--disable-background-networking', '--user-data-dir=' + workOnEof, 'about:blank'],
  }) + '\n');
  const [line] = await bounded(ready, 'EOF probe startup', 15000);
  const { pid } = JSON.parse(line.toString());
  let members = [];
  for (let index = 0; index < 20 && members.length < 2; index++) {
    await delay(80);
    const status = once(supervisor.stdout, 'data');
    supervisor.stdin.write('status\n');
    const [response] = await bounded(status, 'EOF probe status', 2000);
    members = JSON.parse(response.toString()).members;
  }
  assert(members.length >= 2 && members.includes(pid));
  supervisor.stdin.end();
  const [code] = await bounded(exited, 'EOF cleanup', 15000);
  assert.equal(code, 0);
  for (const member of members) assert.throws(() => process.kill(member, 0), { code: 'ESRCH' });
  await absent(workOnEof);
  console.log('Supervisor EOF PASS', JSON.stringify({ pid, members, remaining: [], profileRemoved: workOnEof }));
} finally {
  supervisor.stdin.end();
}
