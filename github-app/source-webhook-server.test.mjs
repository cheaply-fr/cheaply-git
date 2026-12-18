import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSQLiteDeliveryStore } from './sqlite-delivery-store.mjs';
import { createGitHubSourceWebhookServer } from './source-webhook-server.mjs';

const secret = 'fixture-webhook-secret-with-sufficient-length-123456';
const deliveryId = '4c4a4b95-52d3-4f4f-9f35-5ddffceca600';
const installationId = 81;
const repositoryId = 17;
const sha = 'a'.repeat(40);
const binding = {
  githubRepositoryId: repositoryId, enabled: true, sourceDirection: 'github-to-cheaply-git',
  allowedPushRefs: ['refs/heads/main'], allowedPullRequestBaseRefs: ['refs/heads/main'],
};

function signed(payload, id = deliveryId, event = 'push') {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return {
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': id,
      'x-github-event': event,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`,
    },
  };
}

test('HTTP webhook verifies and queues one private push durably, then deduplicates retry', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-source-webhook-'));
  const store = createSQLiteDeliveryStore(join(directory, 'state', 'deliveries.sqlite'));
  const server = createGitHubSourceWebhookServer({
    webhookSecret: secret,
    store,
    readInstallation: async (id) => ({ id, repository_selection: 'selected' }),
    listInstallationRepositories: async () => ({ complete: true, repositories: [{ id: repositoryId, private: true, archived: false, fork: false }] }),
    listApprovedRepositoryIds: async () => [repositoryId],
    readBinding: async () => binding,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const url = `http://127.0.0.1:${server.address().port}/github/webhook`;
  const payload = { installation: { id: installationId }, repository: { id: repositoryId }, after: sha, ref: 'refs/heads/main' };
  const request = signed(payload);

  const first = await fetch(url, { method: 'POST', headers: request.headers, body: request.rawBody });
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { status: 'queued', deliveryId });
  assert.equal(store.get(deliveryId).status, 'queued');
  assert.equal(store.get(deliveryId).commitSha, sha);
  assert.equal(store.get(deliveryId).ref, 'refs/heads/main');

  const duplicate = await fetch(url, { method: 'POST', headers: request.headers, body: request.rawBody });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { status: 'duplicate', deliveryId });
  assert.equal(store.get(deliveryId).claimCount, 0);
});

test('public downgrade is rejected against fresh GitHub metadata without queueing', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-source-webhook-public-'));
  const store = createSQLiteDeliveryStore(join(directory, 'state', 'deliveries.sqlite'));
  const server = createGitHubSourceWebhookServer({
    webhookSecret: secret,
    store,
    readInstallation: async (id) => ({ id, repository_selection: 'selected' }),
    listInstallationRepositories: async () => ({ complete: true, repositories: [{ id: repositoryId, private: true, archived: false, fork: false }] }),
    listApprovedRepositoryIds: async () => [repositoryId],
    listInstallationRepositories: async () => ({ complete: true, repositories: [{ id: repositoryId, private: false, archived: false, fork: false }] }),
    readBinding: async () => binding,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const url = `http://127.0.0.1:${server.address().port}/github/webhook`;
  const request = signed({ installation: { id: installationId }, repository: { id: repositoryId }, after: sha });
  const response = await fetch(url, { method: 'POST', headers: request.headers, body: request.rawBody });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'source_not_authorized' });
  assert.equal(store.get(deliveryId), null);
});

test('signed installation deletion revokes its private repo binding through the same webhook endpoint', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-installation-webhook-'));
  const store = createSQLiteDeliveryStore(join(directory, 'state', 'deliveries.sqlite'));
  store.registerPrivateBinding({
    installationId,
    githubRepository: { id: repositoryId, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr', private: true, archived: false, fork: false },
    installationRepositoryIds: [repositoryId],
    cheaplyGitRepository: { id: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr', private: true },
    workflowId: 'ci.yml', allowedPushRefs: ['refs/heads/main'], allowedPullRequestBaseRefs: [],
    approvedBy: 'faresd',
    verification: { githubRepositoryVerifiedAt: 990, cheaplyGitRepositoryVerifiedAt: 995, installationVerifiedAt: 998 },
    now: 1000,
  });
  const server = createGitHubSourceWebhookServer({
    webhookSecret: secret, store,
    readInstallation: async (id) => ({ id, repository_selection: 'selected', suspended_at: null }),
    listInstallationRepositories: async () => ({ complete: true, repositories: [{ id: repositoryId, private: true }] }),
    listApprovedRepositoryIds: async () => [repositoryId],
    readBinding: async () => binding,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const request = signed({ action: 'deleted', installation: { id: installationId } }, deliveryId, 'installation');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/github/webhook`, {
    method: 'POST', headers: request.headers, body: request.rawBody,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'revoked', deliveryId });
  assert.equal(store.getPrivateBinding(repositoryId).enabled, false);
  assert.equal(store.get(deliveryId), null);
});
