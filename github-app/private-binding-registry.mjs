import { validatePrivateInstallation } from './private-repository-policy.mjs';

const COMPONENT = /^[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,120}\.ya?ml$/i;
const ACTOR = /^[A-Za-z0-9-]{1,39}$/;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;

export class PrivateBindingRegistryError extends Error {
  constructor(code) {
    super('Private repository binding configuration was not accepted.');
    this.name = 'PrivateBindingRegistryError';
    this.code = code;
  }
}

function fail(code) { throw new PrivateBindingRegistryError(code); }

function validateBindingInput(binding) {
  if (!binding || !Number.isSafeInteger(binding.installationId) || binding.installationId <= 0 ||
      !Number.isSafeInteger(binding.githubRepositoryId) || binding.githubRepositoryId <= 0 ||
      !COMPONENT.test(binding.githubOwner ?? '') || !COMPONENT.test(binding.githubRepositoryName ?? '') ||
      !Number.isSafeInteger(binding.cheaplyGitRepositoryId) || binding.cheaplyGitRepositoryId <= 0 ||
      !COMPONENT.test(binding.cheaplyGitOwner ?? '') || !COMPONENT.test(binding.cheaplyGitRepositoryName ?? '') ||
      !WORKFLOW.test(binding.workflowId ?? '') || !Array.isArray(binding.allowedPushRefs) ||
      !Array.isArray(binding.allowedPullRequestBaseRefs) ||
      binding.allowedPushRefs.some((ref) => !REF.test(ref)) ||
      binding.allowedPullRequestBaseRefs.some((ref) => !REF.test(ref)) ||
      new Set(binding.allowedPushRefs).size !== binding.allowedPushRefs.length ||
      new Set(binding.allowedPullRequestBaseRefs).size !== binding.allowedPullRequestBaseRefs.length ||
      (binding.allowedPushRefs.length === 0 && binding.allowedPullRequestBaseRefs.length === 0) ||
      !ACTOR.test(binding.approvedBy ?? '')) {
    fail('binding_config_invalid');
  }
}

function bindingEquals(stored, approved) {
  return stored.githubRepositoryId === approved.githubRepositoryId &&
    stored.installationId === approved.installationId &&
    stored.githubOwner.toLowerCase() === approved.githubOwner.toLowerCase() &&
    stored.githubRepositoryName.toLowerCase() === approved.githubRepositoryName.toLowerCase() &&
    stored.cheaplyGitRepositoryId === approved.cheaplyGitRepositoryId &&
    stored.cheaplyGitOwner.toLowerCase() === approved.cheaplyGitOwner.toLowerCase() &&
    stored.cheaplyGitRepositoryName.toLowerCase() === approved.cheaplyGitRepositoryName.toLowerCase() &&
    stored.workflowId === approved.workflowId &&
    stored.approvedBy === approved.approvedBy &&
    JSON.stringify(stored.allowedPushRefs) === JSON.stringify(approved.allowedPushRefs) &&
    JSON.stringify(stored.allowedPullRequestBaseRefs) === JSON.stringify(approved.allowedPullRequestBaseRefs);
}

/**
 * Validates a protected operator-approved binding list against complete fresh
 * GitHub installation metadata and exact private Gitea repository readbacks.
 * This module does not read secrets or grant permissions; callers supply the
 * secret-backed repository reader and keep the binding source ACL-protected.
 */
export function createPrivateBindingRegistry({
  store,
  githubReaders,
  cheaplyGitRepositories,
  bindings,
  now = () => Date.now(),
}) {
  if (!store || typeof store.getPrivateBinding !== 'function' ||
      typeof store.registerPrivateBinding !== 'function' ||
      typeof store.reconcileInstallationSelection !== 'function' ||
      typeof githubReaders?.readInstallation !== 'function' ||
      typeof githubReaders?.listInstallationRepositories !== 'function' ||
      typeof cheaplyGitRepositories?.readRepository !== 'function' ||
      !Array.isArray(bindings) || bindings.length < 1 || bindings.length > 10_000 || typeof now !== 'function') {
    throw new TypeError('Private binding registry configuration is incomplete.');
  }
  for (const binding of bindings) validateBindingInput(binding);
  if (new Set(bindings.map((item) => item.githubRepositoryId)).size !== bindings.length ||
      new Set(bindings.map((item) => `${item.cheaplyGitRepositoryId}`)).size !== bindings.length) {
    fail('binding_mapping_ambiguous');
  }

  const immutableBindings = Object.freeze(bindings.map((binding) => Object.freeze({
    ...binding,
    allowedPushRefs: Object.freeze([...binding.allowedPushRefs]),
    allowedPullRequestBaseRefs: Object.freeze([...binding.allowedPullRequestBaseRefs]),
  })));
  const byGithubId = new Map(immutableBindings.map((binding) => [binding.githubRepositoryId, binding]));
  const approvedByInstallation = new Map();
  for (const binding of immutableBindings) {
    const ids = approvedByInstallation.get(binding.installationId) ?? [];
    ids.push(binding.githubRepositoryId);
    approvedByInstallation.set(binding.installationId, ids);
  }

  async function initialize() {
    const result = [];
    for (const [installationId, approvedIds] of approvedByInstallation) {
      const [installation, page] = await Promise.all([
        githubReaders.readInstallation(installationId),
        githubReaders.listInstallationRepositories(installationId),
      ]);
      if (!installation || installation.id !== installationId || installation.suspended_at != null ||
          !page || page.complete !== true || !Array.isArray(page.repositories)) {
        fail('installation_readback_incomplete');
      }
      let selectedIds;
      try {
        selectedIds = validatePrivateInstallation({
          selection: installation.repository_selection,
          repositories: page.repositories,
          approvedRepositoryIds: approvedIds,
        });
      } catch { fail('installation_selection_not_approved_private'); }

      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp <= 0) fail('registry_clock_invalid');
      store.reconcileInstallationSelection({ installationId, repositoryIds: selectedIds, now: timestamp });

      for (const approved of immutableBindings.filter((item) => item.installationId === installationId)) {
        const source = page.repositories.find((repo) => repo.id === approved.githubRepositoryId);
        if (!source || source.private !== true || source.archived === true || source.fork === true ||
            source.full_name?.toLowerCase() !== `${approved.githubOwner}/${approved.githubRepositoryName}`.toLowerCase()) {
          fail('github_repository_readback_mismatch');
        }
        const destination = await cheaplyGitRepositories.readRepository({
          repositoryId: approved.cheaplyGitRepositoryId,
          owner: approved.cheaplyGitOwner,
          name: approved.cheaplyGitRepositoryName,
        });
        if (!destination || destination.id !== approved.cheaplyGitRepositoryId || destination.private !== true ||
            destination.archived !== false ||
            destination.full_name?.toLowerCase() !== `${approved.cheaplyGitOwner}/${approved.cheaplyGitRepositoryName}`.toLowerCase()) {
          fail('cheaply_git_repository_readback_mismatch');
        }

        const stored = store.getPrivateBinding(approved.githubRepositoryId);
        if (stored) {
          if (stored.enabled !== true) fail('revoked_binding_requires_explicit_reapproval');
          if (!bindingEquals(stored, approved)) fail('stored_binding_config_mismatch');
          result.push(stored);
          continue;
        }
        const verifiedAt = now();
        if (!Number.isSafeInteger(verifiedAt) || verifiedAt <= 0) fail('registry_clock_invalid');
        result.push(store.registerPrivateBinding({
          installationId,
          githubRepository: {
            id: approved.githubRepositoryId,
            owner: approved.githubOwner,
            name: approved.githubRepositoryName,
            private: source.private,
            archived: source.archived,
            fork: source.fork,
          },
          installationRepositoryIds: selectedIds,
          cheaplyGitRepository: {
            id: destination.id,
            owner: approved.cheaplyGitOwner,
            name: approved.cheaplyGitRepositoryName,
            private: destination.private,
          },
          workflowId: approved.workflowId,
          allowedPushRefs: approved.allowedPushRefs,
          allowedPullRequestBaseRefs: approved.allowedPullRequestBaseRefs,
          approvedBy: approved.approvedBy,
          verification: {
            githubRepositoryVerifiedAt: verifiedAt,
            cheaplyGitRepositoryVerifiedAt: verifiedAt,
            installationVerifiedAt: verifiedAt,
          },
          now: verifiedAt,
        }));
      }
    }
    return Object.freeze(result);
  }

  return Object.freeze({
    initialize,
    listApprovedRepositoryIds(installationId) {
      return Object.freeze([...(approvedByInstallation.get(installationId) ?? [])]);
    },
    readBinding(repositoryId) {
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) fail('repository_id_invalid');
      if (!byGithubId.has(repositoryId)) return null;
      return store.getPrivateBinding(repositoryId);
    },
  });
}
