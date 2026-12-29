const DEFAULT_BASE_URL = 'https://git.cheaply.fr/api/v1';
const MAX_RESPONSE_BYTES = 256 * 1024;
const COMPONENT = /^[A-Za-z0-9_.-]{1,100}$/;

export class CheaplyGitRepositoryReadError extends Error {
  constructor(code, status = null) {
    super('Cheaply Git repository read failed.');
    this.name = 'CheaplyGitRepositoryReadError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status = null) { throw new CheaplyGitRepositoryReadError(code, status); }

async function boundedJson(response) {
  if (response.status < 200 || response.status >= 300) fail('cheaply_git_api_status', response.status);
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
    fail('cheaply_git_response_too_large', response.status);
  }
  if (!response.body) fail('cheaply_git_response_empty', response.status);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > MAX_RESPONSE_BYTES) fail('cheaply_git_response_too_large', response.status);
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')); }
  catch { fail('cheaply_git_response_invalid_json', response.status); }
}

/** Read one private Gitea repository using its own repository-scoped read credential. */
export function createCheaplyGitRepositoryReader({
  readToken,
  fetchImpl = globalThis.fetch,
  baseUrl = DEFAULT_BASE_URL,
  requestTimeoutMs = 10_000,
}) {
  if (typeof readToken !== 'function' || typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 30_000) {
    throw new TypeError('Cheaply Git repository reader configuration is invalid.');
  }
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Cheaply Git API base URL is invalid.'); }
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
      !base.pathname.replace(/\/$/, '').endsWith('/api/v1') ||
      (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(base.hostname))) {
    throw new TypeError('Cheaply Git API must use HTTPS and end at /api/v1.');
  }
  const apiBase = new URL(base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`, base.origin);

  return Object.freeze({
    async readRepository({ repositoryId, owner, name } = {}) {
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0 || !COMPONENT.test(owner ?? '') ||
          !COMPONENT.test(name ?? '')) fail('cheaply_git_repository_identity_invalid');
      let token;
      try { token = await readToken({ repositoryId }); }
      catch { fail('cheaply_git_repository_credential_unavailable'); }
      if (typeof token !== 'string' || token.length < 20 || token.length > 4096 || /\s/.test(token)) {
        fail('cheaply_git_repository_credential_invalid');
      }
      const path = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      let response;
      try {
        response = await fetchImpl(new URL(path, apiBase), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { accept: 'application/json', authorization: `token ${token}` },
        });
      } catch { fail('cheaply_git_api_unavailable'); }
      if (response.status >= 300 && response.status < 400) fail('cheaply_git_redirect_rejected', response.status);
      const repository = await boundedJson(response);
      if (!repository || repository.id !== repositoryId || repository.private !== true ||
          typeof repository.archived !== 'boolean' || repository.archived ||
          repository.name?.toLowerCase() !== name.toLowerCase() ||
          repository.owner?.login?.toLowerCase() !== owner.toLowerCase() ||
          repository.full_name?.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
        fail('cheaply_git_repository_mismatch');
      }
      return Object.freeze({
        id: repository.id,
        owner: repository.owner.login,
        name: repository.name,
        full_name: repository.full_name,
        private: true,
        archived: repository.archived,
      });
    },
  });
}
