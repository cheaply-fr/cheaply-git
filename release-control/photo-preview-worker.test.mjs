import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startPhotoPreviewWorker } from './photo-preview-worker.mjs';

test('ticks sequentially with the selected pause after work completes', { timeout: 5000 }, async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const calls = [];
  const worker = {
    async tick() {
      calls.push('tick');
      if (calls.length === 1) await first.promise;
      else second.resolve();
    },
    async close() { calls.push('close'); },
  };
  assert.deepEqual(calls, []);
  const lifecycle = startPhotoPreviewWorker({ worker, intervalMs: 250 });
  try {
    assert.deepEqual(calls, ['tick']);
    await delay(300);
    assert.deepEqual(calls, ['tick']);
    const finishedAt = performance.now();
    first.resolve();
    await second.promise;
    assert.ok(performance.now() - finishedAt >= 225, 'The interval starts after the active tick settles');
    assert.deepEqual(calls, ['tick', 'tick']);
  } finally {
    first.resolve();
    await lifecycle.stop();
  }
  assert.deepEqual(await lifecycle.done, { status: 'stopped' });
  assert.deepEqual(calls, ['tick', 'tick', 'close']);
});

test('stopping waits for active work and closes the runtime once', async () => {
  const inFlight = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let closes = 0;
  let finished = false;
  const worker = {
    tick: () => inFlight.promise,
    close() {
      closes++;
      closing.resolve();
      return closed.promise;
    },
  };
  const lifecycle = startPhotoPreviewWorker({ worker });
  assert.equal(lifecycle.stop(), lifecycle.done);
  assert.equal(lifecycle.stop(), lifecycle.done);
  void lifecycle.done.then(() => { finished = true; });
  assert.equal(closes, 0);
  inFlight.resolve();
  await closing.promise;
  assert.equal(closes, 1);
  assert.equal(finished, false);
  closed.resolve();
  assert.deepEqual(await lifecycle.done, { status: 'stopped' });
  assert.equal(closes, 1);
});

test('external cancellation skips startup or interrupts the wait between ticks', async () => {
  for (const cancelledBeforeStart of [true, false]) {
    const cancel = new AbortController();
    let ticks = 0;
    let closes = 0;
    const worker = { tick() { ticks++; }, close() { closes++; } };
    if (cancelledBeforeStart) cancel.abort();
    const lifecycle = startPhotoPreviewWorker({ worker, signal: cancel.signal, intervalMs: 10_000 });
    await Promise.resolve();
    cancel.abort();
    assert.deepEqual(await lifecycle.done, { status: 'stopped' });
    assert.equal(ticks, cancelledBeforeStart ? 0 : 1);
    assert.equal(closes, 1);
  }
});

test('an unexpected tick error ends the loop and reports sanitized failures', async () => {
  const notices = [];
  let ticks = 0;
  let closes = 0;
  const hidden = 'private-fixture-token-and-path';
  const lifecycle = startPhotoPreviewWorker({
    worker: {
      async tick() { ticks++; throw new Error(hidden); },
      async close() { closes++; throw new Error(hidden); },
    },
    async onError(notice) {
      notices.push(notice);
      throw new Error('Fixture logger unavailable');
    },
  });
  assert.deepEqual(await lifecycle.done, { status: 'failed', phase: 'tick' });
  assert.deepEqual(notices, [
    { phase: 'tick', message: 'Photo preview worker stopped after a publisher tick failed' },
    { phase: 'close', message: 'Photo preview worker could not close the publisher' },
  ]);
  assert.doesNotMatch(JSON.stringify(notices), /private-fixture/);
  assert.equal(ticks, 1);
  assert.equal(closes, 1);
});

test('invalid start arguments and a second lifecycle are rejected', async () => {
  const cancel = new AbortController();
  let closes = 0;
  const worker = {
    async tick() { assert.fail('No tick expected'); },
    async close() { closes++; },
  };
  for (const options of [{ intervalMs: 0 }, { intervalMs: 10_001 }, { intervalMs: 250.5 },
    { onError: null }, { signal: 'cancel' }, { worker: { tick() {} } }]) {
    assert.throws(() => startPhotoPreviewWorker({ worker, ...options }), /configured runtime/);
  }
  assert.equal(closes, 0);
  cancel.abort();
  const lifecycle = startPhotoPreviewWorker({ worker, signal: cancel.signal });
  assert.throws(() => startPhotoPreviewWorker({ worker }), /already has a lifecycle/);
  assert.deepEqual(await lifecycle.stop(), { status: 'stopped' });
  assert.equal(closes, 1);
});
