import { setTimeout as delay } from 'node:timers/promises';

const startedWorkers = new WeakSet();
const errors = Object.freeze({
  tick: 'Photo preview worker stopped after a publisher tick failed',
  wait: 'Photo preview worker stopped after its timer failed',
  close: 'Photo preview worker could not close the publisher',
});

// The host supplies an already configured private runtime. Cancellation
// interrupts the wait between ticks and lets any active provider work settle.
export function startPhotoPreviewWorker({
  worker, intervalMs = 1000, signal, onError,
} = {}) {
  if ([worker?.tick, worker?.close].some(method => typeof method !== 'function') ||
      !Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10_000 ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      (onError !== undefined && typeof onError !== 'function')) {
    throw new TypeError('Photo preview worker requires a configured runtime and a 250–10000 ms polling interval');
  }
  if (startedWorkers.has(worker)) throw new Error('Photo preview worker already has a lifecycle');
  startedWorkers.add(worker);

  const stop = new AbortController();
  const stopping = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;

  function report(phase) {
    try {
      // Observers cannot delay closure or expose an underlying adapter error.
      void Promise.resolve(onError?.(Object.freeze({ phase, message: errors[phase] }))).catch(() => {});
    } catch { /* Logging must never keep the publisher alive. */ }
    return phase;
  }

  async function run() {
    let phase = 'tick';
    let failure;
    try {
      while (!stopping.aborted) {
        phase = 'tick';
        await worker.tick();
        if (stopping.aborted) break;
        phase = 'wait';
        await delay(intervalMs, undefined, { signal: stopping });
      }
    } catch (error) {
      if (phase !== 'wait' || !stopping.aborted || error?.code !== 'ABORT_ERR') failure = report(phase);
    } finally {
      try { await worker.close(); }
      catch {
        report('close');
        failure ??= 'close';
      }
    }
    return Object.freeze(failure ? { status: 'failed', phase: failure } : { status: 'stopped' });
  }

  const done = run();
  return Object.freeze({
    done,
    stop() {
      stop.abort();
      return done;
    },
  });
}
