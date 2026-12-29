import { acceptGitHubSourceDelivery } from './source-delivery.mjs';
import { reconcileGitHubInstallationEvent } from './installation-delivery.mjs';
import { createGitHubWebhookServer } from './webhook-server.mjs';

export function createGitHubSourceWebhookServer({
  webhookSecret,
  store,
  readInstallation,
  listInstallationRepositories,
  listApprovedRepositoryIds,
  readBinding,
  maxBodyBytes,
}) {
  if (!store || typeof store.acceptAndQueue !== 'function' ||
      typeof store.reconcileInstallationSelection !== 'function' || typeof store.revokeInstallation !== 'function') {
    throw new TypeError('A persistent delivery and installation-revocation store is required.');
  }
  const dependencies = {
    readInstallation,
    listInstallationRepositories,
    listApprovedRepositoryIds,
    readBinding,
    acceptAndQueue: store.acceptAndQueue,
  };
  return createGitHubWebhookServer({
    webhookSecret,
    maxBodyBytes,
    processDelivery: (request) => ['installation', 'installation_repositories'].includes(request.event)
      ? reconcileGitHubInstallationEvent({ ...request, store, readInstallation, listInstallationRepositories, listApprovedRepositoryIds })
      : acceptGitHubSourceDelivery({ ...request, ...dependencies }),
  });
}
