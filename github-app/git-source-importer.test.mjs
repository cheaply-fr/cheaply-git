import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitSourceImporter, GitSourceImportError } from './git-source-importer.mjs';

const sha = 'a'.repeat(40);
const repo = Object.freeze({ id: 73, private: true, archived: false, fork: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' });
const record = Object.freeze({
  installationId: 81,
  repositoryId: repo.id,
  commitSha: sha,
  deliveryId: '01234567-89ab-cdef-0123-456789abcdef',
  event: 'push',
  ref: 'refs/heads/main',
  action: null,
  pullRequestNumber: null,
});
const binding = Object.freeze({
  enabled: true,
  sourceDirection: 'github-to-cheaply-git',
  githubRepositoryId: repo.id,
  githubOwner: 'cheaply-fr',
  githubRepositoryName: 'pdfeditor-cheaply-fr',
  allowedPushRefs: ['refs/heads/main'],
  allowedPullRequestBaseRefs: ['refs/heads/main'],
  cheaplyGitRepositoryId: 901,
  cheaplyGitOwner: 'cheaply-fr',
  cheaplyGitRepositoryName: 'pdfeditor-cheaply-fr',
});
const installation = Object.freeze({ id: 81, repository_selection: 'selected', suspended_at: null });
const githubToken = 'ghs_test_github_contents_read_token';
const cheaplyToken = 'test_repo_scoped_cheaply_git_write_token';
const cheaplyUser = 'pdf-ci-bot';

function authorization(overrides = {}) {
  return {
    installation,
    repository: repo,
    repositoryPage: { complete: true, repositories: [repo] },
    approvedRepositoryIds: [repo.id],
    binding,
    ...overrides,
  };
}

function fixture({ existingRef = '', fetchedSha = sha, fresh = authorization(), target = {
  id: 901, private: true, full_name: 'cheaply-fr/pdfeditor-cheaply-fr',
} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'git-source-import-'));
  const calls = [];
  const credentialCalls = [];
  const importer = createGitSourceImporter({
    scratchRoot: join(root, 'scratch'),
    cheaplyGitBaseUrl: 'https://git.cheaply.fr',
    now: () => Date.now(),
    readFreshSourceAuthorization: async (value) => {
      assert.equal(value.deliveryId, record.deliveryId);
      return fresh;
    },
    readGitHubContentsToken: async (value) => {
      credentialCalls.push(['github', value]);
      return { token: githubToken, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
    readCheaplyGitRepository: async (value) => {
      credentialCalls.push(['repo', value]);
      return target;
    },
    readCheaplyGitWriteCredential: async (value) => {
      credentialCalls.push(['gitea', value]);
      return { username: cheaplyUser, token: cheaplyToken };
    },
    runGit: async (invocation) => {
      calls.push(invocation);
      const { args } = invocation;
      if (args[0] === 'rev-parse') return { code: 0, stdout: `${fetchedSha}\n` };
      if (args[0] === 'ls-remote') return { code: 0, stdout: existingRef };
      return { code: 0, stdout: '' };
    },
  });
  return { root, calls, credentialCalls, importer };
}

test('imports only the exact current private push commit to a separate create-only CI ref', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await f.importer.importExactEventCommit({ record });
  const ref = `refs/heads/ci/github/73/${record.deliveryId}`;

  assert.deepEqual(result, {
    repositoryId: 73,
    cheaplyGitRepositoryId: 901,
    commitSha: sha,
    ref,
    status: 'imported',
  });
  assert.deepEqual(f.calls.map(({ args }) => args[0]), ['init', 'remote', 'remote', 'fetch', 'rev-parse', 'ls-remote', 'push']);
  assert.deepEqual(f.calls[3].args, ['fetch', '--no-tags', '--depth=1', 'github', 'refs/heads/main']);
  assert.ok(f.calls[6].args.includes(`--force-with-lease=${ref}:`));
  assert.ok(f.calls[6].args.includes(`${sha}:${ref}`));
  for (const { args } of f.calls) {
    assert.ok(!args.some((arg) => arg.includes(githubToken) || arg.includes(cheaplyToken)));
  }
  const env = f.calls[0].env;
  const ghHeader = env.GIT_CONFIG_VALUE_1.split(' ').at(-1);
  const gtHeader = env.GIT_CONFIG_VALUE_2.split(' ').at(-1);
  assert.deepEqual(Buffer.from(ghHeader, 'base64').toString('utf8'), `x-access-token:${githubToken}`);
  assert.deepEqual(Buffer.from(gtHeader, 'base64').toString('utf8'), `${cheaplyUser}:${cheaplyToken}`);
  assert.equal(env.GIT_CONFIG_KEY_1, 'http.https://github.com/cheaply-fr/pdfeditor-cheaply-fr.git.extraHeader');
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr.git.extraHeader');
  assert.deepEqual(readdirSync(join(f.root, 'scratch')), []);
});

test('fetches a same-repository pull request head ref while preserving the approved base binding', async (t) => {
  const pullRecord = { ...record, event: 'pull_request', action: 'synchronize', pullRequestNumber: 52 };
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await f.importer.importExactEventCommit({ record: pullRecord });
  assert.equal(f.calls[3].args.at(-1), 'refs/pull/52/head');
  assert.equal(result.ref, `refs/heads/ci/github/73/${record.deliveryId}`);
});

test('reuses an existing exact SHA CI ref and never overwrites a ref', async (t) => {
  const ref = `refs/heads/ci/github/73/${record.deliveryId}`;
  const exact = fixture({ existingRef: `${sha}\t${ref}\n` });
  t.after(() => rmSync(exact.root, { recursive: true, force: true }));
  assert.equal((await exact.importer.importExactEventCommit({ record })).status, 'already_present');
  assert.equal(exact.calls.some(({ args }) => args[0] === 'push'), false);

  const conflicting = fixture({ existingRef: `${'b'.repeat(40)}\t${ref}\n` });
  t.after(() => rmSync(conflicting.root, { recursive: true, force: true }));
  await assert.rejects(conflicting.importer.importExactEventCommit({ record }),
    (error) => error.code === 'ci_ref_conflict');
  assert.equal(conflicting.calls.some(({ args }) => args[0] === 'push'), false);
});

test('rejects stale source refs before contacting the destination and cleans scratch', async (t) => {
  const f = fixture({ fetchedSha: 'b'.repeat(40) });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  await assert.rejects(f.importer.importExactEventCommit({ record }),
    (error) => error instanceof GitSourceImportError && error.code === 'source_ref_moved');
  assert.equal(f.calls.some(({ args }) => args[0] === 'ls-remote' || args[0] === 'push'), false);
  assert.deepEqual(readdirSync(join(f.root, 'scratch')), []);
});

test('requires a fresh selected private installation, current branch allowlist and private target repo', async (t) => {
  const cases = [
    { fresh: authorization({ installation: { ...installation, suspended_at: 'now' } }) },
    { fresh: authorization({ installation: { ...installation, repository_selection: 'all' } }) },
    { fresh: authorization({ repository: { ...repo, private: false } }) },
    { fresh: authorization({ repositoryPage: { complete: false, repositories: [repo] } }) },
    { fresh: authorization({ approvedRepositoryIds: [] }) },
    { fresh: authorization({ binding: { ...binding, enabled: false } }) },
    { fresh: authorization({ binding: { ...binding, allowedPushRefs: ['refs/heads/release'] } }) },
    { target: { id: 901, private: false, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' } },
    { target: { id: 902, private: true, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' } },
  ];
  for (const options of cases) {
    const f = fixture(options);
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    await assert.rejects(f.importer.importExactEventCommit({ record }), GitSourceImportError);
    assert.equal(f.calls.length, 0);
  }
});

test('rejects expired source credentials and reports no command details', async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const importer = createGitSourceImporter({
    scratchRoot: join(f.root, 'expired'),
    cheaplyGitBaseUrl: 'https://git.cheaply.fr',
    readFreshSourceAuthorization: async () => authorization(),
    readGitHubContentsToken: async () => ({ token: githubToken, expiresAt: new Date(Date.now() + 10_000).toISOString() }),
    readCheaplyGitRepository: async () => ({ id: 901, private: true, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' }),
    readCheaplyGitWriteCredential: async () => ({ username: cheaplyUser, token: cheaplyToken }),
    runGit: async () => { throw new Error('must not run'); },
  });
  await assert.rejects(importer.importExactEventCommit({ record }), (error) => {
    assert.equal(error.code, 'github_contents_token_invalid');
    assert.equal(error.message, 'GitHub source import failed.');
    assert.equal(error.message.includes(githubToken), false);
    return true;
  });
});

test('restricts destination origin and validates the durable scratch root at startup', () => {
  const common = {
    scratchRoot: join(tmpdir(), 'git-source-invalid'),
    readFreshSourceAuthorization: async () => authorization(),
    readGitHubContentsToken: async () => ({ token: githubToken, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    readCheaplyGitRepository: async () => ({ id: 901, private: true, full_name: 'cheaply-fr/pdfeditor-cheaply-fr' }),
    readCheaplyGitWriteCredential: async () => ({ username: cheaplyUser, token: cheaplyToken }),
  };
  for (const options of [
    { cheaplyGitBaseUrl: 'https://evil.example' },
    { cheaplyGitBaseUrl: 'https://user:pass@git.cheaply.fr' },
    { cheaplyGitBaseUrl: 'http://git.cheaply.fr' },
    { cheaplyGitBaseUrl: 'https://git.cheaply.fr/path' },
    { scratchRoot: 'relative/path', cheaplyGitBaseUrl: 'https://git.cheaply.fr' },
  ]) {
    assert.throws(() => createGitSourceImporter({ cheaplyGitBaseUrl: 'https://git.cheaply.fr', ...common, ...options }), TypeError);
  }
});
