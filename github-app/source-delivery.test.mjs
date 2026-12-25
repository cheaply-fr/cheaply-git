import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { acceptGitHubSourceDelivery, SourceDeliveryError } from './source-delivery.mjs';

const secret = 'fixture-webhook-secret-with-sufficient-length-123456';
const repositoryId = 17;
const installationId = 81;
const sha = 'a'.repeat(40);
const repo = { id: repositoryId, private: true, archived: false, fork: false };
const binding = {
  githubRepositoryId: repositoryId, enabled: true, sourceDirection: 'github-to-cheaply-git',
  allowedPushRefs: ['refs/heads/main'], allowedPullRequestBaseRefs: ['refs/heads/main'],
};

function makeRequest(event, changes = {}) {
  const payload = {
    installation: { id: installationId },
    repository: { id: repositoryId, private: true },
    after: sha,
    ref: 'refs/heads/main',
    action: event === 'pull_request' ? 'opened' : undefined,
    number: event === 'pull_request' ? 42 : undefined,
    pull_request: event === 'pull_request' ? {
      head: { sha, repo: { id: repositoryId } }, base: { ref: 'main' },
    } : undefined,
    ...changes,
  };
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return { rawBody, signature, event, deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', webhookSecret: secret };
}

function createAdapters(overrides = {}) {
  const calls = { queue: [], reads: [] };
  return {
    calls,
    readInstallation: async (id) => { calls.reads.push('installation'); return { id, repository_selection: 'selected' }; },
    listInstallationRepositories: async () => ({ complete: true, repositories: [repo] }),
    listApprovedRepositoryIds: async () => [repositoryId],
    readBinding: async () => binding,
    acceptAndQueue: async (record) => { calls.queue.push(record); return { status: 'queued' }; },
    ...overrides,
  };
}

function run(event, adapters, changes) {
  return acceptGitHubSourceDelivery({ ...makeRequest(event, changes), ...adapters });
}

function rejectsCode(promise, code) {
  return assert.rejects(promise, (error) => error instanceof SourceDeliveryError && error.code === code);
}

test('fresh private selected installation and exact binding are required before durable enqueue', async () => {
  const adapters = createAdapters();
  const result = await run('push', adapters, {});
  assert.deepEqual(result, { status: 'queued', deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', repositoryId, commitSha: sha, ref: 'refs/heads/main', event: 'push' });
  assert.equal(adapters.calls.queue.length, 1);
  assert.deepEqual(adapters.calls.queue[0], {
    deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', installationId, repositoryId,
    commitSha: sha, ref: 'refs/heads/main', event: 'push', action: null, pullRequestNumber: null,
  });
});

test('supports only same-repository pull requests and exact full head SHA', async () => {
  const adapters = createAdapters();
  const result = await run('pull_request', adapters, {});
  assert.equal(result.event, 'pull_request');
  assert.equal(adapters.calls.queue[0].pullRequestNumber, 42);
  const fork = createAdapters();
  await rejectsCode(run('pull_request', fork, {
    pull_request: { head: { sha, repo: { id: 99 } } },
  }), 'fork_not_supported');
  assert.equal(fork.calls.queue.length, 0);
});

test('rejects a push to a branch outside the exact binding allowlist', async () => {
  const adapters = createAdapters();
  await rejectsCode(run('push', adapters, { ref: 'refs/heads/feature' }), 'ref_not_authorized');
  assert.equal(adapters.calls.queue.length, 0);
});

test('refuses public repo, all-repo installation and incomplete installation pagination', async () => {
  const publicRepo = createAdapters({ listInstallationRepositories: async () => ({ complete: true, repositories: [{ ...repo, private: false }] }) });
  await rejectsCode(run('push', publicRepo, {}), 'repository_not_private');
  assert.equal(publicRepo.calls.queue.length, 0);

  const allRepos = createAdapters({ readInstallation: async (id) => ({ id, repository_selection: 'all' }) });
  await rejectsCode(run('push', allRepos, {}), 'selection_not_private');
  assert.equal(allRepos.calls.queue.length, 0);

  const suspended = createAdapters({ readInstallation: async (id) => ({ id, repository_selection: 'selected', suspended_at: '2026-01-01T00:00:00Z' }) });
  await rejectsCode(run('push', suspended, {}), 'installation_suspended');
  assert.equal(suspended.calls.queue.length, 0);

  const incomplete = createAdapters({ listInstallationRepositories: async () => ({ complete: false, repositories: [repo] }) });
  await rejectsCode(run('push', incomplete, {}), 'incomplete_installation_list');
  assert.equal(incomplete.calls.queue.length, 0);
});

test('refuses missing or mismatched installation and repository approval', async () => {
  const wrongInstall = createAdapters({ readInstallation: async () => ({ id: 999, repository_selection: 'selected' }) });
  await rejectsCode(run('push', wrongInstall, {}), 'installation_mismatch');

  const notApproved = createAdapters({ listApprovedRepositoryIds: async () => [99] });
  await rejectsCode(run('push', notApproved, {}), 'repository_not_approved');

  const wrongBinding = createAdapters({ readBinding: async () => ({ ...binding, githubRepositoryId: 99 }) });
  await rejectsCode(run('push', wrongBinding, {}), 'binding_mismatch');
  assert.equal(wrongBinding.calls.queue.length, 0);
});

test('does not queue delete pushes, unsupported PR actions, or invalid SHA', async () => {
  const deleted = createAdapters();
  await rejectsCode(run('push', deleted, { after: '0'.repeat(40) }), 'invalid_commit');
  assert.equal(deleted.calls.queue.length, 0);

  const closed = createAdapters();
  await rejectsCode(run('pull_request', closed, { action: 'closed' }), 'event_not_scheduled');
  assert.equal(closed.calls.queue.length, 0);

  const invalidSha = createAdapters();
  await rejectsCode(run('push', invalidSha, { after: 'bad' }), 'invalid_commit');
  assert.equal(invalidSha.calls.queue.length, 0);
});

test('forged webhook signature fails before any GitHub reads or queue writes', async () => {
  const adapters = createAdapters();
  const request = makeRequest('push');
  await assert.rejects(acceptGitHubSourceDelivery({ ...request, signature: 'sha256=' + '0'.repeat(64), ...adapters }));
  assert.deepEqual(adapters.calls.reads, []);
  assert.equal(adapters.calls.queue.length, 0);
});

test('durable store must explicitly report queued or duplicate', async () => {
  const adapters = createAdapters({ acceptAndQueue: async () => ({ status: 'unknown' }) });
  await rejectsCode(run('push', adapters, {}), 'queue_not_durable');
});
