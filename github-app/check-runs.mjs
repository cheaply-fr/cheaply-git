const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_API_VERSION = '2022-11-28';
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const DELIVERY_ID = /^[0-9a-f-]{16,80}$/i;
const OWNER_OR_REPO = /^[A-Za-z0-9_.-]{1,100}$/;
const CONCLUSIONS = new Set(['success', 'failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'skipped', 'stale']);

export class GitHubCheckRunError extends Error {
  constructor(code, status = null) {
    super('GitHub check-run operation failed.');
    this.name = 'GitHubCheckRunError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status = null) {
  throw new GitHubCheckRunError(code, status);
}

function validRepository({ installationId, repositoryId, owner, repository, sha, deliveryId }) {
  if (!Number.isSafeInteger(installationId) || installationId <= 0 ||
      !Number.isSafeInteger(repositoryId) || repositoryId <= 0 ||
      typeof owner !== 'string' || !OWNER_OR_REPO.test(owner) ||
      typeof repository !== 'string' || !OWNER_OR_REPO.test(repository) ||
      typeof sha !== 'string' || !SHA.test(sha) ||
      typeof deliveryId !== 'string' || !DELIVERY_ID.test(deliveryId)) {
    fail('check_identity_invalid');
  }
}

function validateToken(token, repositoryId, now) {
  const permissions = token?.permissions;
  const keys = permissions && Object.keys(permissions).sort();
  if (!token || typeof token.token !== 'string' || token.token.length < 20 ||
      token.repositorySelection !== 'selected' ||
      !Array.isArray(token.repositoryIds) || token.repositoryIds.length !== 1 || token.repositoryIds[0] !== repositoryId ||
      !keys || keys.join(',') !== 'checks,metadata' || permissions.checks !== 'write' || permissions.metadata !== 'read' ||
      !Number.isSafeInteger(token.expiresAt) || token.expiresAt <= now + 30_000 || token.expiresAt > now + 70 * 60_000) {
    fail('check_token_scope_invalid');
  }
  return token.token;
}

function validCheckRun(result, { checkRunId, sha, deliveryId, checkName, appId, status }) {
  if (!result || !Number.isSafeInteger(result.id) || result.id <= 0 ||
      (checkRunId !== undefined && result.id !== checkRunId) ||
      result.head_sha?.toLowerCase() !== sha.toLowerCase() || result.external_id !== deliveryId ||
      result.name !== checkName || result.status !== status || result.app?.id !== appId) {
    fail('check_run_binding_mismatch');
  }
  return result.id;
}

/** GitHub Checks API writer. Tokens are exact-repository scoped and stay private to this closure. */
export function createGitHubCheckRunWriter({
  appId,
  mintInstallationToken,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_API_BASE,
  apiVersion = DEFAULT_API_VERSION,
  checkName = 'Cheaply Git CI',
  now = () => Date.now(),
  requestTimeoutMs = 10_000,
}) {
  if (!Number.isSafeInteger(appId) || appId <= 0 || typeof mintInstallationToken !== 'function' ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      typeof checkName !== 'string' || checkName.length < 1 || checkName.length > 100 ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 30_000 ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(apiVersion)) {
    throw new TypeError('GitHub check-run writer configuration is invalid.');
  }
  let base;
  try { base = new URL(apiBase); } catch { throw new TypeError('GitHub API base must be an HTTPS origin.'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new TypeError('GitHub API base must be a clean HTTPS origin.');
  }

  async function tokenFor(identity) {
    const nowMs = now();
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0) fail('check_clock_invalid');
    let token;
    try {
      token = await mintInstallationToken(identity.installationId, {
        repositoryIds: [identity.repositoryId],
        permissions: { checks: 'write', metadata: 'read' },
      });
    } catch {
      fail('check_token_unavailable');
    }
    return validateToken(token, identity.repositoryId, nowMs);
  }

  async function request(path, { token, method = 'GET', body }) {
    if (!/^\/repos\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/(?:check-runs(?:\/[1-9][0-9]*)?|commits\/[0-9a-f]{40}\/check-runs)(?:\?[^#]*)?$/.test(path)) {
      fail('check_api_path_invalid');
    }
    const url = new URL(path, base);
    if (url.origin !== base.origin) fail('check_api_origin_invalid');
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': apiVersion,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      fail('check_api_unavailable');
    }
    if (response.status >= 300 && response.status < 400) fail('check_api_redirect_rejected', response.status);
    if (response.status < 200 || response.status >= 300) fail('check_api_status', response.status);
    if (!response.body) fail('check_api_empty_response', response.status);
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 256 * 1024) fail('check_api_response_too_large', response.status);
      chunks.push(Buffer.from(chunk));
    }
    try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')); }
    catch { fail('check_api_invalid_json', response.status); }
  }

  function apiPath(owner, repository, checkRunId) {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/check-runs${checkRunId ? `/${checkRunId}` : ''}`;
  }

  function checkListPath(owner, repository, sha) {
    const query = new URLSearchParams({ check_name: checkName, app_id: String(appId), per_page: '100' });
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/commits/${sha.toLowerCase()}/check-runs?${query}`;
  }

  return Object.freeze({
    async start({ installationId, repositoryId, owner, repository, sha, deliveryId }) {
      const identity = { installationId, repositoryId, owner, repository, sha, deliveryId };
      validRepository(identity);
      const token = await tokenFor(identity);
      const existing = await request(checkListPath(owner, repository, sha), { token });
      if (!Number.isSafeInteger(existing.total_count) || existing.total_count < 0 ||
          existing.total_count > 100 || !Array.isArray(existing.check_runs) ||
          existing.check_runs.length !== existing.total_count) {
        fail('check_run_list_incomplete');
      }
      const matching = existing.check_runs.filter((run) =>
        run?.head_sha?.toLowerCase() === sha.toLowerCase() && run.external_id === deliveryId &&
        run.name === checkName && run.app?.id === appId);
      if (matching.length > 1) fail('check_run_ambiguous');
      if (matching.length === 1) {
        validCheckRun(matching[0], { sha, deliveryId, checkName, appId, status: 'in_progress' });
        return Object.freeze({ checkRunId: matching[0].id, repositoryId, installationId, sha: sha.toLowerCase(), deliveryId, checkName });
      }
      const startedAt = now();
      const result = await request(apiPath(owner, repository), {
        token,
        method: 'POST',
        body: {
          name: checkName,
          head_sha: sha.toLowerCase(),
          status: 'in_progress',
          started_at: new Date(startedAt).toISOString(),
          external_id: deliveryId,
        },
      });
      const checkRunId = validCheckRun(result, { sha, deliveryId, checkName, appId, status: 'in_progress' });
      return Object.freeze({ checkRunId, repositoryId, installationId, sha: sha.toLowerCase(), deliveryId, checkName });
    },

    async complete({ installationId, repositoryId, owner, repository, sha, deliveryId, checkRunId, conclusion, summary }) {
      const identity = { installationId, repositoryId, owner, repository, sha, deliveryId };
      validRepository(identity);
      if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0 || !CONCLUSIONS.has(conclusion) ||
          typeof summary !== 'string' || summary.length < 1 || summary.length > 20_000) {
        fail('check_completion_invalid');
      }
      const token = await tokenFor(identity);
      const path = apiPath(owner, repository, checkRunId);
      const existing = await request(path, { token });
      if (existing?.status === 'completed') {
        validCheckRun(existing, { checkRunId, sha, deliveryId, checkName, appId, status: 'completed' });
        if (existing.conclusion !== conclusion || existing.output?.title !== checkName || existing.output?.summary !== summary) {
          fail('check_completed_with_different_result');
        }
        return Object.freeze({ checkRunId, repositoryId, installationId, sha: sha.toLowerCase(), deliveryId, status: 'completed', conclusion });
      }
      validCheckRun(existing, { checkRunId, sha, deliveryId, checkName, appId, status: 'in_progress' });
      const completedAt = now();
      const result = await request(path, {
        token,
        method: 'PATCH',
        body: {
          status: 'completed',
          conclusion,
          completed_at: new Date(completedAt).toISOString(),
          output: { title: checkName, summary },
        },
      });
      validCheckRun(result, { checkRunId, sha, deliveryId, checkName, appId, status: 'completed' });
      if (result.conclusion !== conclusion) fail('check_conclusion_mismatch');
      return Object.freeze({ checkRunId, repositoryId, installationId, sha: sha.toLowerCase(), deliveryId, status: 'completed', conclusion });
    },
  });
}
