import { createPrivateKey, createSign } from 'node:crypto';

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_API_VERSION = '2022-11-28';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REPOSITORIES = 100_000;

export class GitHubApiReadError extends Error {
  constructor(code, status = null) {
    super('GitHub API read failed.');
    this.name = 'GitHubApiReadError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status = null) {
  throw new GitHubApiReadError(code, status);
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function installationTokenExpiry(value, now, errorCode = 'installation_token_expiry_invalid') {
  const expiresAt = Date.parse(value);
  if (!Number.isFinite(expiresAt) || !Number.isSafeInteger(now) ||
      expiresAt <= now + 30_000 || expiresAt > now + 90 * 60_000) {
    fail(errorCode);
  }
  return expiresAt;
}

function validateContentsReadToken(response, repositoryId, now) {
  if (typeof response.token !== 'string' || response.token.length < 20 ||
      response.repository_selection !== 'selected' || !response.permissions ||
      response.permissions.contents !== 'read' || response.permissions.metadata !== 'read' ||
      Object.entries(response.permissions).some(([name, permission]) =>
        !['contents', 'metadata'].includes(name) || permission !== 'read') ||
      !Array.isArray(response.repositories) || response.repositories.length !== 1 ||
      response.repositories[0]?.id !== repositoryId) {
    fail('contents_token_scope_invalid');
  }
  return Object.freeze({ token: response.token, expiresAt: new Date(installationTokenExpiry(response.expires_at, now)).toISOString(), repositoryId });
}

function validateCheckWriteToken(response, repositoryId, now) {
  if (typeof response.token !== 'string' || response.token.length < 20 ||
      response.repository_selection !== 'selected' || !response.permissions ||
      response.permissions.checks !== 'write' || response.permissions.metadata !== 'read' ||
      Object.entries(response.permissions).some(([name, permission]) =>
        !['checks', 'metadata'].includes(name) || permission !== (name === 'checks' ? 'write' : 'read')) ||
      !Array.isArray(response.repositories) || response.repositories.length !== 1 ||
      response.repositories[0]?.id !== repositoryId) {
    fail('check_token_scope_invalid');
  }
  const expiresAt = installationTokenExpiry(response.expires_at, now, 'check_token_expiry_invalid');
  if (expiresAt > now + 70 * 60_000) fail('check_token_expiry_invalid');
  return Object.freeze({
    token: response.token,
    expiresAt,
    repositorySelection: 'selected',
    repositoryIds: Object.freeze([repositoryId]),
    permissions: Object.freeze({ checks: 'write', metadata: 'read' }),
  });
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function readAppJwt(appId, privateKey, now) {
  const issuedAt = Math.floor(now / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iat: issuedAt,
    exp: issuedAt + 540,
    iss: String(appId),
  }));
  const unsigned = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(privateKey, 'base64url')}`;
}

async function boundedJson(response) {
  if (response.status < 200 || response.status >= 300) {
    fail('github_api_status', response.status);
  }
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
    fail('github_api_response_too_large', response.status);
  }
  if (!response.body) fail('github_api_empty_response', response.status);

  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > MAX_RESPONSE_BYTES) fail('github_api_response_too_large', response.status);
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    fail('github_api_invalid_json', response.status);
  }
}

/**
 * Creates production-shaped GitHub App readers for the private-source webhook.
 * The installation token is minted per list operation, has metadata:read only,
 * stays in this closure, and is never returned to the webhook caller.
 */
export function createGitHubInstallationReaders({
  appId,
  privateKey,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_API_BASE,
  apiVersion = DEFAULT_API_VERSION,
  now = () => Date.now(),
  requestTimeoutMs = 10_000,
}) {
  if (!(typeof appId === 'string' || Number.isSafeInteger(appId)) || !/^\d+$/.test(String(appId)) ||
      String(appId) === '0' || typeof privateKey !== 'string' || privateKey.length < 100 ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 30_000 ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(apiVersion)) {
    throw new TypeError('GitHub App reader configuration is invalid.');
  }
  let key;
  try {
    key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('Unsupported key type');
  } catch {
    throw new TypeError('A valid RSA GitHub App private key is required.');
  }
  let base;
  try {
    base = new URL(apiBase);
  } catch {
    throw new TypeError('GitHub API base must be an HTTPS origin.');
  }
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new TypeError('GitHub API base must be a clean HTTPS origin.');
  }

  async function request(path, { token, jwt, method = 'GET', body } = {}) {
    if (typeof path !== 'string' || !/^\/[A-Za-z0-9_./?=&-]+$/.test(path) || path.includes('..')) {
      fail('github_api_path_invalid');
    }
    const url = new URL(path, base);
    if (url.origin !== base.origin) fail('github_api_origin_invalid');
    const authorization = token ?? jwt;
    if (typeof authorization !== 'string' || !authorization) fail('github_api_auth_missing');
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `${token ? 'Bearer' : 'Bearer'} ${authorization}`,
          'x-github-api-version': apiVersion,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      fail('github_api_unavailable');
    }
    if (response.status >= 300 && response.status < 400) fail('github_api_redirect_rejected', response.status);
    return boundedJson(response);
  }

  function jwt() {
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) fail('github_clock_invalid');
    return readAppJwt(String(appId), key, timestamp);
  }

  async function createMetadataToken(installationId) {
    if (!positiveId(installationId)) fail('installation_id_invalid');
    const response = await request(`/app/installations/${installationId}/access_tokens`, {
      jwt: jwt(), method: 'POST', body: { permissions: { metadata: 'read' } },
    });
    if (typeof response.token !== 'string' || response.token.length < 20 ||
        typeof response.expires_at !== 'string' || !Number.isFinite(Date.parse(response.expires_at)) ||
        response.repository_selection !== 'selected' || !response.permissions ||
        response.permissions.metadata !== 'read' ||
        Object.entries(response.permissions).some(([name, permission]) => name !== 'metadata' || permission !== 'read')) {
      fail('metadata_token_scope_invalid');
    }
    const currentTime = now();
    installationTokenExpiry(response.expires_at, currentTime, 'metadata_token_expiry_invalid');
    return response.token;
  }

  return Object.freeze({
    async readInstallation(installationId) {
      if (!positiveId(installationId)) fail('installation_id_invalid');
      const installation = await request(`/app/installations/${installationId}`, { jwt: jwt() });
      if (installation.id !== installationId || installation.repository_selection !== 'selected') {
        fail('installation_selection_invalid');
      }
      return Object.freeze({
        id: installation.id,
        repository_selection: installation.repository_selection,
        suspended_at: installation.suspended_at ?? null,
        target_type: installation.target_type ?? null,
        target_id: installation.target_id ?? null,
      });
    },

    async listInstallationRepositories(installationId) {
      if (!positiveId(installationId)) fail('installation_id_invalid');
      const token = await createMetadataToken(installationId);
      const repositories = [];
      const seen = new Set();
      let totalCount = null;
      for (let page = 1; page <= 1000; page += 1) {
        const result = await request(`/installation/repositories?per_page=100&page=${page}`, { token });
        if (!Number.isSafeInteger(result.total_count) || result.total_count < 0 ||
            result.total_count > MAX_REPOSITORIES || !Array.isArray(result.repositories)) {
          fail('installation_repository_page_invalid');
        }
        if (totalCount === null) totalCount = result.total_count;
        if (result.total_count !== totalCount) fail('installation_repository_snapshot_changed');
        for (const repository of result.repositories) {
          if (!repository || !positiveId(repository.id) || typeof repository.private !== 'boolean' ||
              typeof repository.archived !== 'boolean' || typeof repository.fork !== 'boolean' || seen.has(repository.id)) {
            fail('installation_repository_page_invalid');
          }
          seen.add(repository.id);
          repositories.push(Object.freeze({
            id: repository.id,
            private: repository.private,
            archived: repository.archived,
            fork: repository.fork,
            full_name: typeof repository.full_name === 'string' ? repository.full_name : null,
          }));
        }
        if (repositories.length > totalCount) fail('installation_repository_snapshot_changed');
        if (repositories.length === totalCount) {
          return Object.freeze({ complete: true, repositories: Object.freeze(repositories) });
        }
        if (result.repositories.length === 0) fail('installation_repository_page_incomplete');
      }
      fail('installation_repository_page_limit');
    },

    async createContentsReadToken(installationId, repositoryId) {
      if (!positiveId(installationId)) fail('installation_id_invalid');
      if (!positiveId(repositoryId)) fail('repository_id_invalid');
      const currentTime = now();
      if (!Number.isSafeInteger(currentTime) || currentTime <= 0) fail('github_clock_invalid');
      const response = await request(`/app/installations/${installationId}/access_tokens`, {
        jwt: jwt(),
        method: 'POST',
        body: { repository_ids: [repositoryId], permissions: { contents: 'read' } },
      });
      return validateContentsReadToken(response, repositoryId, currentTime);
    },

    async createCheckWriteToken(installationId, repositoryId) {
      if (!positiveId(installationId)) fail('installation_id_invalid');
      if (!positiveId(repositoryId)) fail('repository_id_invalid');
      const currentTime = now();
      if (!Number.isSafeInteger(currentTime) || currentTime <= 0) fail('github_clock_invalid');
      const response = await request(`/app/installations/${installationId}/access_tokens`, {
        jwt: jwt(),
        method: 'POST',
        body: { repository_ids: [repositoryId], permissions: { checks: 'write', metadata: 'read' } },
      });
      return validateCheckWriteToken(response, repositoryId, currentTime);
    },
  });
}
