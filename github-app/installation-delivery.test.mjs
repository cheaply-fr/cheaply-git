import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { reconcileGitHubInstallationEvent } from './installation-delivery.mjs';

const secret = 'webhook-secret-for-installation-tests-123456';
const deliveryId = 'c0d0e95f-4f4b-4dd1-80dc-bd4a9e3f4901';
const installationId = 81;
const now = 100_000;

function signed(event, payload) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return { rawBody, signature, event, deliveryId, webhookSecret: secret, now: () => now };
}

function storeFixture() {
  const calls = [];
  return {
    calls,
    reconcileInstallationSelection(input) {
      calls.push({ kind: 'selection', input });
      return input.suspended || !input.repositoryIds.includes(17) ? [17] : [];
    },
    revokeInstallation(id, at) {
      calls.push({ kind: 'revoke', installationId: id, now: at });
      return [17];
    },
  };
}

test('revokes only repositories absent from a freshly verified selected installation', async () => {
  const store = storeFixture();
  const result = await reconcileGitHubInstallationEvent({
    ...signed('installation_repositories', {
      action: 'removed', installation: { id: installationId }, repositories_removed: [{ id: 17 }],
    }),
    store,
    readInstallation: async (id) => ({ id, repository_selection: 'selected', suspended_at: null }),
    listInstallationRepositories: async () => ({ complete: true, repositories: [
      { id: 18, private: true, archived: false, fork: false },
    ] }),
    listApprovedRepositoryIds: async () => [17, 18],
  });
  assert.deepEqual(result, { status: 'revoked', deliveryId, installationId, revokedRepositoryIds: [17] });
  assert.deepEqual(store.calls[0].input.repositoryIds, [18]);
});

test('revokes every binding on suspend, deletion, or an unexpected public/unapproved selection', async () => {
  const suspendedStore = storeFixture();
  const suspended = await reconcileGitHubInstallationEvent({
    ...signed('installation', { action: 'suspend', installation: { id: installationId } }),
    store: suspendedStore,
  });
  assert.equal(suspended.status, 'revoked');
  assert.equal(suspendedStore.calls[0].kind, 'revoke');

  const deletedStore = storeFixture();
  await reconcileGitHubInstallationEvent({
    ...signed('installation', { action: 'deleted', installation: { id: installationId } }),
    store: deletedStore,
  });
  assert.equal(deletedStore.calls[0].kind, 'revoke');

  const publicStore = storeFixture();
  const result = await reconcileGitHubInstallationEvent({
    ...signed('installation_repositories', { action: 'added', installation: { id: installationId } }),
    store: publicStore,
    readInstallation: async (id) => ({ id, repository_selection: 'selected', suspended_at: null }),
    listInstallationRepositories: async () => ({ complete: true, repositories: [
      { id: 18, private: false, archived: false, fork: false },
    ] }),
    listApprovedRepositoryIds: async () => [18],
  });
  assert.equal(result.status, 'revoked');
  assert.equal(publicStore.calls[0].input.suspended, true);
});

test('rejects forged or incomplete lifecycle evidence without mutating bindings', async () => {
  const store = storeFixture();
  const forged = signed('installation', { action: 'deleted', installation: { id: installationId } });
  forged.signature = `sha256=${'0'.repeat(64)}`;
  await assert.rejects(reconcileGitHubInstallationEvent({ ...forged, store }));
  assert.equal(store.calls.length, 0);

  await assert.rejects(reconcileGitHubInstallationEvent({
    ...signed('installation_repositories', { action: 'removed', installation: { id: installationId } }),
    store,
    readInstallation: async () => ({ id: installationId, repository_selection: 'selected', suspended_at: null }),
    listInstallationRepositories: async () => ({ complete: false, repositories: [] }),
    listApprovedRepositoryIds: async () => [],
  }));
  assert.equal(store.calls.length, 0);
});
