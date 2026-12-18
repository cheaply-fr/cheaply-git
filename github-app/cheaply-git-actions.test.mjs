import test from 'node:test';
import assert from 'node:assert/strict';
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
