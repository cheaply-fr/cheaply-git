import { spawn as spawnProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { authorizePrivateDelivery, validatePrivateInstallation } from './private-repository-policy.mjs';

const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const DELIVERY_ID = /^[0-9a-f-]{16,80}$/i;
const COMPONENT = /^[A-Za-z0-9_.-]{1,100}$/;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;

export class GitSourceImportError extends Error {
  constructor(code) {
    super('GitHub source import failed.');
    this.name = 'GitSourceImportError';
    this.code = code;
  }
}

function fail(code) {
  throw new GitSourceImportError(code);
}

function token(value) {
  return typeof value === 'string' && value.length >= 20 && value.length <= 2048 && !/\s/.test(value);
}

function expiresSoon(value, now) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > now + 30_000 && timestamp < now + 90 * 60_000;
}

function eventRef(record) {
  if (record.event === 'push') {
    if (!REF.test(record.ref ?? '')) fail('source_ref_invalid');
    return record.ref;
  }
  if (record.event === 'pull_request' && Number.isSafeInteger(record.pullRequestNumber) &&
      record.pullRequestNumber > 0) {
    return `refs/pull/${record.pullRequestNumber}/head`;
  }
  fail('source_event_invalid');
}

function safeBinding({ record, authorization }) {
  const { installation, repository, repositoryPage, approvedRepositoryIds, binding } = authorization ?? {};
  if (!record || !Number.isSafeInteger(record.repositoryId) || record.repositoryId <= 0 ||
      !Number.isSafeInteger(record.installationId) || record.installationId <= 0 ||
      !SHA.test(record.commitSha ?? '') || !DELIVERY_ID.test(record.deliveryId ?? '') ||
      !installation || installation.id !== record.installationId ||
      installation.repository_selection !== 'selected' || installation.suspended_at != null ||
      !repositoryPage || repositoryPage.complete !== true || !Array.isArray(repositoryPage.repositories) ||
      !Array.isArray(approvedRepositoryIds) ||
      !repository || repository.id !== record.repositoryId || repository.private !== true ||
      repository.archived === true || repository.fork === true ||
      !binding || binding.enabled !== true || binding.sourceDirection !== 'github-to-cheaply-git' ||
      binding.githubRepositoryId !== record.repositoryId ||
      !Number.isSafeInteger(binding.cheaplyGitRepositoryId) || binding.cheaplyGitRepositoryId <= 0 ||
      !COMPONENT.test(binding.githubOwner ?? '') || !COMPONENT.test(binding.githubRepositoryName ?? '') ||
      !COMPONENT.test(binding.cheaplyGitOwner ?? '') || !COMPONENT.test(binding.cheaplyGitRepositoryName ?? '') ||
      typeof repository.full_name !== 'string' ||
      repository.full_name.toLowerCase() !== `${binding.githubOwner}/${binding.githubRepositoryName}`.toLowerCase() ||
      (record.event === 'push' && (!Array.isArray(binding.allowedPushRefs) || !binding.allowedPushRefs.includes(record.ref))) ||
      (record.event === 'pull_request' && (!Array.isArray(binding.allowedPullRequestBaseRefs) ||
        !binding.allowedPullRequestBaseRefs.includes(record.ref)))) {
    fail('source_binding_invalid');
  }
  try {
    const selectedIds = validatePrivateInstallation({
      selection: installation.repository_selection,
      repositories: repositoryPage.repositories,
      approvedRepositoryIds,
    });
    const authorizationResult = authorizePrivateDelivery({
      repository,
      installationRepositoryIds: selectedIds,
      binding,
      event: record.event,
      after: record.commitSha,
      ref: record.ref,
    });
    if (authorizationResult.repositoryId !== record.repositoryId ||
        authorizationResult.commitSha !== record.commitSha.toLowerCase()) fail('source_binding_invalid');
  } catch {
    fail('source_binding_invalid');
  }
  return Object.freeze({
    repositoryId: record.repositoryId,
    commitSha: record.commitSha.toLowerCase(),
    deliveryId: record.deliveryId,
    fetchRef: eventRef(record),
    githubOwner: binding.githubOwner,
    githubRepositoryName: binding.githubRepositoryName,
    cheaplyGitRepositoryId: binding.cheaplyGitRepositoryId,
    cheaplyGitOwner: binding.cheaplyGitOwner,
    cheaplyGitRepositoryName: binding.cheaplyGitRepositoryName,
  });
}

function authEnvironment({ githubToken, cheaplyGitUsername, cheaplyGitToken, githubRemote, cheaplyRemote }) {
  const githubBasic = Buffer.from(`x-access-token:${githubToken}`).toString('base64');
  const giteaBasic = Buffer.from(`${cheaplyGitUsername}:${cheaplyGitToken}`).toString('base64');
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: `http.${githubRemote}.extraHeader`,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${githubBasic}`,
    GIT_CONFIG_KEY_2: `http.${cheaplyRemote}.extraHeader`,
    GIT_CONFIG_VALUE_2: `AUTHORIZATION: basic ${giteaBasic}`,
  };
}

function defaultRunGit({ gitBinary, args, cwd, env, timeoutMs, maxOutputBytes }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnProcess(gitBinary, args, {
      cwd,
      env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GIT_TRACE: '0', GIT_CURL_VERBOSE: '0' },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outputs = { stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0 };
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectPromise(new Error('git_timeout'));
    }, timeoutMs);
    function collect(stream, chunksKey, sizeKey) {
      stream.on('data', (chunk) => {
        outputs[sizeKey] += chunk.byteLength;
        if (outputs[sizeKey] > maxOutputBytes) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.kill('SIGKILL');
          rejectPromise(new Error('git_output_limit'));
          return;
        }
        outputs[chunksKey].push(Buffer.from(chunk));
      });
    }
    collect(child.stdout, 'stdout', 'stdoutBytes');
    collect(child.stderr, 'stderr', 'stderrBytes');
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error('git_unavailable'));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout: Buffer.concat(outputs.stdout, outputs.stdoutBytes).toString('utf8'),
      });
    });
  });
}

function insideRoot(root, candidate) {
  const path = relative(root, candidate);
  return path !== '' && !path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path);
}

/**
 * Fetch a current GitHub event ref using a short-lived contents-read token and
 * publish that exact commit to a create-only CI ref in its mapped private
 * Cheaply Git repository. The source and destination credentials exist only
 * in the child process environment and are URL-scoped; neither is put in argv,
 * remotes, persistent Git config, error messages, or returned records.
 */
export function createGitSourceImporter({
  scratchRoot,
  cheaplyGitBaseUrl,
  readFreshSourceAuthorization,
  readGitHubContentsToken,
  readCheaplyGitRepository,
  readCheaplyGitWriteCredential,
  gitBinary = 'git',
  runGit = defaultRunGit,
  now = () => Date.now(),
  commandTimeoutMs = 60_000,
  maxOutputBytes = 256 * 1024,
}) {
  if (typeof scratchRoot !== 'string' || !isAbsolute(scratchRoot) ||
      typeof cheaplyGitBaseUrl !== 'string' ||
      typeof readFreshSourceAuthorization !== 'function' || typeof readGitHubContentsToken !== 'function' ||
      typeof readCheaplyGitRepository !== 'function' || typeof readCheaplyGitWriteCredential !== 'function' ||
      typeof gitBinary !== 'string' || !gitBinary || typeof runGit !== 'function' || typeof now !== 'function' ||
      !Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1000 || commandTimeoutMs > 300_000 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > 1024 * 1024) {
    throw new TypeError('Git source importer configuration is invalid.');
  }
  let giteaBase;
  try { giteaBase = new URL(cheaplyGitBaseUrl); } catch { throw new TypeError('Cheaply Git base URL is invalid.'); }
  if (giteaBase.protocol !== 'https:' || giteaBase.origin !== 'https://git.cheaply.fr' ||
      giteaBase.username || giteaBase.password || giteaBase.pathname !== '/' || giteaBase.search || giteaBase.hash) {
    throw new TypeError('Source import destination must be the approved HTTPS Cheaply Git origin.');
  }
  const root = resolve(scratchRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try { chmodSync(root, 0o700); } catch { /* Windows ACLs are managed by the host package. */ }

  return Object.freeze({
    async importExactEventCommit({ record }) {
      const authorization = await readFreshSourceAuthorization(record);
      const source = safeBinding({ record, authorization });
      const target = await readCheaplyGitRepository({ repositoryId: source.cheaplyGitRepositoryId });
      if (!target || target.id !== source.cheaplyGitRepositoryId || target.private !== true ||
          typeof target.full_name !== 'string' ||
          target.full_name.toLowerCase() !== `${source.cheaplyGitOwner}/${source.cheaplyGitRepositoryName}`.toLowerCase()) {
        fail('cheaply_git_repository_invalid');
      }
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp <= 0) fail('clock_invalid');
      const githubCredential = await readGitHubContentsToken({
        installationId: record.installationId,
        repositoryId: source.repositoryId,
      });
      if (!githubCredential || !token(githubCredential.token) || !expiresSoon(githubCredential.expiresAt, timestamp)) {
        fail('github_contents_token_invalid');
      }
      const giteaCredential = await readCheaplyGitWriteCredential({
        repositoryId: source.cheaplyGitRepositoryId,
      });
      if (!giteaCredential || !COMPONENT.test(giteaCredential.username ?? '') || !token(giteaCredential.token)) {
        fail('cheaply_git_credential_invalid');
      }

      const scratch = mkdtempSync(resolve(root, 'github-ci-'));
      try { chmodSync(scratch, 0o700); } catch { /* Enforced by the enclosing host ACL on Windows. */ }
      if (!insideRoot(root, resolve(scratch))) fail('scratch_path_invalid');
      const githubRemote = `https://github.com/${source.githubOwner}/${source.githubRepositoryName}.git`;
      const cheaplyRemote = `https://git.cheaply.fr/${source.cheaplyGitOwner}/${source.cheaplyGitRepositoryName}.git`;
      const authEnv = authEnvironment({
        githubToken: githubCredential.token,
        cheaplyGitUsername: giteaCredential.username,
        cheaplyGitToken: giteaCredential.token,
        githubRemote,
        cheaplyRemote,
      });
      const targetRef = `refs/heads/ci/github/${source.repositoryId}/${source.deliveryId}`;

      async function git(args) {
        let result;
        try {
          result = await runGit({
            gitBinary, args, cwd: scratch, env: authEnv,
            timeoutMs: commandTimeoutMs, maxOutputBytes,
          });
        } catch {
          fail('git_command_unavailable');
        }
        if (!result || !Number.isSafeInteger(result.code) || typeof result.stdout !== 'string') {
          fail('git_command_result_invalid');
        }
        if (result.code !== 0) fail('git_command_failed');
        return result.stdout.trim();
      }

      try {
        await git(['init', '--quiet', '.']);
        await git(['remote', 'add', 'github', githubRemote]);
        await git(['remote', 'add', 'cheaply', cheaplyRemote]);
        await git(['fetch', '--no-tags', '--depth=1', 'github', source.fetchRef]);
        const fetchedSha = await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
        if (fetchedSha.toLowerCase() !== source.commitSha) fail('source_ref_moved');

        const existing = await git(['ls-remote', '--heads', 'cheaply', targetRef]);
        if (existing) {
          const [existingSha, existingRef, ...extra] = existing.split(/\s+/);
          if (extra.length || existingRef !== targetRef || existingSha.toLowerCase() !== source.commitSha) {
            fail('ci_ref_conflict');
          }
          return Object.freeze({
            repositoryId: source.repositoryId,
            cheaplyGitRepositoryId: source.cheaplyGitRepositoryId,
            commitSha: source.commitSha,
            ref: targetRef,
            status: 'already_present',
          });
        }

        await git([
          'push', '--porcelain', `--force-with-lease=${targetRef}:`,
          'cheaply', `${source.commitSha}:${targetRef}`,
        ]);
        return Object.freeze({
          repositoryId: source.repositoryId,
          cheaplyGitRepositoryId: source.cheaplyGitRepositoryId,
          commitSha: source.commitSha,
          ref: targetRef,
          status: 'imported',
        });
      } finally {
        if (!insideRoot(root, resolve(scratch))) fail('scratch_path_invalid');
        rmSync(scratch, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      }
    },
  });
}
