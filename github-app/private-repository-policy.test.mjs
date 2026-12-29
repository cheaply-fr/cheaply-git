import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizePrivateDelivery,
  PrivateRepositoryPolicyError,
  validatePrivateInstallation,
} from './private-repository-policy.mjs';

const privateRepo = (id, extra = {}) => ({ id, private: true, archived: false, fork: false, ...extra });
const binding = {
  githubRepositoryId: 17, enabled: true, sourceDirection: 'github-to-cheaply-git',
  allowedPushRefs: ['refs/heads/main'], allowedPullRequestBaseRefs: ['refs/heads/main'],
};
const sha = 'a'.repeat(40);

function rejectsCode(fn, code) {
  assert.throws(fn, (error) => error instanceof PrivateRepositoryPolicyError && error.code === code);
}

test('accepts a selected installation containing the exact approved private repo', () => {
  assert.deepEqual(validatePrivateInstallation({
    selection: 'selected', repositories: [privateRepo(17)], approvedRepositoryIds: [17],
  }), [17]);
});

test('rejects all-repository or missing installation selection', () => {
  for (const selection of ['all', undefined, null]) {
    rejectsCode(() => validatePrivateInstallation({
      selection, repositories: [privateRepo(17)], approvedRepositoryIds: [17],
    }), 'selection_not_private');
  }
});

test('rejects a public repository even when its ID was mistakenly approved', () => {
  rejectsCode(() => validatePrivateInstallation({
    selection: 'selected', repositories: [privateRepo(17, { private: false })], approvedRepositoryIds: [17],
  }), 'repository_not_private');
});

test('rejects archived repositories and forks', () => {
  for (const extra of [{ archived: true }, { fork: true }]) {
    rejectsCode(() => validatePrivateInstallation({
      selection: 'selected', repositories: [privateRepo(17, extra)], approvedRepositoryIds: [17],
    }), 'repository_ineligible');
  }
});

test('rejects unapproved, omitted and duplicate repository IDs', () => {
  rejectsCode(() => validatePrivateInstallation({
    selection: 'selected', repositories: [privateRepo(18)], approvedRepositoryIds: [17],
  }), 'repository_not_approved');
  rejectsCode(() => validatePrivateInstallation({
    selection: 'selected', repositories: [privateRepo(17)], approvedRepositoryIds: [17, 18],
  }), 'approved_repository_missing');
  rejectsCode(() => validatePrivateInstallation({
    selection: 'selected', repositories: [privateRepo(17), privateRepo(17)], approvedRepositoryIds: [17],
  }), 'duplicate_repository');
});

test('accepts only an enabled exact private-repository push or pull request', () => {
  assert.deepEqual(authorizePrivateDelivery({
    repository: privateRepo(17), installationRepositoryIds: [17], binding, event: 'push', after: sha, ref: 'refs/heads/main',
  }), { repositoryId: 17, commitSha: sha, event: 'push', ref: 'refs/heads/main' });
  assert.deepEqual(authorizePrivateDelivery({
    repository: privateRepo(17), installationRepositoryIds: [17], binding, event: 'pull_request', after: sha, ref: 'refs/heads/main',
  }), { repositoryId: 17, commitSha: sha, event: 'pull_request', ref: 'refs/heads/main' });
});

test('delivery gate fails closed for public, unselected, wrong binding, direction or event', () => {
  const cases = [
    [{ repository: privateRepo(17, { private: false }) }, 'repository_not_private'],
    [{ installationRepositoryIds: [18] }, 'repository_not_installed'],
    [{ binding: { ...binding, githubRepositoryId: 18 } }, 'binding_mismatch'],
    [{ binding: { ...binding, enabled: false } }, 'binding_mismatch'],
    [{ binding: { ...binding, sourceDirection: 'cheaply-git-to-github' } }, 'binding_mismatch'],
    [{ event: 'issues' }, 'event_not_supported'],
    [{ after: 'abc' }, 'invalid_commit'],
  ];
  for (const [changes, code] of cases) {
    rejectsCode(() => authorizePrivateDelivery({
      repository: privateRepo(17), installationRepositoryIds: [17], binding, event: 'push', after: sha, ref: 'refs/heads/main',
      ...changes,
    }), code);
  }
});

test('requires explicit exact branch allowlists for push and pull request', () => {
  rejectsCode(() => authorizePrivateDelivery({
    repository: privateRepo(17), installationRepositoryIds: [17], binding, event: 'push', after: sha, ref: 'refs/heads/feature',
  }), 'ref_not_authorized');
  rejectsCode(() => authorizePrivateDelivery({
    repository: privateRepo(17), installationRepositoryIds: [17], binding, event: 'pull_request', after: sha, ref: 'refs/heads/release',
  }), 'ref_not_authorized');
});
