import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubCheckRunWriter, GitHubCheckRunError } from './check-runs.mjs';

const now = Date.parse('2026-12-18T12:00:00Z');
const installationId = 81;
const repositoryId = 17;
const owner = 'cheaply-fr';
const repository = 'pdfeditor-cheaply-fr';
const sha = 'a'.repeat(40);
const deliveryId = '4c4a4b95-52d3-4f4f-9f35-5ddffceca600';
const checkRunId = 901;
const tokenSecret = 'ghs_transient_scoped_token_value';
const baseUrl = 'https://api.github.test';

function apiResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function checkRun(changes = {}) {
  return {
    id: checkRunId,
    name: 'Cheaply Git CI',
    head_sha: sha,
    external_id: deliveryId,
    status: 'in_progress',
    conclusion: null,
    app: { id: 7654 },
    ...changes,
  };
}

function createWriter(fetchImpl, { tokenOverrides, checkName = 'Cheaply Git CI' } = {}) {
  const mints = [];
  const writer = createGitHubCheckRunWriter({
    appId: 7654,
    fetchImpl,
    apiBase: baseUrl,
    checkName,
    now: () => now,
    mintInstallationToken: async (id, scope) => {
      mints.push({ id, scope });
      return {
        token: tokenSecret,
        repositorySelection: 'selected',
        repositoryIds: [repositoryId],
        permissions: { checks: 'write', metadata: 'read' },
        expiresAt: now + 60 * 60_000,
        ...tokenOverrides,
      };
    },
  });
  return { writer, mints };
}

function identity(extra = {}) {
  return { installationId, repositoryId, owner, repository, sha, deliveryId, ...extra };
}

test('creates an in-progress Check Run for one selected private repo and an exact SHA', async () => {
  const requests = [];
  const { writer, mints } = createWriter(async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (new URL(url).pathname.includes('/commits/')) return apiResponse({ total_count: 0, check_runs: [] });
    return apiResponse(checkRun());
  });
  const result = await writer.start(identity());
  assert.deepEqual(result, { checkRunId, repositoryId, installationId, sha, deliveryId, checkName: 'Cheaply Git CI' });
  assert.deepEqual(mints, [{
    id: installationId,
    scope: { repositoryIds: [repositoryId], permissions: { checks: 'write', metadata: 'read' } },
  }]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.pathname, `/repos/${owner}/${repository}/commits/${sha}/check-runs`);
  assert.equal(requests[0].url.searchParams.get('check_name'), 'Cheaply Git CI');
  assert.equal(requests[0].url.searchParams.get('app_id'), '7654');
  assert.equal(requests[0].options.method, 'GET');
  assert.equal(requests[1].url.pathname, `/repos/${owner}/${repository}/check-runs`);
  assert.equal(requests[1].options.method, 'POST');
  assert.equal(requests[1].options.headers.authorization, `Bearer ${tokenSecret}`);
  const body = JSON.parse(requests[1].options.body);
  assert.deepEqual(body, {
    name: 'Cheaply Git CI', head_sha: sha, status: 'in_progress',
    started_at: new Date(now).toISOString(), external_id: deliveryId,
  });
  assert.equal(JSON.stringify(result).includes(tokenSecret), false);
});

test('reuses the one exact in-progress Check Run after a response-loss retry', async () => {
  let posts = 0;
  const { writer } = createWriter(async (url, options) => {
    if (new URL(url).pathname.includes('/commits/')) return apiResponse({ total_count: 1, check_runs: [checkRun()] });
    posts += 1;
    return apiResponse(checkRun());
  });
  const result = await writer.start(identity());
  assert.equal(result.checkRunId, checkRunId);
  assert.equal(posts, 0);
});

test('refuses ambiguous or terminal matching checks rather than creating another', async () => {
  for (const list of [
    { total_count: 2, check_runs: [checkRun(), checkRun({ id: 902 })] },
    { total_count: 1, check_runs: [checkRun({ status: 'completed', conclusion: 'failure' })] },
    { total_count: 101, check_runs: [] },
  ]) {
    let posts = 0;
    const { writer } = createWriter(async (url, options) => {
      if (new URL(url).pathname.includes('/commits/')) return apiResponse(list);
      posts += 1;
      return apiResponse(checkRun());
    });
    await assert.rejects(writer.start(identity()), GitHubCheckRunError);
    assert.equal(posts, 0);
  }
});

test('rejects broad, public, expired or over-permissioned check tokens before API writes', async () => {
  const badTokens = [
    { repositoryIds: [repositoryId, 18] },
    { repositorySelection: 'all' },
    { permissions: { checks: 'write', metadata: 'read', contents: 'read' } },
    { permissions: { checks: 'read', metadata: 'read' } },
    { expiresAt: now + 20_000 },
    { expiresAt: now + 2 * 60 * 60_000 },
  ];
  for (const tokenOverrides of badTokens) {
    let apiCalls = 0;
    const { writer } = createWriter(async () => { apiCalls += 1; return apiResponse(checkRun()); }, { tokenOverrides });
    await assert.rejects(writer.start(identity()), (error) =>
      error instanceof GitHubCheckRunError && error.code === 'check_token_scope_invalid');
    assert.equal(apiCalls, 0);
  }
});

test('completes only the persisted check bound to same repo, SHA, app and delivery', async () => {
  const requests = [];
  const { writer } = createWriter(async (url, options) => {
    requests.push({ url: new URL(url), options });
    if (options.method === 'GET') return apiResponse(checkRun());
    return apiResponse(checkRun({ status: 'completed', conclusion: 'success' }));
  });
  const result = await writer.complete(identity({ checkRunId, conclusion: 'success', summary: 'Cheaply Git run 42 passed.' }));
  assert.deepEqual(result, { checkRunId, repositoryId, installationId, sha, deliveryId, status: 'completed', conclusion: 'success' });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.method, 'GET');
  assert.equal(requests[1].options.method, 'PATCH');
  assert.equal(requests[0].url.pathname, `/repos/${owner}/${repository}/check-runs/${checkRunId}`);
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    status: 'completed', conclusion: 'success', completed_at: new Date(now).toISOString(),
    output: { title: 'Cheaply Git CI', summary: 'Cheaply Git run 42 passed.' },
  });
  assert.equal(JSON.stringify(result).includes(tokenSecret), false);
});

test('reconciles an exact completed Check Run after a response-loss retry without PATCH', async () => {
  let patches = 0;
  const { writer } = createWriter(async (_url, options) => {
    if (options.method === 'PATCH') patches += 1;
    return apiResponse(checkRun({
      status: 'completed', conclusion: 'success',
      output: { title: 'Cheaply Git CI', summary: 'Artifact sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa verified.' },
    }));
  });
  const summary = 'Artifact sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa verified.';
  const result = await writer.complete({
    ...identity(), checkRunId, conclusion: 'success', summary,
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.conclusion, 'success');
  assert.equal(patches, 0);
});

test('does not overwrite a completed Check Run with a different result', async () => {
  let patches = 0;
  const { writer } = createWriter(async (_url, options) => {
    if (options.method === 'PATCH') patches += 1;
    return apiResponse(checkRun({ status: 'completed', conclusion: 'failure', output: { title: 'Cheaply Git CI', summary: 'different' } }));
  });
  await assert.rejects(writer.complete({
    ...identity(), checkRunId, conclusion: 'success', summary: 'verified',
  }), (error) => error instanceof GitHubCheckRunError && error.code === 'check_completed_with_different_result');
  assert.equal(patches, 0);
});

test('refuses mismatched check binding without issuing PATCH', async () => {
  for (const changed of [
    { head_sha: 'b'.repeat(40) },
    { external_id: 'other-delivery-00000000' },
    { name: 'Other check' },
    { app: { id: 999 } },
    { status: 'completed', conclusion: 'success' },
  ]) {
    let patches = 0;
    const { writer } = createWriter(async (_url, options) => {
      if (options.method === 'PATCH') patches += 1;
      return apiResponse(checkRun(changed));
    });
    await assert.rejects(writer.complete(identity({ checkRunId, conclusion: 'success', summary: 'ok' })), (error) =>
      error instanceof GitHubCheckRunError && ['check_run_binding_mismatch', 'check_completed_with_different_result'].includes(error.code));
    assert.equal(patches, 0);
  }
});

test('rejects invalid conclusions, oversized output and redirects without exposing token', async () => {
  const { writer } = createWriter(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } }));
  for (const completion of [
    { conclusion: 'queued', summary: 'ok' },
    { conclusion: 'success', summary: 'x'.repeat(20_001) },
  ]) {
    await assert.rejects(writer.complete(identity({ checkRunId, ...completion })), (error) => error.code === 'check_completion_invalid');
  }
  await assert.rejects(writer.start(identity()), (error) => {
    assert.equal(error.code, 'check_api_redirect_rejected');
    assert.equal(error.message.includes(tokenSecret), false);
    return true;
  });
  assert.throws(() => createGitHubCheckRunWriter({
    appId: 7654,
    mintInstallationToken: async () => ({}),
    apiBase: 'http://api.github.test',
  }), TypeError);
});
