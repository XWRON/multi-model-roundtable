import { performance } from 'node:perf_hooks';

export const SHUTDOWN_TIMEOUT_MS = 5000;

export function shutdownDeadline(timeoutMs = SHUTDOWN_TIMEOUT_MS) {
  return performance.now() + timeoutMs;
}

export async function withinShutdownDeadline(operation, deadline, onTimeout) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('圆桌服务关闭超时');
      error.code = 'shutdown_timeout';
      reject(error);
      onTimeout?.();
    }, Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([timedOut, Promise.resolve().then(operation)]);
  } finally {
    clearTimeout(timer);
  }
}

// Command-line processes are the last owner of the database lock. An unsafe drain
// must terminate the process so another one can recover from durable evidence.
export function installShutdown(close, { timeoutMs = SHUTDOWN_TIMEOUT_MS } = {}) {
  let stopping;
  const stop = () => {
    if (stopping) return stopping;
    const deadline = shutdownDeadline(timeoutMs);
    stopping = withinShutdownDeadline(() => close({ deadline }), deadline).catch(() => {
      process.stderr.write('圆桌服务未能安全关闭，进程将退出。\n');
      process.exit(1);
    });
    return stopping;
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  return stop;
}
