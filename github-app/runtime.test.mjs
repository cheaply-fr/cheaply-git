import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateGitHubAppRuntime } from './runtime.mjs';
import { createSQLiteDeliveryStore } from './sqlite-delivery-store.mjs';

const secret = 'runtime-test-webhook-secret-with-sufficient-length-123456';

function createRuntime(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-github-runtime-'));
  const store = createSQLiteDeliveryStore(join(directory, 'state', 'queue.sqlite'));
  const runtime = createPrivateGitHubAppRuntime({
    webhookSecret: secret,
    store,
    githubReaders: {
      readInstallation: async (id) => ({ id, repository_selection: 'selected', suspended_at: null }),
      listInstallationRepositories: async () => ({ complete: true, repositories: [] }),
    },
    listApprovedRepositoryIds: async () => [],
    readBinding: async () => null,
    workerId: 'private-ci-worker-test',
    importer: { importExactEventCommit: async () => { throw new Error('no queue record expected'); } },
    checkRuns: { start: async () => null, complete: async () => null },
    createActionsClient: async () => null,
    buildWorkflowInputs: () => ({}),
    verifyArtifact: async () => null,
    ...overrides,
  });
  t.after(async () => {
    await runtime.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return runtime;
}

test('starts a protected runtime with health, signed webhook server and durable idle worker', async (t) => {
  const runtime = createRuntime(t);
  const { address } = await runtime.start({ host: '127.0.0.1', port: 0, pollIntervalMs: 60_000 });
  assert.equal(address.address, '127.0.0.1');
  assert.ok(address.port > 0);
  const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await runtime.pollOnce()).status, 'idle');
  await runtime.stop();
  await assert.rejects(runtime.start(), /start configuration is invalid/);
});

test('fails closed when the durable store or private GitHub readers are absent', () => {
  const required = {
    webhookSecret: secret,
    store: { acceptAndQueue() {}, reconcileInstallationSelection() {}, revokeInstallation() {} },
    githubReaders: { readInstallation() {}, listInstallationRepositories() {} },
    listApprovedRepositoryIds() {}, readBinding() {}, workerId: 'runtime-worker',
    importer: { importExactEventCommit() {} },
    checkRuns: { start() {}, complete() {} },
    createActionsClient() {}, buildWorkflowInputs() {}, verifyArtifact() {},
  };
  assert.throws(() => createPrivateGitHubAppRuntime({ ...required, store: null }), TypeError);
  assert.throws(() => createPrivateGitHubAppRuntime({ ...required, githubReaders: null }), TypeError);
  assert.throws(() => createPrivateGitHubAppRuntime({ ...required, workerId: 'bad worker id' }), TypeError);
});
