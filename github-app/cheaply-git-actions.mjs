import { createHash } from 'node:crypto';

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_INPUTS = 20;
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_RUN_SCAN = 500;
const RUN_PAGE_SIZE = 50;
const FULL_SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;
const OWNER_OR_REPO = /^[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,120}\.ya?ml$/i;

export class CheaplyGitActionsError extends Error {
  constructor(code, status = null) {
    super('Cheaply Git Actions request failed.');
    this.name = 'CheaplyGitActionsError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, status = null) {
  throw new CheaplyGitActionsError(code, status);
}

function validRepoId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validateInputs(inputs) {
  if (inputs === undefined) return {};
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      Object.keys(inputs).length > MAX_INPUTS) {
    fail('workflow_inputs_invalid');
  }
  let bytes = 0;
  const safe = {};
  for (const [key, value] of Object.entries(inputs)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 2048) {
      fail('workflow_inputs_invalid');
    }
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    safe[key] = value;
  }
  if (bytes > MAX_INPUT_BYTES) fail('workflow_inputs_too_large');
  return Object.freeze(safe);
}

async function boundedJson(response, acceptedStatuses) {
  if (!acceptedStatuses.includes(response.status)) fail('gitea_api_status', response.status);
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    fail('gitea_api_response_too_large', response.status);
  }
  if (!response.body) fail('gitea_api_empty_response', response.status);
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > MAX_RESPONSE_BYTES) fail('gitea_api_response_too_large', response.status);
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    fail('gitea_api_invalid_json', response.status);
  }
}

function validateSameOriginUrl(value, base, pathPrefix) {
  if (typeof value !== 'string') fail('gitea_run_url_invalid');
  let url;
  try { url = new URL(value); } catch { fail('gitea_run_url_invalid'); }
  if (url.origin !== base.origin || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(pathPrefix)) {
    fail('gitea_run_url_invalid');
  }
  return url.href;
}

/**
 * A repository-bound Gitea Actions API client. Keep one instance per
 * repository credential so a token cannot be accidentally reused for a
 * different GitHub→Cheaply Git binding. It dispatches only a named workflow
 * on an explicit branch and returns Gitea's exact run identity for later
 * polling; callers must still compare the observed head SHA with the approved
 * source SHA before creating a successful GitHub Check Run.
 */
export function createCheaplyGitActionsClient({
  baseUrl,
  token,
  repository,
  artifactDownloadOrigins = [],
  maxArtifactBytes = 512 * 1024 * 1024,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = 10_000,
}) {
  if (typeof baseUrl !== 'string' || typeof token !== 'string' || token.length < 20 ||
      !repository || !validRepoId(repository.id) || !OWNER_OR_REPO.test(repository.owner ?? '') ||
      !OWNER_OR_REPO.test(repository.name ?? '') || typeof fetchImpl !== 'function' ||
      !Array.isArray(artifactDownloadOrigins) ||
      !Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1024 || maxArtifactBytes > 1024 * 1024 * 1024 ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 30_000) {
    throw new TypeError('Cheaply Git Actions configuration is invalid.');
  }
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError('Cheaply Git API URL is invalid.'); }
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || !base.pathname.replace(/\/$/, '').endsWith('/api/v1')) {
    throw new TypeError('Cheaply Git API URL must end at a clean /api/v1 origin.');
  }
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(base.hostname)) {
    throw new TypeError('Cheaply Git API must use HTTPS outside loopback tests.');
  }
  const apiBase = new URL(base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`, base.origin);
  const allowedArtifactOrigins = new Set([base.origin]);
  for (const origin of artifactDownloadOrigins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new TypeError('Artifact download origins must be HTTPS origins.'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new TypeError('Artifact download origins must be clean HTTPS origins.');
    }
    allowedArtifactOrigins.add(parsed.origin);
  }
  const repo = Object.freeze({ id: repository.id, owner: repository.owner, name: repository.name });
  const repoPath = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

  async function request(path, { method = 'GET', body, statuses = [200] } = {}) {
    const url = new URL(path.replace(/^\//, ''), apiBase);
    if (url.origin !== apiBase.origin || !url.pathname.startsWith(apiBase.pathname)) fail('gitea_api_origin_invalid');
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          accept: 'application/json',
          authorization: `token ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      fail('gitea_api_unavailable');
    }
    if (response.status >= 300 && response.status < 400) fail('gitea_api_redirect_rejected', response.status);
    return boundedJson(response, statuses);
  }

  async function boundedArchive(response) {
    if (response.status !== 200 || response.redirected || !response.body) fail('artifact_download_status', response.status);
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxArtifactBytes)) {
      fail('artifact_too_large', response.status);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxArtifactBytes) fail('artifact_too_large', response.status);
      chunks.push(Buffer.from(chunk));
    }
    const archive = Buffer.concat(chunks, total);
    return Object.freeze({ archive, size: total, digest: `sha256:${createHash('sha256').update(archive).digest('hex')}` });
  }

  return Object.freeze({
    repository: repo,

    async dispatchWorkflow({ repositoryId, workflowId, ref, commitSha, inputs }) {
      if (repositoryId !== repo.id) fail('repository_binding_mismatch');
      if (!WORKFLOW.test(workflowId ?? '') || !REF.test(ref ?? '') || !FULL_SHA.test(commitSha ?? '')) {
        fail('workflow_dispatch_identity_invalid');
      }
      const payload = { ref, inputs: validateInputs(inputs) };
      const result = await request(
        `${repoPath}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches?return_run_details=true`,
        { method: 'POST', body: payload, statuses: [200] },
      );
      if (!validRepoId(result.workflow_run_id)) fail('workflow_run_identity_missing');
      const runPrefix = `${apiBase.pathname}repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/runs/`;
      const htmlPrefix = `/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/runs/`;
      const runUrl = validateSameOriginUrl(result.run_url, base, runPrefix);
      const htmlUrl = validateSameOriginUrl(result.html_url, base, htmlPrefix);
      return Object.freeze({
        repositoryId: repo.id,
        workflowId,
        runId: result.workflow_run_id,
        runUrl,
        htmlUrl,
        expectedCommitSha: commitSha.toLowerCase(),
        ref,
        event: 'workflow_dispatch',
      });
    },

    async readWorkflowRun(expected) {
      if (!expected || expected.repositoryId !== repo.id || !validRepoId(expected.runId) ||
          !WORKFLOW.test(expected.workflowId ?? '') || !FULL_SHA.test(expected.expectedCommitSha ?? '') ||
          !REF.test(expected.ref ?? '')) fail('workflow_run_expectation_invalid');
      const result = await request(`${repoPath}/actions/runs/${expected.runId}`);
      if (result.id !== expected.runId || result.repository_id !== repo.id ||
          result.path !== `.gitea/workflows/${expected.workflowId}` ||
          typeof result.head_sha !== 'string' || result.head_sha.toLowerCase() !== expected.expectedCommitSha.toLowerCase() ||
          (result.head_branch !== expected.ref.slice('refs/heads/'.length)) ||
          result.event !== 'workflow_dispatch') {
        fail('workflow_run_binding_mismatch');
      }
      const state = result.status;
      if (!['requested', 'pending', 'queued', 'in_progress', 'success', 'failure', 'cancelled', 'skipped'].includes(state)) {
        fail('workflow_run_status_invalid');
      }
      return Object.freeze({
        repositoryId: repo.id,
        workflowId: expected.workflowId,
        runId: expected.runId,
        commitSha: result.head_sha.toLowerCase(),
        ref: expected.ref,
        status: state,
        conclusion: result.conclusion ?? null,
        attempt: Number.isSafeInteger(result.run_attempt) && result.run_attempt > 0 ? result.run_attempt : null,
        runUrl: validateSameOriginUrl(
          result.html_url,
          base,
          `/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/runs/`,
        ),
      });
    },

    async findWorkflowRuns(expected) {
      if (!expected || expected.repositoryId !== repo.id || !WORKFLOW.test(expected.workflowId ?? '') ||
          !FULL_SHA.test(expected.expectedCommitSha ?? '') || !REF.test(expected.ref ?? '') ||
          !Number.isSafeInteger(expected.notBefore) || expected.notBefore < 0) {
        fail('workflow_run_expectation_invalid');
      }
      const branch = expected.ref.slice('refs/heads/'.length);
      const matches = [];
      let totalCount = null;
      for (let page = 1; page <= MAX_RUN_SCAN / RUN_PAGE_SIZE; page += 1) {
        const query = new URLSearchParams({
          event: 'workflow_dispatch',
          branch,
          head_sha: expected.expectedCommitSha.toLowerCase(),
          page: String(page),
          limit: String(RUN_PAGE_SIZE),
        });
        const result = await request(
          `${repoPath}/actions/workflows/${encodeURIComponent(expected.workflowId)}/runs?${query}`,
        );
        if (!Number.isSafeInteger(result.total_count) || result.total_count < 0 ||
            result.total_count > MAX_RUN_SCAN || !Array.isArray(result.workflow_runs)) {
          fail('workflow_run_list_invalid');
        }
        if (totalCount === null) totalCount = result.total_count;
        if (result.total_count !== totalCount || result.workflow_runs.length > RUN_PAGE_SIZE) {
          fail('workflow_run_list_changed');
        }
        for (const run of result.workflow_runs) {
          if (!run || !validRepoId(run.id) || !validRepoId(run.repository_id) ||
              typeof run.created_at !== 'string' || !Number.isFinite(Date.parse(run.created_at)) ||
              !FULL_SHA.test(run.head_sha ?? '') || typeof run.head_branch !== 'string' ||
              typeof run.path !== 'string' || typeof run.event !== 'string' ||
              typeof run.html_url !== 'string') {
            fail('workflow_run_list_invalid');
          }
          const createdAt = Date.parse(run.created_at);
          if (run.repository_id !== repo.id || run.path !== `.gitea/workflows/${expected.workflowId}` ||
              run.event !== 'workflow_dispatch' || run.head_branch !== branch ||
              run.head_sha.toLowerCase() !== expected.expectedCommitSha.toLowerCase() ||
              createdAt < expected.notBefore) continue;
          const state = run.status;
          if (!['requested', 'pending', 'queued', 'in_progress', 'success', 'failure', 'cancelled', 'skipped'].includes(state)) {
            fail('workflow_run_status_invalid');
          }
          matches.push(Object.freeze({
            repositoryId: repo.id,
            workflowId: expected.workflowId,
            runId: run.id,
            commitSha: run.head_sha.toLowerCase(),
            ref: expected.ref,
            status: state,
            conclusion: run.conclusion ?? null,
            attempt: Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 ? run.run_attempt : null,
            createdAt,
            runUrl: validateSameOriginUrl(
              run.html_url,
              base,
              `/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/runs/`,
            ),
          }));
        }
        const readCount = Math.min(page * RUN_PAGE_SIZE, totalCount);
        if (readCount >= totalCount || result.workflow_runs.length === 0) break;
      }
      return Object.freeze(matches);
    },

    async readRunArtifacts(expected) {
      if (!expected || expected.repositoryId !== repo.id || !validRepoId(expected.runId) ||
          !WORKFLOW.test(expected.workflowId ?? '') || !FULL_SHA.test(expected.expectedCommitSha ?? '') || !REF.test(expected.ref ?? '')) {
        fail('workflow_run_expectation_invalid');
      }
      const run = await this.readWorkflowRun(expected);
      if (run.status !== 'success' || run.conclusion !== 'success') fail('artifact_run_not_successful');
      const result = await request(`${repoPath}/actions/runs/${expected.runId}/artifacts`);
      if (!Array.isArray(result.artifacts) || result.artifacts.length > 200) fail('artifact_list_invalid');
      const seen = new Set();
      const artifacts = result.artifacts.map((artifact) => {
        if (!artifact || !validRepoId(artifact.id) || seen.has(artifact.id) ||
            typeof artifact.name !== 'string' || artifact.name.length < 1 || artifact.name.length > 200 ||
            !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 0 ||
            artifact.size_in_bytes > maxArtifactBytes || artifact.expired !== false ||
            typeof artifact.expires_at !== 'string' || !Number.isFinite(Date.parse(artifact.expires_at)) ||
            Date.parse(artifact.expires_at) <= Date.now()) {
          fail('artifact_metadata_invalid');
        }
        seen.add(artifact.id);
        return Object.freeze({
          id: artifact.id,
          name: artifact.name,
          sizeInBytes: artifact.size_in_bytes,
          expiresAt: artifact.expires_at,
        });
      });
      return Object.freeze(artifacts);
    },

    async downloadRunArtifact(input) {
      const { artifactId, artifactName, ...expected } = input ?? {};
      if (!Number.isSafeInteger(artifactId) || artifactId <= 0 ||
          typeof artifactName !== 'string' || artifactName.length < 1 || artifactName.length > 200) {
        fail('artifact_identity_invalid');
      }
      const artifacts = await this.readRunArtifacts(expected);
      const matches = artifacts.filter((artifact) => artifact.id === artifactId && artifact.name === artifactName);
      if (matches.length !== 1) fail('artifact_binding_mismatch');
      let response;
      try {
        response = await fetchImpl(new URL(
          `${apiBase.pathname}repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/artifacts/${artifactId}/zip`,
          apiBase.origin,
        ), {
          method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { accept: 'application/zip', authorization: `token ${token}` },
        });
      } catch { fail('artifact_download_unavailable'); }
      if (response.status !== 302) fail('artifact_download_redirect_required', response.status);
      const location = response.headers.get('location');
      if (!location) fail('artifact_download_location_missing');
      let target;
      try { target = new URL(location, apiBase.origin); } catch { fail('artifact_download_location_invalid'); }
      if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
          !allowedArtifactOrigins.has(target.origin)) fail('artifact_download_origin_rejected');
      let archiveResponse;
      try {
        // Signed blob URLs are fetched without forwarding the repository token.
        archiveResponse = await fetchImpl(target, {
          method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { accept: 'application/zip' },
        });
      } catch { fail('artifact_blob_unavailable'); }
      const downloaded = await boundedArchive(archiveResponse);
      if (matches[0].sizeInBytes > 0 && downloaded.size !== matches[0].sizeInBytes) fail('artifact_size_mismatch');
      return Object.freeze({
        repositoryId: repo.id,
        runId: expected.runId,
        artifactId,
        artifactName,
        sizeInBytes: downloaded.size,
        artifactDigest: downloaded.digest,
        archive: downloaded.archive,
      });
    },
  });
}
