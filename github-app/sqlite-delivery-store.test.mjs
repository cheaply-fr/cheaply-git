import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSQLiteDeliveryStore, DeliveryStoreError } from './sqlite-delivery-store.mjs';

const deliveryId = '4c4a4b95-52d3-4f4f-9f35-5ddffceca600';
const base = {
  deliveryId,
  installationId: 81,
  repositoryId: 17,
  commitSha: 'a'.repeat(40),
  ref: 'refs/heads/main',
  event: 'push',
  action: null,
  pullRequestNumber: null,
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-github-app-store-'));
  const filename = join(directory, 'state', 'deliveries.sqlite');
  const store = createSQLiteDeliveryStore(filename);
  t.after(() => {
    try { store.close(); } catch { /* Test may have closed or reopened it. */ }
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, filename, store };
}

function rejectsCode(fn, code) {
  assert.throws(fn, (error) => error instanceof DeliveryStoreError && error.code === code);
}

const bindingInput = {
  installationId: 81,
  githubRepository: { id: 17, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr', private: true, archived: false, fork: false },
  installationRepositoryIds: [17, 18],
  cheaplyGitRepository: { id: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr', private: true },
  workflowId: 'ci.yml',
  allowedPushRefs: ['refs/heads/main'],
  allowedPullRequestBaseRefs: ['refs/heads/main'],
  approvedBy: 'faresd',
  verification: { githubRepositoryVerifiedAt: 990, cheaplyGitRepositoryVerifiedAt: 995, installationVerifiedAt: 998 },
  now: 1000,
};

test('stores only fresh owner-approved private GitHub to private Gitea bindings', (t) => {
  const { store } = fixture(t);
  const saved = store.registerPrivateBinding(bindingInput);
  assert.deepEqual(saved, {
    githubRepositoryId: 17, installationId: 81,
    githubOwner: 'cheaply-fr', githubRepositoryName: 'pdfeditor-cheaply-fr', private: true,
    cheaplyGitRepositoryId: 31, cheaplyGitOwner: 'cheaply-fr', cheaplyGitRepositoryName: 'pdfeditor-cheaply-fr', cheaplyGitPrivate: true,
    sourceDirection: 'github-to-cheaply-git', workflowId: 'ci.yml',
    allowedPushRefs: ['refs/heads/main'], allowedPullRequestBaseRefs: ['refs/heads/main'],
    enabled: true, approvedBy: 'faresd', updatedAt: 1000,
  });
  assert.deepEqual(store.getPrivateBinding(17), saved);
});

test('refuses public, unselected, stale, malformed, or ambiguous repository bindings', (t) => {
  const { store } = fixture(t);
  for (const invalid of [
    { githubRepository: { ...bindingInput.githubRepository, private: false } },
    { cheaplyGitRepository: { ...bindingInput.cheaplyGitRepository, private: false } },
    { installationRepositoryIds: [18] },
    { now: 100_000, verification: { githubRepositoryVerifiedAt: 1, cheaplyGitRepositoryVerifiedAt: 99_995, installationVerifiedAt: 99_998 } },
    { allowedPushRefs: ['refs/heads/main', 'refs/heads/main'] },
    { allowedPushRefs: [], allowedPullRequestBaseRefs: [] },
  ]) {
    rejectsCode(() => store.registerPrivateBinding({ ...bindingInput, ...invalid }), 'binding_not_private_or_approved');
  }
  store.registerPrivateBinding(bindingInput);
  rejectsCode(() => store.registerPrivateBinding({
    ...bindingInput,
    githubRepository: { ...bindingInput.githubRepository, id: 18, name: 'second-repo' },
  }), 'binding_conflict');
});

test('revokes a binding when its repository leaves the selected installation or the installation is suspended', (t) => {
  const { store } = fixture(t);
  store.registerPrivateBinding(bindingInput);
  assert.deepEqual(store.reconcileInstallationSelection({ installationId: 81, repositoryIds: [18], now: 2000 }), [17]);
  assert.equal(store.getPrivateBinding(17).enabled, false);

  store.registerPrivateBinding({ ...bindingInput, now: 3000,
    verification: { githubRepositoryVerifiedAt: 2990, cheaplyGitRepositoryVerifiedAt: 2995, installationVerifiedAt: 2998 },
  });
  assert.deepEqual(store.reconcileInstallationSelection({ installationId: 81, repositoryIds: [17, 18], suspended: true, now: 4000 }), [17]);
  assert.equal(store.getPrivateBinding(17).enabled, false);
});

test('durably queues a delivery and returns the same record after reopening', (t) => {
  const { filename, store } = fixture(t);
  assert.deepEqual(store.acceptAndQueue(base, 1234), { status: 'queued' });
  assert.deepEqual(store.get(deliveryId), {
    deliveryId, installationId: 81, repositoryId: 17, commitSha: 'a'.repeat(40), ref: 'refs/heads/main',
    event: 'push', action: null, pullRequestNumber: null, status: 'queued', createdAt: 1234,
    claimCount: 0, workerId: null, leaseExpiresAt: null, checkRunId: null, dispatchStartedAt: null,
    runId: null, lastErrorCode: null,
  });
  store.close();
  const reopened = createSQLiteDeliveryStore(filename);
  assert.equal(reopened.get(deliveryId).status, 'queued');
  reopened.close();
});

test('delivery ID is idempotent and cannot be reused for a different source tuple', (t) => {
  const { store } = fixture(t);
  assert.equal(store.acceptAndQueue(base, 100).status, 'queued');
  assert.equal(store.acceptAndQueue(base, 200).status, 'duplicate');
  rejectsCode(() => store.acceptAndQueue({ ...base, commitSha: 'b'.repeat(40) }, 300), 'delivery_conflict');
  rejectsCode(() => store.acceptAndQueue({ ...base, ref: 'refs/heads/feature' }, 400), 'delivery_conflict');
  assert.equal(store.get(deliveryId).commitSha, 'a'.repeat(40));
});

test('concurrent store connections accept one unique delivery only', (t) => {
  const { filename, store } = fixture(t);
  const other = createSQLiteDeliveryStore(filename);
  try {
    const results = [store.acceptAndQueue(base, 100), other.acceptAndQueue(base, 101)];
    assert.deepEqual(results.map((result) => result.status).sort(), ['duplicate', 'queued']);
  } finally {
    other.close();
    store.close();
  }
});

test('claim lease is exclusive, recoverable after expiry, and bound to its worker', (t) => {
  const { store } = fixture(t);
  store.acceptAndQueue(base, 100);
  const first = store.claimNext('worker-one', { now: 1000, leaseMs: 2000 });
  assert.equal(first.status, 'claimed');
  assert.equal(store.claimNext('worker-two', { now: 2000, leaseMs: 2000 }), null);
  rejectsCode(() => store.complete(deliveryId, 'worker-two', { runId: 'native-1' }), 'claim_mismatch');
  const second = store.claimNext('worker-two', { now: 3000, leaseMs: 2000 });
  assert.equal(second.workerId, 'worker-two');
  assert.equal(second.claimCount, 2);
  rejectsCode(() => store.complete(deliveryId, 'worker-one', { runId: 'native-1' }), 'claim_mismatch');
  const done = store.complete(deliveryId, 'worker-two', { runId: 'native-1' });
  assert.equal(done.status, 'completed');
  assert.equal(done.runId, 'native-1');
  assert.equal(store.claimNext('worker-three', { now: 10_000 }), null);
});

test('releasing a claim requeues it without losing delivery identity', (t) => {
  const { store } = fixture(t);
  store.acceptAndQueue(base, 100);
  store.claimNext('worker-one', { now: 1000 });
  const released = store.release(deliveryId, 'worker-one', 'upstream_unavailable');
  assert.equal(released.status, 'queued');
  assert.equal(released.lastErrorCode, 'upstream_unavailable');
  assert.equal(store.claimNext('worker-two', { now: 2000 }).claimCount, 2);
});

test('persists Check Run and dispatch intent once, then reconciles instead of duplicating after restart', (t) => {
  const { filename, store } = fixture(t);
  store.acceptAndQueue(base, 100);
  const first = store.claimNext('worker-one', { now: 1000, leaseMs: 2000 });
  rejectsCode(() => store.beginDispatch(deliveryId, 'worker-one', 1100), 'check_run_required');
  store.recordCheckRun(deliveryId, 'worker-one', 505);
  const intent = store.beginDispatch(deliveryId, 'worker-one', 1200);
  assert.equal(intent.started, true);
  assert.equal(intent.record.dispatchStartedAt, 1200);
  assert.equal(store.beginDispatch(deliveryId, 'worker-one', 1300).started, false);
  store.close();

  const reopened = createSQLiteDeliveryStore(filename);
  assert.equal(reopened.get(deliveryId).checkRunId, 505);
  assert.equal(reopened.get(deliveryId).dispatchStartedAt, 1200);
  assert.equal(reopened.get(deliveryId).runId, null);
  const retry = reopened.claimNext('worker-two', { now: 3000, leaseMs: 2000 });
  assert.equal(retry.claimCount, 2);
  assert.equal(retry.dispatchStartedAt, 1200);
  assert.equal(reopened.beginDispatch(deliveryId, 'worker-two', 3100).started, false);
  assert.equal(reopened.recordRunId(deliveryId, 'worker-two', 812).runId, '812');
  rejectsCode(() => reopened.recordRunId(deliveryId, 'worker-two', 813), 'run_id_conflict');
  const completed = reopened.complete(deliveryId, 'worker-two', { errorCode: 'reconciled_failure' });
  assert.equal(completed.runId, '812');
  reopened.close();
});

test('upgrades an existing v1 queue table by adding restart-safe execution columns', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-github-app-v1-store-'));
  const filename = join(directory, 'deliveries.sqlite');
  const old = new DatabaseSync(filename);
  old.exec(`CREATE TABLE github_ci_deliveries (
    delivery_id TEXT PRIMARY KEY,
    installation_id INTEGER NOT NULL CHECK (installation_id > 0),
    repository_id INTEGER NOT NULL CHECK (repository_id > 0),
    commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40),
    ref TEXT NOT NULL CHECK (substr(ref, 1, 11) = 'refs/heads/' AND length(ref) <= 250),
    event TEXT NOT NULL CHECK (event IN ('push', 'pull_request')),
    action TEXT,
    pull_request_number INTEGER CHECK (pull_request_number IS NULL OR pull_request_number > 0),
    status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
    created_at INTEGER NOT NULL,
    claim_count INTEGER NOT NULL DEFAULT 0 CHECK (claim_count >= 0),
    worker_id TEXT,
    lease_expires_at INTEGER,
    run_id TEXT,
    last_error_code TEXT,
    CHECK ((status = 'claimed' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL) OR
           (status != 'claimed' AND worker_id IS NULL AND lease_expires_at IS NULL))
  ) STRICT;`);
  old.close();
  const store = createSQLiteDeliveryStore(filename);
  t.after(() => {
    try { store.close(); } catch { /* Test may have closed it. */ }
    rmSync(directory, { recursive: true, force: true });
  });
  const migrated = store.acceptAndQueue(base, 500);
  assert.equal(migrated.status, 'queued');
  assert.equal(store.get(deliveryId).checkRunId, null);
  assert.equal(store.get(deliveryId).dispatchStartedAt, null);
});

test('rejects invalid persistence paths and malformed queue records', () => {
  rejectsCode(() => createSQLiteDeliveryStore(':memory:'), 'invalid_database_path');
  rejectsCode(() => createSQLiteDeliveryStore('relative.sqlite'), 'invalid_database_path');
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-github-app-invalid-'));
  const store = createSQLiteDeliveryStore(join(directory, 'db.sqlite'));
  try {
    rejectsCode(() => store.acceptAndQueue({ ...base, repositoryId: -1 }), 'invalid_record');
    rejectsCode(() => store.acceptAndQueue({ ...base, commitSha: '0'.repeat(40) }), 'invalid_record');
    rejectsCode(() => store.claimNext('worker', { now: 0, leaseMs: 999 }), 'invalid_claim');
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
