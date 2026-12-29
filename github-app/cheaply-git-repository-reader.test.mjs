import test from 'node:test';
import assert from 'node:assert/strict';
import { createCheaplyGitRepositoryReader } from './cheaply-git-repository-reader.mjs';

const token = 'cheaply-git-repo-scoped-read-token-000000000000';
const repository = {
  id: 31, name: 'pdfeditor-cheaply-fr', full_name: 'cheaply-fr/pdfeditor-cheaply-fr',
  private: true, archived: false, owner: { login: 'cheaply-fr' },
};

function response(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('reads exact private Gitea repo metadata with its repository-specific token', async () => {
  const calls = [];
  const reader = createCheaplyGitRepositoryReader({
    readToken: async (identity) => { calls.push({ kind: 'token', identity }); return token; },
    fetchImpl: async (url, options) => {
      calls.push({ kind: 'fetch', url: new URL(url), options });
      return response(repository);
    },
  });
  assert.deepEqual(await reader.readRepository({ repositoryId: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }), {
    id: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr',
    full_name: 'cheaply-fr/pdfeditor-cheaply-fr', private: true, archived: false,
  });
  assert.deepEqual(calls[0], { kind: 'token', identity: { repositoryId: 31 } });
  assert.equal(calls[1].url.href, 'https://git.cheaply.fr/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr');
  assert.equal(calls[1].options.redirect, 'manual');
  assert.equal(calls[1].options.headers.authorization, `token ${token}`);
});

test('rejects a public repo, wrong id/name/owner, and archived destination', async () => {
  const cases = [
    [{ private: false }, 'cheaply_git_repository_mismatch'],
    [{ id: 32 }, 'cheaply_git_repository_mismatch'],
    [{ name: 'other' }, 'cheaply_git_repository_mismatch'],
    [{ owner: { login: 'other' } }, 'cheaply_git_repository_mismatch'],
    [{ archived: true }, 'cheaply_git_repository_mismatch'],
    [{ archived: undefined }, 'cheaply_git_repository_mismatch'],
  ];
  for (const [changes, code] of cases) {
    const reader = createCheaplyGitRepositoryReader({
      readToken: async () => token,
      fetchImpl: async () => response({ ...repository, ...changes }),
    });
    await assert.rejects(reader.readRepository({ repositoryId: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }),
      (error) => error.code === code);
  }
});

test('rejects redirects, overlarge replies, bad credentials, and identity input before network access', async () => {
  let fetches = 0;
  const redirected = createCheaplyGitRepositoryReader({
    readToken: async () => token,
    fetchImpl: async () => { fetches += 1; return new Response(null, { status: 302, headers: { location: 'https://other.invalid' } }); },
  });
  await assert.rejects(redirected.readRepository({ repositoryId: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }),
    (error) => error.code === 'cheaply_git_redirect_rejected');

  const oversized = createCheaplyGitRepositoryReader({
    readToken: async () => token,
    fetchImpl: async () => response({ content: 'x'.repeat(270 * 1024) }),
  });
  await assert.rejects(oversized.readRepository({ repositoryId: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }),
    (error) => error.code === 'cheaply_git_response_too_large');

  const badToken = createCheaplyGitRepositoryReader({ readToken: async () => 'bad token', fetchImpl: async () => { fetches += 1; return response(repository); } });
  await assert.rejects(badToken.readRepository({ repositoryId: 31, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }),
    (error) => error.code === 'cheaply_git_repository_credential_invalid');
  await assert.rejects(redirected.readRepository({ repositoryId: 0, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' }),
    (error) => error.code === 'cheaply_git_repository_identity_invalid');
  assert.equal(fetches, 1);
});

test('requires a clean HTTPS /api/v1 base outside loopback', () => {
  const required = { readToken: async () => token };
  for (const baseUrl of [
    'http://git.cheaply.fr/api/v1',
    'https://git.cheaply.fr/',
    'https://user:pass@git.cheaply.fr/api/v1',
    'https://git.cheaply.fr/api/v1?token=secret',
  ]) assert.throws(() => createCheaplyGitRepositoryReader({ ...required, baseUrl }), TypeError);
  assert.doesNotThrow(() => createCheaplyGitRepositoryReader({ ...required, baseUrl: 'http://127.0.0.1:3000/api/v1' }));
});
