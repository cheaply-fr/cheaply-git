import test from 'node:test';
import assert from 'node:assert/strict';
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
