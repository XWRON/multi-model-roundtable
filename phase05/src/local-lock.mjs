import fs from 'node:fs';
import path from 'node:path';

// A separate SQLite file keeps the process lock independent of meeting writes.
export function acquireLocalLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const lock = new DatabaseSync(file);
  try {
    lock.exec('PRAGMA busy_timeout = 0');
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if ((error.errcode & 255) === 5) {
      throw new Error('本机圆桌后端已运行，请先停止现有实例。', { cause: error });
    }
    throw error;
  }
  return () => lock.close();
}
