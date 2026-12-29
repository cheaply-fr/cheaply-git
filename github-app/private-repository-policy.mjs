const PRIVATE_SELECTION = 'selected';
const SHA_PATTERN = /^(?!0{40}$)[0-9a-f]{40}$/i;

export class PrivateRepositoryPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PrivateRepositoryPolicyError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new PrivateRepositoryPolicyError(code, message);
}

function repositoryId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Validate GitHub's freshly fetched installation repository list against the
 * explicitly approved private repository IDs. `repositories` must come from
 * the authenticated GitHub installation-repositories API, not a browser or
 * webhook payload.
 */
export function validatePrivateInstallation({ selection, repositories, approvedRepositoryIds }) {
  if (selection !== PRIVATE_SELECTION) {
    reject('selection_not_private', 'The App must use selected-repository installation access.');
  }
  if (!Array.isArray(repositories) || repositories.length === 0) {
    reject('empty_selection', 'At least one approved private repository must be selected.');
  }
  if (!Array.isArray(approvedRepositoryIds) || approvedRepositoryIds.length === 0 ||
      approvedRepositoryIds.some((id) => !repositoryId(id))) {
    reject('invalid_approval', 'The private repository approval list is missing or invalid.');
  }

  const approved = new Set(approvedRepositoryIds);
  const seen = new Set();
  for (const repository of repositories) {
    if (!repository || !repositoryId(repository.id)) {
      reject('invalid_repository', 'GitHub returned a repository without a valid numeric ID.');
    }
    if (seen.has(repository.id)) {
      reject('duplicate_repository', 'GitHub returned the same repository more than once.');
    }
    seen.add(repository.id);
    if (repository.private !== true) {
      reject('repository_not_private', `Repository ${repository.id} is not verified private.`);
    }
    if (repository.archived === true || repository.fork === true) {
      reject('repository_ineligible', `Repository ${repository.id} is archived or is a fork.`);
    }
    if (!approved.has(repository.id)) {
      reject('repository_not_approved', `Repository ${repository.id} has no owner-approved binding.`);
    }
  }

  for (const id of approved) {
    if (!seen.has(id)) {
      reject('approved_repository_missing', `Approved private repository ${id} is not in the installation selection.`);
    }
  }

  return Object.freeze([...seen].sort((a, b) => a - b));
}

/**
 * Fail-closed gate for a webhook delivery. The caller must first verify the
 * webhook signature and fetch the current repository metadata and current
 * installation repository list from GitHub. Payload fields alone are not
 * authoritative for visibility or installation membership.
 */
export function authorizePrivateDelivery({
  repository,
  installationRepositoryIds,
  binding,
  event,
  after,
  ref,
}) {
  if (!repository || !repositoryId(repository.id) || repository.private !== true ||
      repository.archived === true || repository.fork === true) {
    reject('repository_not_private', 'Delivery repository is not eligible as a private source.');
  }
  if (!Array.isArray(installationRepositoryIds) ||
      !installationRepositoryIds.includes(repository.id)) {
    reject('repository_not_installed', 'Delivery repository is not in the current selected installation.');
  }
  if (!binding || binding.githubRepositoryId !== repository.id ||
      binding.enabled !== true || binding.sourceDirection !== 'github-to-cheaply-git') {
    reject('binding_mismatch', 'No enabled exact-repository GitHub-to-Cheaply-Git binding exists.');
  }
  if (!['push', 'pull_request'].includes(event)) {
    reject('event_not_supported', 'Only configured source events can schedule CI.');
  }
  if (event === 'push' &&
      (typeof ref !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/.test(ref) ||
       !Array.isArray(binding.allowedPushRefs) || !binding.allowedPushRefs.includes(ref))) {
    reject('ref_not_authorized', 'Push ref is not explicitly enabled by the repository binding.');
  }
  if (event === 'pull_request' &&
      (typeof ref !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/.test(ref) ||
       !Array.isArray(binding.allowedPullRequestBaseRefs) || !binding.allowedPullRequestBaseRefs.includes(ref))) {
    reject('ref_not_authorized', 'Pull request base ref is not explicitly enabled by the repository binding.');
  }
  if (typeof after !== 'string' || !SHA_PATTERN.test(after)) {
    reject('invalid_commit', 'The delivery does not identify a full commit SHA.');
  }
  return Object.freeze({ repositoryId: repository.id, commitSha: after.toLowerCase(), event, ref });
}
