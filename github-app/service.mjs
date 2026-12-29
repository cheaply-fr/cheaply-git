import { createCheaplyGitActionsClient } from './cheaply-git-actions.mjs';
import { createCheaplyGitArtifactVerifier } from './artifact-verifier.mjs';
import { createGitHubCheckRunWriter } from './check-runs.mjs';
import { createGitSourceImporter } from './git-source-importer.mjs';
import { createCheaplyGitRepositoryReader } from './cheaply-git-repository-reader.mjs';
import { createGitHubInstallationReaders } from './github-installation-readers.mjs';
import { createPrivateBindingRegistry } from './private-binding-registry.mjs';
import { createPrivateGitHubAppRuntime } from './runtime.mjs';
import { createSQLiteDeliveryStore } from './sqlite-delivery-store.mjs';
import { isAbsolute } from 'node:path';

const COMPONENT = /^[A-Za-z0-9_.-]{1,120}$/;
const ARTIFACT = /^[A-Za-z0-9_.-]{1,100}$/;

function exactCheckTokenMinter(readers) {
  return (installationId, request) => {
    if (!request || !Array.isArray(request.repositoryIds) || request.repositoryIds.length !== 1 ||
        !request.permissions || Object.keys(request.permissions).sort().join(',') !== 'checks,metadata' ||
        request.permissions.checks !== 'write' || request.permissions.metadata !== 'read') {
      throw new Error('Rejected Check Runs token request.');
    }
    return readers.createCheckWriteToken(installationId, request.repositoryIds[0]);
  };
}

function validateConfig(config) {
  if (!config || !(typeof config.appId === 'string' || Number.isSafeInteger(config.appId)) ||
      !/^\d+$/.test(String(config.appId)) || String(config.appId) === '0' ||
      typeof config.databasePath !== 'string' || !isAbsolute(config.databasePath) ||
      typeof config.scratchRoot !== 'string' || !isAbsolute(config.scratchRoot) ||
      config.giteaBaseUrl !== 'https://git.cheaply.fr/api/v1' ||
      typeof config.host !== 'string' || config.host === '0.0.0.0' || !/^(?:127\.0\.0\.1|::1|[A-Za-z0-9.-]{1,253})$/.test(config.host) ||
      !Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65_535 ||
      (config.pollIntervalMs !== undefined && (!Number.isSafeInteger(config.pollIntervalMs) || config.pollIntervalMs < 250 || config.pollIntervalMs > 60_000)) ||
      (config.maxBodyBytes !== undefined && (!Number.isSafeInteger(config.maxBodyBytes) || config.maxBodyBytes < 1024 || config.maxBodyBytes > 2 * 1024 * 1024)) ||
      (config.artifactDownloadOrigins !== undefined && (!Array.isArray(config.artifactDownloadOrigins) || config.artifactDownloadOrigins.length > 20 ||
        config.artifactDownloadOrigins.some((origin) => {
          try {
            const parsed = new URL(origin);
            return parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash;
          } catch { return true; }
        }))) ||
      !COMPONENT.test(config.workerId ?? '') || !Array.isArray(config.bindings) || config.bindings.length < 1 ||
      config.bindings.some((binding) => !ARTIFACT.test(binding?.artifactName ?? 'cheaply-ci-evidence'))) {
    throw new TypeError('Private GitHub App service configuration is invalid.');
  }
}

/**
 * Protected host composition for the GitHub→Cheaply Git private CI bridge.
 * Secrets are fetched from the caller's protected reader only; they are never
 * read from workflow inputs or process environment by this service module.
 */
export async function createPrivateGitHubAppService({
  config,
  secrets,
  fetchImpl = globalThis.fetch,
  gitBinary = 'git',
  runGit,
  now = () => Date.now(),
}) {
  validateConfig(config);
  if (!secrets || typeof secrets.readAppPrivateKey !== 'function' ||
      typeof secrets.readWebhookSecret !== 'function' ||
      typeof secrets.readCheaplyGitRepositoryCredential !== 'function' ||
      typeof fetchImpl !== 'function' || typeof now !== 'function') {
    throw new TypeError('Protected GitHub App secrets and transport are required.');
  }
  const [privateKey, webhookSecret] = await Promise.all([
    secrets.readAppPrivateKey(),
    secrets.readWebhookSecret(),
  ]);
  if (typeof privateKey !== 'string' || privateKey.length < 100 ||
      typeof webhookSecret !== 'string' || webhookSecret.length < 32) {
    throw new TypeError('Protected GitHub App secrets are invalid.');
  }

  const store = createSQLiteDeliveryStore(config.databasePath);
  let runtime;
  try {
    const githubReaders = createGitHubInstallationReaders({
      appId: config.appId,
      privateKey,
      fetchImpl,
      now,
    });
    const cheaplyGitRepositories = createCheaplyGitRepositoryReader({
      baseUrl: config.giteaBaseUrl,
      fetchImpl,
      readToken: async ({ repositoryId }) => {
        const credential = await secrets.readCheaplyGitRepositoryCredential({ repositoryId });
        return credential?.token;
      },
    });
    const registry = createPrivateBindingRegistry({
      store,
      githubReaders,
      cheaplyGitRepositories,
      bindings: config.bindings,
      now,
    });
    await registry.initialize();

    const importer = createGitSourceImporter({
      scratchRoot: config.scratchRoot,
      cheaplyGitBaseUrl: new URL(config.giteaBaseUrl).origin,
      readFreshSourceAuthorization: async (record) => {
        const [installation, repositoryPage] = await Promise.all([
          githubReaders.readInstallation(record.installationId),
          githubReaders.listInstallationRepositories(record.installationId),
        ]);
        const binding = registry.readBinding(record.repositoryId);
        const repository = repositoryPage?.repositories?.find((item) => item.id === record.repositoryId) ?? null;
        return {
          installation,
          repositoryPage,
          approvedRepositoryIds: registry.listApprovedRepositoryIds(record.installationId),
          repository,
          binding,
        };
      },
      readGitHubContentsToken: ({ installationId, repositoryId }) =>
        githubReaders.createContentsReadToken(installationId, repositoryId),
      readCheaplyGitRepository: (identity) => cheaplyGitRepositories.readRepository(identity),
      readCheaplyGitWriteCredential: async ({ repositoryId }) =>
        secrets.readCheaplyGitRepositoryCredential({ repositoryId }),
      gitBinary,
      ...(runGit ? { runGit } : {}),
      now,
    });
    const checkRuns = createGitHubCheckRunWriter({
      appId: Number(config.appId),
      mintInstallationToken: exactCheckTokenMinter(githubReaders),
      fetchImpl,
      now,
    });
    const artifactVerifiers = new Map(config.bindings.map((binding) => [
      binding.githubRepositoryId,
      createCheaplyGitArtifactVerifier({ artifactName: binding.artifactName ?? 'cheaply-ci-evidence' }),
    ]));
    const appRuntime = createPrivateGitHubAppRuntime({
      webhookSecret,
      store,
      githubReaders,
      listApprovedRepositoryIds: registry.listApprovedRepositoryIds,
      readBinding: registry.readBinding,
      workerId: config.workerId,
      importer,
      checkRuns,
      createActionsClient: async (binding) => {
        const credential = await secrets.readCheaplyGitRepositoryCredential({ repositoryId: binding.cheaplyGitRepositoryId });
        return createCheaplyGitActionsClient({
          baseUrl: config.giteaBaseUrl,
          token: credential?.token,
          repository: {
            id: binding.cheaplyGitRepositoryId,
            owner: binding.cheaplyGitOwner,
            name: binding.cheaplyGitRepositoryName,
          },
          artifactDownloadOrigins: config.artifactDownloadOrigins ?? [],
          fetchImpl,
        });
      },
      buildWorkflowInputs: () => ({}),
      verifyArtifact: (context) => {
        const verifier = artifactVerifiers.get(context.record.repositoryId);
        if (!verifier) throw new Error('No approved artifact policy exists for this repository.');
        return verifier(context);
      },
      now,
      maxBodyBytes: config.maxBodyBytes,
    });
    runtime = Object.freeze({ runtime: appRuntime, registry, store });
    return Object.freeze({
      ...runtime,
      start: () => appRuntime.start({ host: config.host, port: config.port, pollIntervalMs: config.pollIntervalMs ?? 1000 }),
      stop: () => appRuntime.stop(),
    });
  } catch (error) {
    try { store.close(); } catch { /* Preserve startup failure without exposing the store path. */ }
    throw error;
  }
}
