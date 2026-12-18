import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSQLiteDeliveryStore } from './sqlite-delivery-store.mjs';
import { createPrivateCiWorker } from './ci-worker.mjs';

const now = Date.parse('2026-12-18T12:00:00Z');
const deliveryId = '4c4a4b95-52d3-4f4f-9f35-5ddffceca600';
const sha = 'a'.repeat(40);
const record = {
  deliveryId, installationId: 81, repositoryId: 17, commitSha: sha,
  ref: 'refs/heads/main', event: 'push', action: null, pullRequestNumber: null,
};
const binding = {
  enabled: true, private: true, sourceDirection: 'github-to-cheaply-git',
  installationId: 81, githubRepositoryId: 17, githubOwner: 'cheaply-fr', githubRepositoryName: 'pdfeditor-cheaply-fr',
  cheaplyGitRepositoryId: 31, cheaplyGitOwner: 'cheaply-fr', cheaplyGitRepositoryName: 'pdfeditor-cheaply-fr',
  workflowId: 'ci.yml',
};
const source = { repositoryId: 17, cheaplyGitRepositoryId: 31, commitSha: sha, ref: `refs/heads/ci/github/17/${deliveryId}`, status: 'imported' };
const expected = { repositoryId: 31, workflowId: 'ci.yml', ref: source.ref, commitSha: sha };
const run = (changes = {}) => ({ ...expected, runId: 42, attempt: 1, status: 'success', conclusion: 'success', ...changes });
const evidence = {
  verified: true, artifactId: 77, artifactDigest: `sha256:${'b'.repeat(64)}`,
  repositoryId: 31, commitSha: sha, runId: 42, runAttempt: 1,
  summary: `Run 42 artifact sha256:${'b'.repeat(64)} verified.`,
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-private-ci-worker-'));
  const store = createSQLiteDeliveryStore(join(directory, 'queue.sqlite'));
  store.acceptAndQueue(record, now - 1000);
  t.after(() => {
    try { store.close(); } catch { /* The test may have closed it. */ }
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

function harness(t, overrides = {}) {
  const store = fixture(t);
  const calls = { checksStarted: 0, checksCompleted: [], imports: 0, dispatches: 0, finds: 0, reads: 0, artifacts: 0 };
  const runs = [];
  let dispatchError = null;
  let observedRun = run();
  const worker = createPrivateCiWorker({
    workerId: 'worker-photo-1', store, now: () => now,
    resolveBinding: async () => binding,
    importer: { importExactEventCommit: async () => { calls.imports += 1; return source; } },
    checkRuns: {
      start: async (identity) => {
        calls.checksStarted += 1;
        return { ...identity, checkRunId: 901 };
      },
      complete: async (result) => { calls.checksCompleted.push(result); return { status: 'completed' }; },
    },
    createActionsClient: async (resolved) => {
      assert.equal(resolved.cheaplyGitRepositoryId, 31);
      return {
        repository: { id: 31 },
        dispatchWorkflow: async (request) => {
          calls.dispatches += 1;
          assert.equal(request.repositoryId, 31);
          assert.equal(request.ref, source.ref);
          if (dispatchError) throw dispatchError;
          return { ...expected, runId: 42, expectedCommitSha: sha, event: 'workflow_dispatch' };
        },
        findWorkflowRuns: async () => { calls.finds += 1; return runs.splice(0); },
        readWorkflowRun: async ({ runId, ...identity }) => {
          calls.reads += 1;
          assert.deepEqual(identity, expected);
          return run({ ...observedRun, runId });
        },
      };
    },
    buildWorkflowInputs: () => ({ source_sha: sha }),
    verifyArtifact: async ({ run: verifiedRun }) => { calls.artifacts += 1; assert.equal(verifiedRun.runId, 42); return evidence; },
    ...overrides,
  });
  return {
    worker, store, calls, runs,
    setDispatchError(value) { dispatchError = value; },
    setObservedRun(value) { observedRun = value; },
  };
}

test('completes one exact private delivery only after artifact evidence is verified', async (t) => {
  const h = harness(t);
  const result = await h.worker.processNext();
  assert.deepEqual(result, {
    status: 'completed', deliveryId, runId: 42, artifactId: 77,
    artifactDigest: `sha256:${'b'.repeat(64)}`,
  });
  assert.equal(h.calls.dispatches, 1);
  assert.equal(h.calls.artifacts, 1);
  assert.equal(h.calls.checksCompleted[0].conclusion, 'success');
  assert.equal(h.store.get(deliveryId).status, 'completed');
});

test('keeps a lost dispatch uncertain, then reconciles it without a second dispatch', async (t) => {
  const h = harness(t);
  h.setDispatchError(new Error('response lost after server accepted dispatch'));
  assert.equal((await h.worker.processNext()).status, 'uncertain');
  const persisted = h.store.get(deliveryId);
  assert.ok(persisted.dispatchStartedAt);
  assert.equal(persisted.runId, null);
  assert.equal(persisted.status, 'queued');

  h.runs.push(run({ status: 'in_progress', conclusion: null }));
  h.setObservedRun(run({ status: 'in_progress', conclusion: null }));
  const result = await h.worker.processNext();
  assert.deepEqual(result, { status: 'running', deliveryId, runId: 42 });
  assert.equal(h.calls.dispatches, 1);
  assert.equal(h.calls.checksStarted, 1);
  assert.equal(h.store.get(deliveryId).runId, '42');
});

test('does not send a public or wrong-direction repository to source import or CI', async (t) => {
  const h = harness(t, {
    resolveBinding: async () => ({ ...binding, private: false }),
  });
  const result = await h.worker.processNext();
  assert.equal(result.status, 'retryable');
  assert.equal(result.code, 'private_binding_invalid');
  assert.equal(h.calls.imports, 0);
  assert.equal(h.calls.dispatches, 0);
  assert.equal(h.store.get(deliveryId).status, 'queued');
});

test('fails the GitHub check if native CI succeeds without exact artifact verification', async (t) => {
  const h = harness(t, { verifyArtifact: async () => ({ ...evidence, commitSha: 'c'.repeat(40) }) });
  const result = await h.worker.processNext();
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'artifact_evidence_invalid');
  assert.equal(h.calls.checksCompleted.at(-1).conclusion, 'failure');
  assert.equal(h.store.get(deliveryId).status, 'failed');
});

test('fails closed when injected artifact evidence names a different run attempt', async (t) => {
  const h = harness(t, { verifyArtifact: async () => ({ ...evidence, runAttempt: 2 }) });
  const result = await h.worker.processNext();
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'artifact_evidence_invalid');
  assert.equal(h.calls.checksCompleted.at(-1).conclusion, 'failure');
});
