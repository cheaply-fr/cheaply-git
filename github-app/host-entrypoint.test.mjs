import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createFileBackedPrivateGitHubAppService, startPrivateGitHubAppFromEnvironment } from './host-entrypoint.mjs';

const configuration = {
  appId: 12345,
  databasePath: 'C:/var/lib/cheaply-git-app/queue.sqlite',
  scratchRoot: 'C:/var/lib/cheaply-git-app/scratch',
  giteaBaseUrl: 'https://git.cheaply.fr/api/v1',
  host: '127.0.0.1',
  port: 3081,
  workerId: 'r730-private-app',
  bindings: [{ cheaplyGitRepositoryId: 31 }, { cheaplyGitRepositoryId: 32 }],
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaply-github-app-host-'));
  const secretsDirectory = join(root, 'secrets');
  await mkdir(secretsDirectory, { mode: 0o700 });
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify(configuration), { mode: 0o600 });
  const values = new Map([
    ['github-app-private-key.pem', 'private-key-material\n'],
    ['github-webhook-secret', 'webhook-secret-material'],
    ['gitea-repository-31.token', 'repo-31-token'],
    ['gitea-repository-32.token', 'repo-32-token'],
  ]);
  for (const [name, value] of values) {
    const path = join(secretsDirectory, name);
    await writeFile(path, value, { mode: 0o600 });
    if (process.platform !== 'win32') await chmod(path, 0o600);
  }
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, configPath, secretsDirectory };
}

test('loads protected config and only the fixed app, webhook and bound-repository secret files', async (t) => {
  const paths = await fixture(t);
  let captured;
  const service = await createFileBackedPrivateGitHubAppService({
    ...paths,
    serviceFactory: async (input) => {
      captured = input;
      return { started: true };
    },
  });

  assert.deepEqual(service, { started: true });
  assert.equal(captured.config.appId, 12345);
  assert.equal(await captured.secrets.readAppPrivateKey(), 'private-key-material\n');
  assert.equal(await captured.secrets.readWebhookSecret(), 'webhook-secret-material');
  assert.deepEqual(await captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 31 }), { token: 'repo-31-token' });
  assert.equal(await captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 999 }), null);
  assert.equal(await captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: '../31' }), null);
});

test('refuses relative configuration and secret directories before constructing the service', async (t) => {
  const paths = await fixture(t);
  let called = false;
  const serviceFactory = async () => { called = true; return {}; };
  await assert.rejects(createFileBackedPrivateGitHubAppService({
    ...paths, configPath: 'config.json', serviceFactory,
  }), (error) => error.code === 'protected_config_path_invalid');
  await assert.rejects(createFileBackedPrivateGitHubAppService({
    ...paths, secretsDirectory: 'secrets', serviceFactory,
  }), (error) => error.code === 'protected_directory_invalid');
  assert.equal(called, false);
});

test('rejects a missing or permission-weakened private repository secret without exposing file details', async (t) => {
  const paths = await fixture(t);
  const captured = await createFileBackedPrivateGitHubAppService({
    ...paths,
    serviceFactory: async (input) => input,
  });
  assert.equal(await captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 33 }), null);
  await rm(join(paths.secretsDirectory, 'gitea-repository-31.token'));
  await assert.rejects(captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 31 }), (error) =>
    error.code === 'protected_secret_unavailable' && !error.message.includes(paths.secretsDirectory));

  if (process.platform !== 'win32') {
    const weakPath = join(paths.secretsDirectory, 'gitea-repository-32.token');
    await chmod(weakPath, 0o644);
    await assert.rejects(captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 32 }), (error) =>
      error.code === 'protected_secret_permissions');
  }
});

test('does not follow a symlink when opening a protected secret', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows symlink creation may require elevated privileges.');
  const paths = await fixture(t);
  const captured = await createFileBackedPrivateGitHubAppService({
    ...paths,
    serviceFactory: async (input) => input,
  });
  const secretPath = join(paths.secretsDirectory, 'gitea-repository-31.token');
  const movedSecret = join(paths.secretsDirectory, 'gitea-repository-31.token.saved');
  await rename(secretPath, movedSecret);
  await symlink(movedSecret, secretPath);
  await assert.rejects(captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 31 }), (error) =>
    error.code === 'protected_secret_unavailable' && !error.message.includes(paths.secretsDirectory));
});

test('rejects line endings in opaque webhook and repository tokens instead of silently changing them', async (t) => {
  const paths = await fixture(t);
  const captured = await createFileBackedPrivateGitHubAppService({
    ...paths,
    serviceFactory: async (input) => input,
  });
  await writeFile(join(paths.secretsDirectory, 'github-webhook-secret'), 'webhook-secret-material\n');
  await writeFile(join(paths.secretsDirectory, 'gitea-repository-31.token'), 'repo-31-token\r\n');
  if (process.platform !== 'win32') {
    await chmod(join(paths.secretsDirectory, 'github-webhook-secret'), 0o600);
    await chmod(join(paths.secretsDirectory, 'gitea-repository-31.token'), 0o600);
  }
  await assert.rejects(captured.secrets.readWebhookSecret(), (error) => error.code === 'protected_secret_format');
  await assert.rejects(captured.secrets.readCheaplyGitRepositoryCredential({ repositoryId: 31 }), (error) =>
    error.code === 'protected_secret_format');
});

test('starts once and drains the service on SIGTERM without logging secrets', async (t) => {
  const paths = await fixture(t);
  const signalTarget = new EventEmitter();
  const messages = [];
  let starts = 0;
  let stops = 0;
  const running = await startPrivateGitHubAppFromEnvironment({
    env: { CHEAPLY_GITHUB_APP_CONFIG: paths.configPath, CHEAPLY_GITHUB_APP_SECRETS: paths.secretsDirectory },
    signalTarget,
    log: { info: (message) => messages.push(message), error: (message) => messages.push(message) },
    serviceFactory: async () => ({ start: async () => { starts += 1; }, stop: async () => { stops += 1; } }),
  });

  assert.equal(starts, 1);
  signalTarget.emit('SIGTERM');
  await running.stop();
  assert.equal(stops, 1);
  assert.deepEqual(messages, ['Cheaply Git private GitHub App receiver started.']);
});
