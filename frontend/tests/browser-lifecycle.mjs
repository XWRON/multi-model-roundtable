import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function bounded(promise, label, milliseconds) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(milliseconds, undefined, { signal: timer.signal }).then(() => { throw Error('Timed out: ' + label); }),
    ]);
  } finally {
    timer.abort();
  }
}

export function launchBrowser(exe, args, cwd) {
  if (process.platform !== 'win32') {
    const child = spawn(exe, args, { cwd, detached: true, stdio: 'ignore' });
    const ready = once(child, 'spawn').then(() => child.pid);
    const members = () => {
      try {
        process.kill(-child.pid, 0);
        return [child.pid]; // POSIX process group ID.
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return [];
      }
    };
    return {
      ready,
      status: async () => ({ rootAlive: child.exitCode === null && child.signalCode === null, members: members() }),
      stopRoot: async () => child.kill('SIGKILL'),
      async close() {
        await ready.catch(() => {});
        const before = child.pid ? members() : [];
        if (before.length) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
          await bounded((async () => {
            while (members().length) await delay(40);
          })(), 'browser process group exit', 8000);
        }
        return { before, remaining: [] };
      },
    };
  }

  const supervisor = spawn('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fileURLToPath(new URL('./browser-job.ps1', import.meta.url)),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostics = '';
  supervisor.stderr.setEncoding('utf8');
  supervisor.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-6000); });
  let pipeFailure;
  supervisor.stdin.on('error', (error) => { pipeFailure = error; });
  const closed = new Promise((done) => supervisor.once('close', (code) => done(code)));
  // Keep the spawn failure available without waiting for a request timeout.
  supervisor.on('error', (error) => { pipeFailure = error; });
  const lines = createInterface({ input: supervisor.stdout })[Symbol.asyncIterator]();
  async function readResponse(label) {
    const result = await bounded(lines.next(), label, 15000);
    if (result.done) {
      await closed;
      throw Error(diagnostics.trim() || pipeFailure?.message || 'Browser job supervisor exited without a reply');
    }
    return JSON.parse(result.value);
  }

  supervisor.stdin.write(JSON.stringify({ exe, args, cwd }) + '\n', 'utf8');
  const ready = readResponse('browser job startup').then(({ pid }) => pid);
  let tail = ready;
  function request(command) {
    const result = tail.then(() => {
      if (pipeFailure) throw pipeFailure;
      supervisor.stdin.write(command + '\n');
      return readResponse('browser job ' + command);
    });
    tail = result;
    return result;
  }
  return {
    ready,
    status: () => request('status'),
    stopRoot: () => request('stop-root'),
    async close() {
      try {
        const outcome = await request('close');
        supervisor.stdin.end();
        const code = await bounded(closed, 'browser job supervisor exit', 4000);
        if (code !== 0 || outcome.remaining.length) throw Error('Browser job cleanup failed: ' + diagnostics);
        return outcome;
      } catch (error) {
        // EOF requests cleanup even if the runner is interrupted. Closing the job handle
        // is a final containment mechanism; without the reply we cannot certify zero members.
        supervisor.stdin.end();
        await bounded(closed, 'browser job supervisor fallback exit', 12000).catch(() => supervisor.kill());
        throw error;
      }
    },
  };
}

export async function removeBrowserWork(work) {
  const target = resolve(work);
  const normalize = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
  if (normalize(dirname(target)) !== normalize(resolve(tmpdir())) ||
      !/^roundtable-browser-[A-Za-z0-9]{6}$/.test(basename(target))) {
    throw Error('Refusing to remove unverified browser test directory: ' + target);
  }
  const info = await lstat(target).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Unexpected browser test directory: ' + target);
  await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  await lstat(target).then(() => {
    throw Error('Browser test directory still exists: ' + target);
  }, (error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export function onceAsync(action) {
  let result;
  return () => result ??= Promise.resolve().then(action);
}

export async function withCleanup(run, cleanup) {
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      console.error('[browser cleanup]', error);
      if (!failed) throw error;
    }
  }
}
