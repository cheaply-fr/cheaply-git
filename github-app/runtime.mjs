import { createPrivateCiWorker } from './ci-worker.mjs';
import { createGitHubSourceWebhookServer } from './source-webhook-server.mjs';

const WORKER_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Joins the independently reviewed private webhook receiver and one-claim CI
 * worker. All credential readers and repository bindings are injected by the
 * protected host adapter; this module never reads secrets from ambient env.
 */
export function createPrivateGitHubAppRuntime({
  webhookSecret,
  store,
  githubReaders,
  listApprovedRepositoryIds,
  readBinding,
  workerId,
  importer,
  checkRuns,
  createActionsClient,
  buildWorkflowInputs,
  verifyArtifact,
  now = () => Date.now(),
  maxBodyBytes,
}) {
  if (!githubReaders || typeof githubReaders.readInstallation !== 'function' ||
      typeof githubReaders.listInstallationRepositories !== 'function' ||
      typeof listApprovedRepositoryIds !== 'function' || typeof readBinding !== 'function' ||
      !WORKER_ID.test(workerId ?? '')) {
    throw new TypeError('Private GitHub App runtime adapters are incomplete.');
  }

  const server = createGitHubSourceWebhookServer({
    webhookSecret,
    store,
    readInstallation: githubReaders.readInstallation,
    listInstallationRepositories: githubReaders.listInstallationRepositories,
    listApprovedRepositoryIds,
    readBinding,
    maxBodyBytes,
  });
  const worker = createPrivateCiWorker({
    workerId,
    store,
    resolveBinding: readBinding,
    importer,
    checkRuns,
    createActionsClient,
    buildWorkflowInputs,
    verifyArtifact,
    now,
  });

  let listening = false;
  let stopped = false;
  let interval = null;
  let processing = null;

  async function pollOnce() {
    if (stopped) throw new Error('Private GitHub App runtime is stopped.');
    if (processing) return processing;
    processing = worker.processNext();
    try { return await processing; }
    finally { processing = null; }
  }

  async function start({ host = '0.0.0.0', port = 8080, pollIntervalMs = 1000 } = {}) {
    if (listening || stopped || typeof host !== 'string' || host.length < 1 || host.length > 255 ||
        !Number.isSafeInteger(port) || port < 0 || port > 65_535 ||
        !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 60_000) {
      throw new TypeError('Private GitHub App runtime start configuration is invalid.');
    }
    await new Promise((resolve, reject) => {
      const onError = (error) => { server.off('listening', onListening); reject(error); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    listening = true;
    interval = setInterval(() => { void pollOnce().catch(() => {}); }, pollIntervalMs);
    interval.unref?.();
    return Object.freeze({ address: server.address() });
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (interval !== null) clearInterval(interval);
    interval = null;
    const active = processing;
    if (listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      listening = false;
    }
    if (active) await active.catch(() => {});
    try { store.close?.(); } catch { /* Preserve shutdown completion without exposing store internals. */ }
  }

  return Object.freeze({ server, worker, start, stop, pollOnce });
}
