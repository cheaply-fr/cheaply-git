import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const lockFile = 'photo-publisher-worker.lock.sqlite';
const sqliteBusy = 5;

// Use a trusted local directory. This database holds the OS lock only; the
// request journal must use a separate database so it can write under the lock.
export async function withPublisherHostLock(lockDirectory, run) {
  if (typeof lockDirectory !== 'string' || !isAbsolute(lockDirectory) || typeof run !== 'function' ||
      !lstatSync(lockDirectory).isDirectory()) {
    throw new TypeError('Expected an existing absolute publisher lock directory and callback');
  }
  const databasePath = join(realpathSync(lockDirectory), lockFile);
  const existing = lstatSync(databasePath, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error('Expected an ordinary dedicated publisher lock file');
  }

  const database = new DatabaseSync(databasePath);
  try {
    database.exec('PRAGMA busy_timeout = 0');
    try { database.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if (error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === sqliteBusy) {
        return { acquired: false };
      }
      throw error;
    }

    try {
      if (database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        throw new Error('The publisher lock file must be separate from the request journal');
      }
      return { acquired: true, result: await run() };
    } finally { database.exec('ROLLBACK'); }
  } finally { database.close(); }
}
