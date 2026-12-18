import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCheaplyGitActionsClient, CheaplyGitActionsError } from './cheaply-git-actions.mjs';

const baseUrl = 'https://git.cheaply.fr/api/v1';
const token = 'repository-bound-test-token-1234567890';
const repository = Object.freeze({ id: 73, owner: 'cheaply-fr', name: 'pdfeditor-cheaply-fr' });
const sha = 'a'.repeat(40);
const expected = Object.freeze({
  repositoryId: repository.id,
  workflowId: 'ci.yml',
  runId: 812,
  expectedCommitSha: sha,
  ref: 'refs/heads/cheaply-ci/3/abc123',
});

function response(body, status = 200, headers = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function dispatchResponse(overrides = {}) {
  return {
    workflow_run_id: 812,
    run_url: 'https://git.cheaply.fr/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    html_url: 'https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    ...overrides,
  };
}

function runResponse(overrides = {}) {
  return {
    id: expected.runId,
    repository_id: repository.id,
    path: '.gitea/workflows/ci.yml',
    head_sha: sha,
    head_branch: 'cheaply-ci/3/abc123',
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    run_attempt: 1,
    html_url: 'https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    ...overrides,
  };
}

function listedRun(overrides = {}) {
  return {
    id: 812,
    repository_id: repository.id,
    path: '.gitea/workflows/ci.yml',
    head_sha: sha,
    head_branch: 'cheaply-ci/3/abc123',
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    run_attempt: 1,
    created_at: '2026-12-18T12:15:00Z',
    html_url: 'https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    ...overrides,
  };
}

function client(fetchImpl) {
  return createCheaplyGitActionsClient({ baseUrl, token, repository, fetchImpl });
}

test('dispatches only the bound repo workflow/ref and returns exact native run identity', async () => {
  const calls = [];
  const api = client(async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response(dispatchResponse());
  });
  const run = await api.dispatchWorkflow({
    repositoryId: 73,
    workflowId: 'ci.yml',
    ref: expected.ref,
    commitSha: sha,
    inputs: { source_sha: sha, delivery_id: 'abc123' },
  });

  assert.deepEqual(run, {
    repositoryId: 73,
    workflowId: 'ci.yml',
    runId: 812,
    runUrl: 'https://git.cheaply.fr/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    htmlUrl: 'https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
    expectedCommitSha: sha,
    ref: expected.ref,
    event: 'workflow_dispatch',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/workflows/ci.yml/dispatches');
  assert.equal(calls[0].url.searchParams.get('return_run_details'), 'true');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, `token ${token}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    ref: expected.ref,
    inputs: { source_sha: sha, delivery_id: 'abc123' },
  });
});

test('rejects a repository, workflow, branch or source SHA outside the validated binding', async () => {
  const api = client(async () => response(dispatchResponse()));
  for (const input of [
    { repositoryId: 74, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha },
    { repositoryId: 73, workflowId: '../ci.yml', ref: expected.ref, commitSha: sha },
    { repositoryId: 73, workflowId: 'ci.yml', ref: 'refs/tags/v1', commitSha: sha },
    { repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: 'HEAD' },
  ]) {
    await assert.rejects(api.dispatchWorkflow(input), (error) => error instanceof CheaplyGitActionsError);
  }
});

test('rejects non-string, oversized and excessive workflow inputs', async () => {
  const api = client(async () => response(dispatchResponse()));
  const valid = { repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha };
  await assert.rejects(api.dispatchWorkflow({ ...valid, inputs: { source_sha: 123 } }),
    (error) => error.code === 'workflow_inputs_invalid');
  await assert.rejects(api.dispatchWorkflow({ ...valid, inputs: { 'bad key': 'x' } }),
    (error) => error.code === 'workflow_inputs_invalid');
  await assert.rejects(api.dispatchWorkflow({ ...valid, inputs: { source_sha: 'x'.repeat(5000) } }),
    (error) => error.code === 'workflow_inputs_invalid');
  await assert.rejects(api.dispatchWorkflow({
    ...valid,
    inputs: Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`input_${index}`, 'x'])),
  }), (error) => error.code === 'workflow_inputs_invalid');
});

test('rejects redirects, malformed identities and cross-origin run links without exposing token', async () => {
  const redirected = client(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } }));
  await assert.rejects(redirected.dispatchWorkflow({
    repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha,
  }), (error) => error.code === 'gitea_api_redirect_rejected' && !error.message.includes(token));

  for (const bad of [
    { workflow_run_id: 0 },
    { run_url: 'https://attacker.invalid/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812' },
    { html_url: 'https://git.cheaply.fr.evil/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812' },
    { html_url: 'https://git.cheaply.fr/admin/users' },
  ]) {
    const api = client(async () => response(dispatchResponse(bad)));
    await assert.rejects(api.dispatchWorkflow({
      repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha,
    }), CheaplyGitActionsError);
  }
});

test('reads only a run matching exact repo, workflow, attempt source SHA, branch and event', async () => {
  let observedUrl;
  const api = client(async (url) => {
    observedUrl = new URL(url);
    return response(runResponse());
  });
  const result = await api.readWorkflowRun(expected);
  assert.equal(observedUrl.pathname, '/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812');
  assert.deepEqual(result, {
    repositoryId: 73,
    workflowId: 'ci.yml',
    runId: 812,
    commitSha: sha,
    ref: expected.ref,
    status: 'in_progress',
    conclusion: null,
    attempt: 1,
    runUrl: 'https://git.cheaply.fr/cheaply-fr/pdfeditor-cheaply-fr/actions/runs/812',
  });
});

test('fails closed when any returned run binding or state differs', async () => {
  for (const bad of [
    { id: 813 },
    { repository_id: 74 },
    { path: '.gitea/workflows/other.yml' },
    { head_sha: 'b'.repeat(40) },
    { head_branch: 'main' },
    { event: 'push' },
    { status: 'unknown' },
  ]) {
    const api = client(async () => response(runResponse(bad)));
    await assert.rejects(api.readWorkflowRun(expected), CheaplyGitActionsError);
  }
  const redirect = client(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } }));
  await assert.rejects(redirect.readWorkflowRun(expected), (error) => error.code === 'gitea_api_redirect_rejected');
});

test('reconciles an uncertain dispatch using exact repo, workflow, branch, SHA, event and timestamp', async () => {
  let observedUrl;
  const api = client(async (url) => {
    observedUrl = new URL(url);
    return response({ total_count: 3, workflow_runs: [
      listedRun(),
      listedRun({ id: 811, created_at: '2026-12-18T12:10:00Z' }),
      listedRun({ id: 810, head_sha: 'b'.repeat(40) }),
    ] });
  });
  const matches = await api.findWorkflowRuns({
    ...expected,
    notBefore: Date.parse('2026-12-18T12:14:00Z'),
  });
  assert.equal(observedUrl.pathname, '/api/v1/repos/cheaply-fr/pdfeditor-cheaply-fr/actions/workflows/ci.yml/runs');
  assert.equal(observedUrl.searchParams.get('event'), 'workflow_dispatch');
  assert.equal(observedUrl.searchParams.get('branch'), 'cheaply-ci/3/abc123');
  assert.equal(observedUrl.searchParams.get('head_sha'), sha);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].runId, 812);
  assert.equal(matches[0].createdAt, Date.parse('2026-12-18T12:15:00Z'));
});

test('paginates bounded run reconciliation and rejects unstable or malformed results', async () => {
  const calls = [];
  const runs = Array.from({ length: 51 }, (_, index) => listedRun({
    id: 900 + index,
    created_at: `2026-12-18T12:${String(index % 60).padStart(2, '0')}:00Z`,
  }));
  const api = client(async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const page = Number(parsed.searchParams.get('page'));
    return response({ total_count: 51, workflow_runs: page === 1 ? runs.slice(0, 50) : runs.slice(50) });
  });
  const matches = await api.findWorkflowRuns({ ...expected, notBefore: 0 });
  assert.equal(calls.length, 2);
  assert.equal(matches.length, 51);

  const changed = client(async (_url, options) => {
    const page = new URL(_url).searchParams.get('page');
    return response({ total_count: page === '1' ? 51 : 52, workflow_runs: page === '1' ? runs.slice(0, 50) : runs.slice(50) });
  });
  await assert.rejects(changed.findWorkflowRuns({ ...expected, notBefore: 0 }),
    (error) => error.code === 'workflow_run_list_changed');

  const malformed = client(async () => response({ total_count: 1, workflow_runs: [{ id: 812 }] }));
  await assert.rejects(malformed.findWorkflowRuns({ ...expected, notBefore: 0 }),
    (error) => error.code === 'workflow_run_list_invalid');
});

test('requires a bounded persistent-looking HTTPS API base and repository-bound token', () => {
  for (const input of [
    { baseUrl: 'http://git.cheaply.fr/api/v1' },
    { baseUrl: 'https://git.cheaply.fr/api/v1?redirect=1' },
    { baseUrl: 'https://user:pass@git.cheaply.fr/api/v1' },
    { baseUrl: 'https://git.cheaply.fr/api/v2' },
    { token: 'short' },
    { repository: { id: 0, owner: 'cheaply-fr', name: 'x' } },
  ]) {
    assert.throws(() => createCheaplyGitActionsClient({
      baseUrl, token, repository, fetchImpl: async () => response({}), ...input,
    }), TypeError);
  }
  assert.throws(() => createCheaplyGitActionsClient({
    baseUrl, token, repository, artifactDownloadOrigins: ['http://blob.test'], fetchImpl: async () => response({}),
  }), TypeError);
});

test('lists and downloads only an unexpired artifact of the exact successful workflow run', async () => {
  const calls = [];
  const archive = Buffer.from('zip-fixture-content');
  const api = createCheaplyGitActionsClient({
    baseUrl, token, repository, artifactDownloadOrigins: ['https://blob.test'],
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      calls.push({ url: parsed, options });
      if (parsed.origin === 'https://blob.test') {
        assert.equal(options.headers.authorization, undefined);
        return new Response(archive, { status: 200, headers: { 'content-length': String(archive.length) } });
      }
      if (parsed.pathname.endsWith('/actions/runs/812')) return response(runResponse({ status: 'success', conclusion: 'success' }));
      if (parsed.pathname.endsWith('/actions/runs/812/artifacts')) return response({ artifacts: [{
        id: 501, name: 'site-evidence', size_in_bytes: archive.length, expired: false,
        expires_at: '2030-01-01T00:00:00Z',
      }] });
      if (parsed.pathname.endsWith('/actions/artifacts/501/zip')) return new Response(null, {
        status: 302, headers: { location: 'https://blob.test/signed-download?key=short-lived' },
      });
      throw new Error('unexpected path');
    },
  });
  const downloaded = await api.downloadRunArtifact({ ...expected, artifactId: 501, artifactName: 'site-evidence' });
  assert.equal(downloaded.repositoryId, repository.id);
  assert.equal(downloaded.runId, expected.runId);
  assert.equal(downloaded.artifactDigest, `sha256:${createHash('sha256').update(archive).digest('hex')}`);
  assert.deepEqual(downloaded.archive, archive);
  assert.equal(calls.length, 4);
  assert.equal(calls[2].options.headers.authorization, `token ${token}`);
  assert.equal(calls[3].options.headers.authorization, undefined);
});

test('rejects artifact redirects outside the configured HTTPS origins', async () => {
  const api = createCheaplyGitActionsClient({
    baseUrl, token, repository,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/actions/runs/812')) return response(runResponse({ status: 'success', conclusion: 'success' }));
      if (path.endsWith('/actions/runs/812/artifacts')) return response({ artifacts: [{
        id: 501, name: 'site-evidence', size_in_bytes: 10, expired: false, expires_at: '2030-01-01T00:00:00Z',
      }] });
      return new Response(null, { status: 302, headers: { location: 'https://unapproved.example/steal' } });
    },
  });
  await assert.rejects(api.downloadRunArtifact({ ...expected, artifactId: 501, artifactName: 'site-evidence' }),
    (error) => error.code === 'artifact_download_origin_rejected');
});

test('refuses artifacts for unsuccessful workflow runs and oversized metadata', async () => {
  const failedRun = client(async () => response(runResponse({ status: 'failure', conclusion: 'failure' })));
  await assert.rejects(failedRun.readRunArtifacts(expected), (error) => error.code === 'artifact_run_not_successful');

  const oversized = client(async (url) => {
    if (new URL(url).pathname.endsWith('/actions/runs/812')) return response(runResponse({ status: 'success', conclusion: 'success' }));
    return response({ artifacts: [{
      id: 501, name: 'site-evidence', size_in_bytes: 512 * 1024 * 1024 + 1,
      expired: false, expires_at: '2030-01-01T00:00:00Z',
    }] });
  });
  await assert.rejects(oversized.readRunArtifacts(expected), (error) => error.code === 'artifact_metadata_invalid');
});

test('rejects absent, invalid JSON, and oversized API responses', async () => {
  const noBody = client(async () => new Response(null, { status: 200 }));
  await assert.rejects(noBody.dispatchWorkflow({
    repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha,
  }), (error) => error.code === 'gitea_api_empty_response');

  const invalid = client(async () => new Response('nope', { status: 200 }));
  await assert.rejects(invalid.dispatchWorkflow({
    repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha,
  }), (error) => error.code === 'gitea_api_invalid_json');

  const oversized = client(async () => new Response(' '.repeat(256 * 1024 + 1), { status: 200 }));
  await assert.rejects(oversized.dispatchWorkflow({
    repositoryId: 73, workflowId: 'ci.yml', ref: expected.ref, commitSha: sha,
  }), (error) => error.code === 'gitea_api_response_too_large');
});
