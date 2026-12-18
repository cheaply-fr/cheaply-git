import { acceptGitHubSourceDelivery } from './source-delivery.mjs';
import { createGitHubWebhookServer } from './webhook-server.mjs';

export function createGitHubSourceWebhookServer({
  webhookSecret,
  store,
  readInstallation,
  listInstallationRepositories,
  listApprovedRepositoryIds,
  readRepository,
  readBinding,
  maxBodyBytes,
}) {
  if (!store || typeof store.acceptAndQueue !== 'function') {
    throw new TypeError('A persistent idempotent delivery store is required.');
  }
  const dependencies = {
    readInstallation,
    listInstallationRepositories,
    listApprovedRepositoryIds,
    readRepository,
    readBinding,
    acceptAndQueue: store.acceptAndQueue,
  };
  return createGitHubWebhookServer({
    webhookSecret,
    maxBodyBytes,
    processDelivery: (request) => acceptGitHubSourceDelivery({ ...request, ...dependencies }),
  });
}
