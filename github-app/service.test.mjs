import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateGitHubAppService } from './service.mjs';

const config = Object.freeze({
  appId: 12345,
  databasePath: 'C:/cheaply-git/state/private-ci.sqlite',
  scratchRoot: 'C:/cheaply-git/work/private-ci',
  giteaBaseUrl: 'https://git.cheaply.fr/api/v1',
  host: '127.0.0.1',
  port: 8080,
  workerId: 'private-ci-r730',
  bindings: [{ artifactName: 'cheaply-ci-evidence' }],
  artifactDownloadOrigins: ['https://git.cheaply.fr/'],
});

test('rejects configuration that could redirect credentials or bind ambiguously before reading secrets', async () => {
  let secretReads = 0;
  const secrets = {
    readAppPrivateKey: async () => { secretReads += 1; return 'never-read'; },
    readWebhookSecret: async () => { secretReads += 1; return 'never-read'; },
    readCheaplyGitRepositoryCredential: async () => { secretReads += 1; return null; },
  };
  for (const change of [
    { giteaBaseUrl: 'https://attacker.example/api/v1' },
    { giteaBaseUrl: 'http://git.cheaply.fr/api/v1' },
    { databasePath: 'private-ci.sqlite' },
    { scratchRoot: 'work/private-ci' },
    { host: undefined },
    { host: '0.0.0.0' },
    { artifactDownloadOrigins: ['https://git.cheaply.fr/path'] },
    { pollIntervalMs: 1 },
  ]) {
    await assert.rejects(createPrivateGitHubAppService({ config: { ...config, ...change }, secrets }), TypeError);
  }
  assert.equal(secretReads, 0);
});

test('does not open a database when protected secrets are absent or malformed', async () => {
  const directory = await import('node:os').then(({ tmpdir }) => tmpdir());
  const { join } = await import('node:path');
  const validPaths = { ...config, databasePath: join(directory, 'service-test.sqlite'), scratchRoot: join(directory, 'service-test-work') };
  await assert.rejects(createPrivateGitHubAppService({ config: validPaths, secrets: {} }), /Protected GitHub App secrets/);
  await assert.rejects(createPrivateGitHubAppService({
    config: validPaths,
    secrets: {
      readAppPrivateKey: async () => 'not-a-private-key',
      readWebhookSecret: async () => 'a-webhook-secret-with-sufficient-length-123456',
      readCheaplyGitRepositoryCredential: async () => null,
    },
  }), /Protected GitHub App secrets are invalid/);
});

test('composes a running service only after selected private source and exact private destination readbacks', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-app-service-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nowValue = 1_800_000_000_000;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const calls = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    calls.push({ origin: url.origin, path: `${url.pathname}${url.search}`, method: options.method, authorization: options.headers.authorization });
    if (url.origin === 'https://api.github.com' && url.pathname === '/app/installations/81') {
      return Response.json({ id: 81, repository_selection: 'selected', suspended_at: null });
    }
    if (url.origin === 'https://api.github.com' && url.pathname === '/app/installations/81/access_tokens') {
      const body = JSON.parse(options.body);
      assert.deepEqual(body, { permissions: { metadata: 'read' } });
      return Response.json({
        token: 'github-metadata-token-value-123456',
        expires_at: new Date(nowValue + 3_600_000).toISOString(),
        repository_selection: 'selected',
        permissions: { metadata: 'read' },
      });
    }
    if (url.origin === 'https://api.github.com' && url.pathname === '/installation/repositories') {
      return Response.json({ total_count: 1, repositories: [{
        id: 17, private: true, archived: false, fork: false, full_name: 'cheaply-fr/private-pdf',
      }] });
    }
    if (url.origin === 'https://git.cheaply.fr' && url.pathname === '/api/v1/repos/cheaply-fr/private-pdf') {
      assert.equal(options.headers.authorization, 'token cheaply-gitea-repo-token-123456');
      return Response.json({
        id: 31, private: true, archived: false, name: 'private-pdf',
        owner: { login: 'cheaply-fr' }, full_name: 'cheaply-fr/private-pdf',
      });
    }
    throw new Error(`Unexpected mocked request: ${url.origin}${url.pathname}`);
  };
  const appConfig = {
    ...config,
    appId: 99,
    databasePath: join(directory, 'state', 'app.sqlite'),
    scratchRoot: join(directory, 'scratch'),
    port: 0,
    bindings: [{
      installationId: 81,
      githubRepositoryId: 17,
      githubOwner: 'cheaply-fr',
      githubRepositoryName: 'private-pdf',
      cheaplyGitRepositoryId: 31,
      cheaplyGitOwner: 'cheaply-fr',
      cheaplyGitRepositoryName: 'private-pdf',
      workflowId: 'ci.yml',
      allowedPushRefs: ['refs/heads/main'],
      allowedPullRequestBaseRefs: ['refs/heads/main'],
      approvedBy: 'repo-owner',
      artifactName: 'cheaply-ci-evidence',
    }],
  };
  const service = await createPrivateGitHubAppService({
    config: appConfig,
    secrets: {
      readAppPrivateKey: async () => pem,
      readWebhookSecret: async () => 'synthetic-webhook-secret-with-adequate-length',
      readCheaplyGitRepositoryCredential: async ({ repositoryId }) => {
        assert.equal(repositoryId, 31);
        return { username: 'repo-token', token: 'cheaply-gitea-repo-token-123456' };
      },
    },
    fetchImpl,
    now: () => nowValue,
  });
  t.after(() => service.stop());

  const registered = service.registry.readBinding(17);
  assert.equal(registered.enabled, true);
  assert.equal(registered.cheaplyGitRepositoryId, 31);
  assert.equal(registered.private, true);
  assert.equal(registered.cheaplyGitPrivate, true);
  assert.deepEqual(service.registry.listApprovedRepositoryIds(81), [17]);
  assert.equal((await service.runtime.pollOnce()).status, 'idle');

  const { address } = await service.start();
  const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.ok(calls.every(({ origin }) => origin === 'https://api.github.com' || origin === 'https://git.cheaply.fr'));
  assert.ok(calls.filter(({ origin }) => origin === 'https://api.github.com')
    .every(({ authorization }) => !authorization?.includes('cheaply-gitea-repo-token-123456')));
  await service.stop();
});

test('does not start its listener or persist a binding when selected installation contains a public repo', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cheaply-app-public-deny-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const nowValue = 1_800_000_000_000;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/app/installations/81') return Response.json({ id: 81, repository_selection: 'selected', suspended_at: null });
    if (url.pathname === '/app/installations/81/access_tokens') return Response.json({
      token: 'github-metadata-token-value-123456',
      expires_at: new Date(nowValue + 3_600_000).toISOString(),
      repository_selection: 'selected', permissions: { metadata: 'read' },
    });
    if (url.pathname === '/installation/repositories') return Response.json({ total_count: 1, repositories: [{
      id: 17, private: false, archived: false, fork: false, full_name: 'cheaply-fr/private-pdf',
    }] });
    throw new Error('Public source must fail before contacting the destination.');
  };
  await assert.rejects(createPrivateGitHubAppService({
    config: {
      ...config,
      databasePath: join(directory, 'state', 'app.sqlite'),
      scratchRoot: join(directory, 'scratch'),
      bindings: [{
        installationId: 81, githubRepositoryId: 17, githubOwner: 'cheaply-fr', githubRepositoryName: 'private-pdf',
        cheaplyGitRepositoryId: 31, cheaplyGitOwner: 'cheaply-fr', cheaplyGitRepositoryName: 'private-pdf',
        workflowId: 'ci.yml', allowedPushRefs: ['refs/heads/main'],
        allowedPullRequestBaseRefs: ['refs/heads/main'], approvedBy: 'repo-owner',
      }],
    },
    secrets: {
      readAppPrivateKey: async () => pem,
      readWebhookSecret: async () => 'synthetic-webhook-secret-with-adequate-length',
      readCheaplyGitRepositoryCredential: async () => ({ token: 'cheaply-gitea-repo-token-123456' }),
    },
    fetchImpl,
    now: () => nowValue,
  }), /binding configuration was not accepted/);
});
