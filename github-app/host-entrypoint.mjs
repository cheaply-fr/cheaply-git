import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPrivateGitHubAppService } from './service.mjs';

const CONFIG_BYTES = 1024 * 1024;
const SECRET_BYTES = 64 * 1024;
const REPOSITORY_SECRET = /^gitea-repository-(\d+)\.token$/;

function safeFailure(code) {
  const error = new Error('Protected GitHub App startup was refused.');
  error.code = code;
  return error;
}

function isWithin(parent, candidate) {
  const relative = candidate.slice(parent.length);
  return relative === '' || relative.startsWith(sep);
}

async function assertPrivateDirectory(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw safeFailure('protected_directory_invalid');
  let info;
  try { info = await lstat(directory); } catch { throw safeFailure('protected_directory_missing'); }
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== 'win32' && (info.mode & 0o022) !== 0)) {
    throw safeFailure('protected_directory_permissions');
  }
  try {
    const resolved = await realpath(directory);
    if (resolved !== resolve(directory)) throw safeFailure('protected_directory_redirected');
  } catch (error) {
    if (error?.code?.startsWith('protected_')) throw error;
    throw safeFailure('protected_directory_missing');
  }
  return resolve(directory);
}

async function readBoundedFile(filename, { maxBytes, secret }) {
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    const writableBits = secret ? 0o077 : 0o022;
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & writableBits) !== 0) ||
        (typeof process.getuid === 'function' && info.uid !== process.getuid()) || info.size < 1 || info.size > maxBytes) {
      throw safeFailure(secret ? 'protected_secret_permissions' : 'protected_config_permissions');
    }
    const bytes = await handle.readFile();
    if (bytes.length < 1 || bytes.length > maxBytes) {
      bytes.fill(0);
      throw safeFailure(secret ? 'protected_secret_size' : 'protected_config_size');
    }
    return bytes;
  } catch (error) {
    if (error?.code?.startsWith('protected_')) throw error;
    throw safeFailure(secret ? 'protected_secret_unavailable' : 'protected_config_unavailable');
  } finally {
    try { await handle?.close(); } catch { /* Do not mask the protected-file result. */ }
  }
}

async function readConfig(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) throw safeFailure('protected_config_path_invalid');
  const bytes = await readBoundedFile(resolve(filename), { maxBytes: CONFIG_BYTES, secret: false });
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw safeFailure('protected_config_invalid');
    return value;
  } catch (error) {
    if (error?.code?.startsWith('protected_')) throw error;
    throw safeFailure('protected_config_invalid');
  } finally { bytes.fill(0); }
}

function makeSecretReader(config, secretsDirectory) {
  const repositoryIds = new Set(config.bindings.map((binding) => binding.cheaplyGitRepositoryId));
  async function readSecret(name) {
    if (!/^(?:github-app-private-key\.pem|github-webhook-secret|gitea-repository-\d+\.token)$/.test(name)) {
      throw safeFailure('protected_secret_name_invalid');
    }
    const filename = resolve(secretsDirectory, name);
    if (!isWithin(secretsDirectory, filename) || filename === secretsDirectory) throw safeFailure('protected_secret_path_invalid');
    const bytes = await readBoundedFile(filename, { maxBytes: SECRET_BYTES, secret: true });
    try { return bytes.toString('utf8'); }
    finally { bytes.fill(0); }
  }
  return Object.freeze({
    readAppPrivateKey: () => readSecret('github-app-private-key.pem'),
    readWebhookSecret: async () => {
      const secret = await readSecret('github-webhook-secret');
      if (/[\r\n]/.test(secret)) throw safeFailure('protected_secret_format');
      return secret;
    },
    readCheaplyGitRepositoryCredential: async ({ repositoryId }) => {
      if (!Number.isSafeInteger(repositoryId) || !repositoryIds.has(repositoryId)) return null;
      const filename = `gitea-repository-${repositoryId}.token`;
      if (!REPOSITORY_SECRET.test(filename)) return null;
      const token = await readSecret(filename);
      if (/[\r\n]/.test(token)) throw safeFailure('protected_secret_format');
      return Object.freeze({ token });
    },
  });
}

/** Load the checked-in service configuration and separate protected files. */
export async function createFileBackedPrivateGitHubAppService({
  configPath,
  secretsDirectory,
  serviceFactory = createPrivateGitHubAppService,
  serviceOptions = {},
} = {}) {
  const [config, protectedRoot] = await Promise.all([
    readConfig(configPath),
    assertPrivateDirectory(secretsDirectory),
  ]);
  if (!Array.isArray(config.bindings) || config.bindings.length < 1 || config.bindings.some((binding) =>
      !Number.isSafeInteger(binding?.cheaplyGitRepositoryId) || binding.cheaplyGitRepositoryId <= 0)) {
    throw safeFailure('protected_config_bindings_invalid');
  }
  const secrets = makeSecretReader(config, protectedRoot);
  return serviceFactory({ config, secrets, ...serviceOptions });
}

/**
 * Executable host entrypoint. Secret material is supplied only as read-only
 * files; environment variables contain paths, never secret values.
 */
export async function startPrivateGitHubAppFromEnvironment({
  env = process.env,
  serviceFactory = createPrivateGitHubAppService,
  serviceOptions = {},
  log = console,
  signalTarget = process,
} = {}) {
  const service = await createFileBackedPrivateGitHubAppService({
    configPath: env.CHEAPLY_GITHUB_APP_CONFIG,
    secretsDirectory: env.CHEAPLY_GITHUB_APP_SECRETS,
    serviceFactory,
    serviceOptions,
  });
  await service.start();
  log.info?.('Cheaply Git private GitHub App receiver started.');

  let stopping;
  const stop = () => {
    if (!stopping) stopping = Promise.resolve(service.stop()).catch(() => {
      log.error?.('Cheaply Git private GitHub App receiver shutdown failed.');
    });
    return stopping;
  };
  const onSignal = () => { void stop(); };
  signalTarget.once('SIGINT', onSignal);
  signalTarget.once('SIGTERM', onSignal);
  return Object.freeze({ service, stop });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startPrivateGitHubAppFromEnvironment().catch((error) => {
    const code = /^[a-z0-9_-]{1,80}$/i.test(error?.code ?? '') ? error.code : 'startup_failed';
    console.error(`Cheaply Git private GitHub App receiver refused startup (${code}).`);
    process.exitCode = 1;
  });
}
