import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSQLiteDeliveryStore } from './sqlite-delivery-store.mjs';
import { createPrivateBindingRegistry } from './private-binding-registry.mjs';

const binding = {
  installationId: 81,
  githubRepositoryId: 17,
  githubOwner: 'cheaply-fr',
  githubRepositoryName: 'pdfeditor-cheaply-fr',
  cheaplyGitRepositoryId: 31,
  cheaplyGitOwner: 'cheaply-fr',
  cheaplyGitRepositoryName: 'pdfeditor-cheaply-fr',
  workflowId: 'ci.yml',
  allowedPushRefs: ['refs/heads/main'],
  allowedPullRequestBaseRefs: ['refs/heads/main'],
  approvedBy: 'faresd',
};

function fixture(t, { repositories, destination, clock } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-private-bindings-'));
  const store = createSQLiteDeliveryStore(join(directory, 'state', 'bindings.sqlite'));
  const calls = [];
  let timestamp = 100_000;
  const registry = createPrivateBindingRegistry({
    store,
    bindings: [binding],
    now: clock ?? (() => timestamp++),
    githubReaders: {
      readInstallation: async (id) => { calls.push(['installation', id]); return { id, repository_selection: 'selected', suspended_at: null }; },
      listInstallationRepositories: async (id) => {
        calls.push(['repositories', id]);
        return { complete: true, repositories: repositories ?? [{
          id: 17, private: true, archived: false, fork: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr',
        }] };
      },
    },
    cheaplyGitRepositories: {
      readRepository: async (input) => {
        calls.push(['destination', input]);
        return destination ?? { id: 31, private: true, archived: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' };
      },
    },
  });
  t.after(() => {
    try { store.close(); } catch { /* The test may have closed it. */ }
    rmSync(directory, { recursive: true, force: true });
  });
  return { registry, store, calls };
}

test('seeds only the exact owner-approved private GitHub to private Gitea mapping after fresh readbacks', async (t) => {
  const f = fixture(t);
  const result = await f.registry.initialize();
  assert.equal(result.length, 1);
  assert.equal(result[0].enabled, true);
  assert.equal(result[0].githubRepositoryId, 17);
  assert.equal(result[0].cheaplyGitRepositoryId, 31);
  assert.deepEqual(f.registry.listApprovedRepositoryIds(81), [17]);
  assert.deepEqual(f.registry.listApprovedRepositoryIds(82), []);
  assert.equal(f.registry.readBinding(17).enabled, true);
  assert.equal(f.registry.readBinding(999), null);
  assert.deepEqual(f.calls.map(([kind]) => kind), ['installation', 'repositories', 'destination']);
});

test('fails closed on all-repository, public, unapproved, or incomplete GitHub installation metadata', async (t) => {
  const cases = [
    [{ repositories: [{ id: 17, private: true, archived: false, fork: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' },
      { id: 18, private: true, archived: false, fork: false, full_name: 'cheaply-fr/extra' }] }, 'installation_selection_not_approved_private'],
    [{ repositories: [{ id: 17, private: false, archived: false, fork: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' }] }, 'installation_selection_not_approved_private'],
    [{ repositories: [{ id: 18, private: true, archived: false, fork: false, full_name: 'cheaply-fr/other' }] }, 'installation_selection_not_approved_private'],
  ];
  for (const [options, code] of cases) {
    const f = fixture(t, options);
    await assert.rejects(f.registry.initialize(), (error) => error.code === code);
    assert.equal(f.store.getPrivateBinding(17), null);
  }
});

test('rejects a mixed private/public installation before reading or writing any Cheaply Git mapping', async (t) => {
  const f = fixture(t, { repositories: [
    { id: 17, private: true, archived: false, fork: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' },
    { id: 18, private: false, archived: false, fork: false, full_name: 'cheaply-fr/public-project' },
  ] });

  await assert.rejects(f.registry.initialize(), (error) =>
    error.code === 'installation_selection_not_approved_private');

  assert.equal(f.store.getPrivateBinding(17), null);
  assert.deepEqual(f.calls.map(([kind]) => kind), ['installation', 'repositories']);
});

test('rejects a public, archived, or wrong-identity Cheaply Git destination without creating a binding', async (t) => {
  const cases = [
    [{ private: false }, 'cheaply_git_repository_readback_mismatch'],
    [{ archived: true }, 'cheaply_git_repository_readback_mismatch'],
    [{ id: 32 }, 'cheaply_git_repository_readback_mismatch'],
    [{ full_name: 'cheaply-fr/other' }, 'cheaply_git_repository_readback_mismatch'],
  ];
  for (const [changes, code] of cases) {
    const f = fixture(t, { destination: { id: 31, private: true, archived: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr', ...changes } });
    await assert.rejects(f.registry.initialize(), (error) => error.code === code);
    assert.equal(f.store.getPrivateBinding(17), null);
  }
});

test('never silently re-enables a binding revoked after its repository leaves the selection', async (t) => {
  const f = fixture(t);
  await f.registry.initialize();
  f.store.reconcileInstallationSelection({ installationId: 81, repositoryIds: [], suspended: true, now: 100_100 });
  assert.equal(f.store.getPrivateBinding(17).enabled, false);
  await assert.rejects(f.registry.initialize(), (error) => error.code === 'revoked_binding_requires_explicit_reapproval');
  assert.equal(f.store.getPrivateBinding(17).enabled, false);
});

test('rejects duplicate source or destination mappings before contacting providers', (t) => {
  const f = fixture(t);
  assert.throws(() => createPrivateBindingRegistry({
    store: f.store,
    githubReaders: { readInstallation() {}, listInstallationRepositories() {} },
    cheaplyGitRepositories: { readRepository() {} },
    bindings: [binding, { ...binding, githubRepositoryId: 18 }],
  }), (error) => error.code === 'binding_mapping_ambiguous');
  assert.equal(f.calls.length, 0);
});
