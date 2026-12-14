import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withPublisherHostLock } from './publisher-host-lock.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'photo-publisher-lock-'));
  t.after(async () => {
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  });
  return directory;
}

test('holds the lock while the callback is awaiting and releases it after success', async t => {
  const directory = await fixture(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = withPublisherHostLock(directory, async () => {
    entered.resolve();
    return finish.promise;
  });
  await entered.promise;
  try {
    assert.deepEqual(await withPublisherHostLock(directory, () => assert.fail('second callback entered')),
      { acquired: false });
  } finally { finish.resolve('first result'); }
  assert.deepEqual(await first, { acquired: true, result: 'first result' });
  assert.deepEqual(await withPublisherHostLock(directory, () => 'second result'),
    { acquired: true, result: 'second result' });
});

test('releases the lock when an awaited callback fails', async t => {
  const directory = await fixture(t);
  const failure = new Error('fixture callback failed');
  await assert.rejects(withPublisherHostLock(directory, async () => {
    await Promise.resolve();
    throw failure;
  }), error => error === failure);
  assert.deepEqual(await withPublisherHostLock(directory, () => 1), { acquired: true, result: 1 });
});

test('a process terminated while holding the lock cannot strand it', { timeout: 10_000 }, async t => {
  const directory = await fixture(t);
  const moduleUrl = new URL('./publisher-host-lock.mjs', import.meta.url).href;
  const code = `
    import { withPublisherHostLock } from ${JSON.stringify(moduleUrl)};
    await withPublisherHostLock(process.argv[1], () => {
      process.send('lock held');
      return new Promise(() => setInterval(() => {}, 1000));
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code, directory],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const message = await Promise.race([
      once(child, 'message').then(([value]) => value),
      exited.then(() => { throw new Error('Fixture process exited before acquiring the lock'); }),
    ]);
    assert.equal(message, 'lock held');
    assert.deepEqual(await withPublisherHostLock(directory, () => assert.fail('parent callback entered')),
      { acquired: false });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  assert.deepEqual(await withPublisherHostLock(directory, () => 'recovered'),
    { acquired: true, result: 'recovered' });
});

test('rejects a request journal accidentally placed at the lock path', async t => {
  const directory = await fixture(t);
  const database = new DatabaseSync(join(directory, 'photo-publisher-worker.lock.sqlite'));
  try { database.exec('CREATE TABLE photo_requests (id INTEGER PRIMARY KEY)'); }
  finally { database.close(); }
  await assert.rejects(withPublisherHostLock(directory, () => assert.fail('journal was used as the lock')),
    /separate from the request journal/);
});
