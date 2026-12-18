import { validatePrivateInstallation } from './private-repository-policy.mjs';
import { parseVerifiedGitHubDelivery } from './webhook-auth.mjs';

export class InstallationDeliveryError extends Error {
  constructor(code) {
    super('GitHub App installation event was not accepted.');
    this.name = 'InstallationDeliveryError';
    this.code = code;
  }
}

function fail(code) { throw new InstallationDeliveryError(code); }

/** Process signed lifecycle events using fresh GitHub metadata; never enable a binding from a webhook payload. */
export async function reconcileGitHubInstallationEvent({
  rawBody,
  signature,
  event,
  deliveryId,
  webhookSecret,
  store,
  readInstallation,
  listInstallationRepositories,
  listApprovedRepositoryIds,
  now = () => Date.now(),
}) {
  const delivery = parseVerifiedGitHubDelivery({ rawBody, signature, event, deliveryId, secret: webhookSecret });
  if (!['installation', 'installation_repositories'].includes(event)) fail('installation_event_invalid');
  const installationId = delivery.payload.installation?.id;
  const action = delivery.payload.action;
  if (!Number.isSafeInteger(installationId) || installationId <= 0 || typeof action !== 'string' || action.length > 64 ||
      !store || typeof store.reconcileInstallationSelection !== 'function' || typeof store.revokeInstallation !== 'function') {
    fail('installation_identity_invalid');
  }
  const timestamp = now();
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) fail('installation_clock_invalid');

  if (event === 'installation' && action === 'deleted') {
    const repositoryIds = store.revokeInstallation(installationId, timestamp);
    return Object.freeze({ status: repositoryIds.length ? 'revoked' : 'ignored', deliveryId, installationId, revokedRepositoryIds: repositoryIds });
  }
  if (event === 'installation' && action === 'suspend') {
    const repositoryIds = store.revokeInstallation(installationId, timestamp);
    return Object.freeze({ status: repositoryIds.length ? 'revoked' : 'ignored', deliveryId, installationId, revokedRepositoryIds: repositoryIds });
  }
  if ((event === 'installation' && !['created', 'new_permissions_accepted', 'suspend', 'unsuspend'].includes(action)) ||
      (event === 'installation_repositories' && !['added', 'removed'].includes(action))) {
    return Object.freeze({ status: 'ignored', deliveryId, installationId });
  }
  if (typeof readInstallation !== 'function' || typeof listInstallationRepositories !== 'function' ||
      typeof listApprovedRepositoryIds !== 'function') fail('installation_readers_missing');

  const [installation, page, approvals] = await Promise.all([
    readInstallation(installationId),
    listInstallationRepositories(installationId),
    listApprovedRepositoryIds(installationId),
  ]);
  if (!installation || installation.id !== installationId ||
      !page || page.complete !== true || !Array.isArray(page.repositories) || !Array.isArray(approvals)) {
    fail('installation_readback_incomplete');
  }
  if (installation.suspended_at != null || installation.repository_selection !== 'selected') {
    const revoked = store.reconcileInstallationSelection({ installationId, repositoryIds: [], suspended: true, now: timestamp });
    return Object.freeze({ status: revoked.length ? 'revoked' : 'ignored', deliveryId, installationId, revokedRepositoryIds: revoked });
  }

  const selectedIds = page.repositories.map((repository) => repository?.id);
  const selectedApprovals = approvals.filter((id) => selectedIds.includes(id));
  let allowed;
  try {
    allowed = validatePrivateInstallation({
      selection: installation.repository_selection,
      repositories: page.repositories,
      approvedRepositoryIds: selectedApprovals,
    });
  } catch {
    // Unexpected public, forked, or unapproved selection disables every binding for this installation.
    const revoked = store.reconcileInstallationSelection({ installationId, repositoryIds: [], suspended: true, now: timestamp });
    return Object.freeze({ status: revoked.length ? 'revoked' : 'ignored', deliveryId, installationId, revokedRepositoryIds: revoked });
  }
  const revoked = store.reconcileInstallationSelection({ installationId, repositoryIds: allowed, now: timestamp });
  return Object.freeze({ status: revoked.length ? 'revoked' : 'ignored', deliveryId, installationId, revokedRepositoryIds: revoked });
}
