import {
  authorizePrivateDelivery,
  PrivateRepositoryPolicyError,
  validatePrivateInstallation,
} from './private-repository-policy.mjs';
import { parseVerifiedGitHubDelivery } from './webhook-auth.mjs';

export class SourceDeliveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SourceDeliveryError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new SourceDeliveryError(code, message);
}

function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sourceEvent(event, payload, repositoryId) {
  if (event === 'push') return { sha: payload.after, ref: payload.ref };
  const action = payload.action;
  if (event === 'pull_request' && ['opened', 'reopened', 'synchronize'].includes(action)) {
    if (payload.pull_request?.head?.repo?.id !== repositoryId) {
      reject('fork_not_supported', 'Pull requests from forks require a separate approved private-source policy.');
    }
    const baseRef = payload.pull_request?.base?.ref;
    return {
      sha: payload.pull_request?.head?.sha,
      ref: typeof baseRef === 'string' ? `refs/heads/${baseRef}` : null,
    };
  }
  reject('event_not_scheduled', 'This signed GitHub event action does not schedule source CI.');
}

/**
 * Freshly authorize and durably enqueue one source event. The injected API
 * readers must use GitHub App installation credentials and fully paginate the
 * installation repository list. `acceptAndQueue` must be a durable atomic
 * unique-delivery insert plus queue write; a non-atomic or in-memory adapter
 * is deliberately rejected by contract and is not supplied here.
 */
export async function acceptGitHubSourceDelivery({
  rawBody,
  signature,
  event,
  deliveryId,
  webhookSecret,
  readInstallation,
  listInstallationRepositories,
  listApprovedRepositoryIds,
  readBinding,
  acceptAndQueue,
}) {
  const delivery = parseVerifiedGitHubDelivery({
    rawBody, signature, event, deliveryId, secret: webhookSecret,
  });
  const installationId = delivery.payload.installation?.id;
  const repositoryId = delivery.payload.repository?.id;
  if (!validId(installationId) || !validId(repositoryId)) {
    reject('missing_identity', 'The signed source event has no valid installation or repository ID.');
  }
  if (typeof readInstallation !== 'function' || typeof listInstallationRepositories !== 'function' ||
      typeof listApprovedRepositoryIds !== 'function' ||
      typeof readBinding !== 'function' || typeof acceptAndQueue !== 'function') {
    reject('incomplete_adapters', 'The trusted GitHub readers and durable queue adapter are required.');
  }

  const [installation, repositoryPage, approvedRepositoryIds, binding] = await Promise.all([
    readInstallation(installationId),
    listInstallationRepositories(installationId),
    listApprovedRepositoryIds(installationId),
    readBinding(repositoryId),
  ]);
  if (!installation || installation.id !== installationId) {
    reject('installation_mismatch', 'Fresh GitHub installation metadata did not match the delivery.');
  }
  if (installation.suspended_at != null) {
    reject('installation_suspended', 'GitHub has suspended this App installation.');
  }
  if (!repositoryPage || repositoryPage.complete !== true || !Array.isArray(repositoryPage.repositories)) {
    reject('incomplete_installation_list', 'The full selected-repository list could not be verified.');
  }
  const repository = repositoryPage.repositories.find((candidate) => candidate?.id === repositoryId);
  if (!repository) {
    reject('repository_not_installed', 'Delivery repository is not in the current selected installation.');
  }

  let authorized;
  try {
    const selectedIds = validatePrivateInstallation({
      selection: installation.repository_selection,
      repositories: repositoryPage.repositories,
      approvedRepositoryIds,
    });
    const source = sourceEvent(event, delivery.payload, repositoryId);
    authorized = authorizePrivateDelivery({
      repository,
      installationRepositoryIds: selectedIds,
      binding,
      event,
      after: source.sha,
      ref: source.ref,
    });
  } catch (error) {
    if (error instanceof PrivateRepositoryPolicyError) {
      throw new SourceDeliveryError(error.code, error.message);
    }
    throw error;
  }

  const result = await acceptAndQueue({
    deliveryId,
    installationId,
    repositoryId: authorized.repositoryId,
    commitSha: authorized.commitSha,
    ref: authorized.ref,
    event: authorized.event,
    action: delivery.payload.action ?? null,
    pullRequestNumber: event === 'pull_request' ? delivery.payload.number ?? null : null,
  });
  if (!result || !['queued', 'duplicate'].includes(result.status)) {
    reject('queue_not_durable', 'The durable queue did not confirm an accepted or duplicate delivery.');
  }
  return Object.freeze({
    status: result.status,
    deliveryId,
    repositoryId: authorized.repositoryId,
    commitSha: authorized.commitSha,
    ref: authorized.ref,
    event: authorized.event,
  });
}
