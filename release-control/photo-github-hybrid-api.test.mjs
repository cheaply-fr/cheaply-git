import assert from 'node:assert/strict';
import test from 'node:test';
import { createPhotoGithubHybridApi } from './photo-github-hybrid-api.mjs';

const repository = 'cheaply-fr/pixelforge-photo-editor';
const workflow = `https://api.github.com/repos/${repository}/actions/workflows/ci-cd.yml`;
const runs = `https://api.github.com/repos/${repository}/actions/runs`;
const token = 'ghs_fixture1234567890123456789';
const reviewId = 'c0d91234-a789-48df-8a01-000000000001';
const sha256 = 'f'.repeat(64);
const id = 301;
const created = '2026-12-14T09:30:00Z';
const html_url = `https://github.com/${repository}/actions/runs/${id}`;
const display_title = `PixelForge hybrid ${reviewId}`;
const head_sha = '8'.repeat(40);
const attemptJobs = `${runs}/${id}/attempts/1/jobs?per_page=100`;
const now = () => Date.parse('2026-12-14T11:00:00Z');
const request = { workflow: 'ci-cd.yml', ref: 'main',
  inputs: { photo_hybrid_request: reviewId, photo_hybrid_sha256: sha256 } };
const conditions = { reviewId, notBefore: Date.parse('2026-12-14T09:00:00Z'), notAfter: Date.parse('2026-12-14T10:00:00Z') };

function exactRun(overrides) {
  return { id, display_title, path: '.github/workflows/ci-cd.yml@main', event: 'workflow_dispatch',
    head_branch: 'main', head_sha, run_attempt: 1, status: 'completed', conclusion: 'success',
    created_at: created, html_url, repository: { full_name: repository }, head_repository: { full_name: repository },
    triggering_actor: { login: token }, ...overrides };
}

function exactJob(overrides) {
  return { id: 501, run_id: id, head_sha, name: 'Publish Photo from Cheaply Git', status: 'completed',
    conclusion: 'success', labels: ['self-hosted', 'Windows', 'photo-github-publish'], ...overrides };
}

function publishSteps(conclusion = 'success') {
  return ['Validate hybrid dispatch inputs', 'Checkout protected GitHub revision', 'Verify the approved Cheaply Git handoff',
    'Authenticate to Google Cloud', 'Complete the approved Photo release'].map((name, index) => ({
    name, number: index + 2, status: 'completed', conclusion: index === 4 ? conclusion : 'success',
    started_at: `2026-12-14T01:30:0${index}.000-08:00`,
  }));
}

function listRuns(...workflow_runs) {
  return Response.json({ total_count: workflow_runs.length, workflow_runs });
}

function listJobs(...jobs) {
  return Response.json({ total_count: jobs.length, jobs });
}

function fixture(...responses) {
  const calls = [];
  let tokenReads = 0;
  const api = createPhotoGithubHybridApi({ now, readToken: () => { tokenReads++; return token; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (!responses.length) throw new Error('Unplanned GitHub request');
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  });
  return { api, calls, get tokenReads() { return tokenReads; } };
}

test('dispatch sends exactly one pinned request with the approved review and digest', async () => {
  const { api, calls } = fixture(Response.json({ workflow_run_id: id, run_url: `${runs}/${id}`, html_url }));
  assert.deepEqual(await api.dispatchWorkflow(request), { id, html_url });
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, `${workflow}/dispatches`);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(options.body), { ref: 'main', inputs: request.inputs, return_run_details: true });
  assert.ok(!JSON.stringify(options.body).includes(token));
});

test('accepts dispatch with no response body and refuses unexpected receipt links', async () => {
  const empty = fixture(new Response(null, { status: 204 }));
  assert.equal(await empty.api.dispatchWorkflow(request), null);
  assert.equal(empty.calls.length, 1);
  const suspect = fixture(Response.json({ workflow_run_id: id, run_url: `${runs}/${id}`, html_url: 'https://other.invalid' }));
  await assert.rejects(() => suspect.api.dispatchWorkflow(request), /GitHub release connection is unavailable/);
  assert.equal(suspect.calls.length, 1);
});

test('rejects alternate refs, workflows, input types, and lookup windows before reading credentials', async () => {
  const transport = fixture();
  for (const invalid of [
    { ...request, ref: 'refs/heads/main' }, { ...request, workflow: 'deploy.yml' },
    { ...request, inputs: { ...request.inputs, extra: true } },
    { ...request, inputs: { ...request.inputs, photo_hybrid_request: 'unsafe' } },
    { ...request, inputs: { ...request.inputs, photo_hybrid_sha256: sha256.toUpperCase() } },
  ]) await assert.rejects(() => transport.api.dispatchWorkflow(invalid), TypeError);
  await assert.rejects(() => transport.api.readGithubRun({ reviewId: '../other' }), TypeError);
  await assert.rejects(() => transport.api.readGithubRun({ reviewId, notBefore: now(), notAfter: 1 }), TypeError);
  assert.equal(transport.tokenReads, 0);
  assert.deepEqual(transport.calls, []);
});

test('reconciles an exact first successful publish job in the handoff window after expiration', async () => {
  const { api, calls } = fixture(listRuns(exactRun({ display_title: 'CI' }), exactRun()),
    listJobs(exactJob(), { id: 502, name: 'Legacy validation', status: 'completed', conclusion: 'skipped' }));
  assert.deepEqual(await api.readGithubRun(conditions), { id, path: '.github/workflows/ci-cd.yml',
    event: 'workflow_dispatch', head_branch: 'main', head_sha, run_attempt: 1, status: 'completed', conclusion: 'success',
    display_title, html_url, created_at: created });
  assert.equal(calls.length, 2);
  const search = new URL(calls[0].url);
  assert.equal(search.origin + search.pathname, `${workflow}/runs`);
  assert.deepEqual(Object.fromEntries(search.searchParams), { branch: 'main', event: 'workflow_dispatch',
    created: '2026-12-14T09:00:00Z..2026-12-14T10:00:00Z', per_page: '100' });
  assert.equal(calls[1].url, attemptJobs);
  assert.ok(calls.every(({ options }) => options.method === 'GET' && options.redirect === 'error'));
});

test('exposes an interrupted first attempt only when its isolated job reached the publisher', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const run = exactRun({ conclusion });
    const job = exactJob({ conclusion, steps: publishSteps(conclusion) });
    const { api, calls } = fixture(listRuns(run), listJobs(job));
    const result = await api.readGithubRun({ ...conditions, allowInterrupted: true });
    assert.equal(result.conclusion, conclusion);
    assert.equal(result.publisherReached, true);
    assert.equal(result.head_sha, head_sha);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ options }) => options.method === 'GET'));
  }
  const { api } = fixture(listRuns(exactRun({ conclusion: 'failure' })), listJobs(exactJob({ steps: publishSteps() })));
  assert.equal((await api.readGithubRun({ ...conditions, allowInterrupted: true })).publisherReached, true);
});

test('refuses interrupted releases without the exact proof that promotion started', async () => {
  const steps = publishSteps('failure');
  for (const job of [
    exactJob({ conclusion: 'cancelled' }),
    exactJob({ conclusion: 'failure', steps: steps.slice(0, -1) }),
    exactJob({ conclusion: 'failure', steps: [...steps, steps.at(-1)] }),
    exactJob({ conclusion: 'failure', steps: steps.map((step, index) => index === 1 ? { ...step, conclusion: 'skipped' } : step) }),
    exactJob({ conclusion: 'failure', steps: steps.map((step, index) => index === 2 ? { ...step, number: 12 } : step) }),
    exactJob({ conclusion: 'failure', steps: steps.map((step, index) => index === 4 ? { ...step, started_at: null } : step) }),
    exactJob({ conclusion: 'skipped', steps }),
    exactJob({ conclusion: 'failure', head_sha: '7'.repeat(40), steps }),
  ]) {
    const { api, calls } = fixture(listRuns(exactRun({ conclusion: 'failure' })), listJobs(job));
    assert.equal(await api.readGithubRun({ ...conditions, allowInterrupted: true }), null);
    assert.equal(calls.length, 2);
  }
  const cancelledBeforeRun = fixture(listRuns(exactRun({ conclusion: 'cancelled', run_attempt: 2 })));
  assert.equal(await cancelledBeforeRun.api.readGithubRun({ ...conditions, allowInterrupted: true }), null);
  assert.equal(cancelledBeforeRun.calls.length, 1);
});

test('ignores duplicate, expired, failed, untrusted, and rerun workflow records', async () => {
  const responseCases = [
    listRuns(exactRun(), exactRun({ id: 302 })), listRuns(exactRun({ run_attempt: 2 })),
    listRuns(exactRun({ status: 'in_progress' })), listRuns(exactRun({ conclusion: 'failure' })),
    listRuns(exactRun({ head_branch: 'other' })), listRuns(exactRun({ event: 'push' })),
    listRuns(exactRun({ path: '.github/workflows/ci-cd.yml@other' })), listRuns(exactRun({ repository: {} })),
    listRuns(exactRun({ head_repository: { full_name: 'other/pixelforge-photo-editor' } })),
    listRuns(exactRun({ head_sha: null })), listRuns(exactRun({ head_sha: `${head_sha}\n` })),
    listRuns(exactRun({ created_at: '2026-12-14T08:59:59Z' })),
    listRuns(exactRun({ created_at: '2026-12-14T10:00:00Z' })),
  ];
  for (const response of responseCases) {
    const { api, calls } = fixture(response);
    assert.equal(await api.readGithubRun(conditions), null);
    assert.equal(calls.length, 1);
  }
});

test('requires a single actual publish job and rejects skipped or mismatched releases', async () => {
  for (const jobs of [
    [], [exactJob({ conclusion: 'skipped' })], [exactJob({ labels: ['ubuntu-24.04'] })],
    [exactJob(), exactJob({ id: 502 })], [exactJob({ run_id: id + 1 })], [exactJob({ head_sha: sha256 })],
    [exactJob(), { id: 502, name: 'Legacy GitHub validation', conclusion: 'success' }],
  ]) {
    const { api, calls } = fixture(listRuns(exactRun()), listJobs(...jobs));
    assert.equal(await api.readGithubRun(conditions), null);
    assert.equal(calls.length, 2);
  }
});

test('bounds provider evidence and sanitizes unexpected responses without retrying', async () => {
  const oversized = () => new Response(`{"text":"${'a'.repeat(1024 * 1024)}"}`, {
    headers: { 'Content-Type': 'application/json' },
  });
  for (const response of [
    Response.json({ total_count: 101, workflow_runs: [exactRun()] }), oversized(),
    Response.redirect('https://elsewhere.invalid/'), Response.json({ message: token }, { status: 401 }),
    new Error(`unexpected provider result ${token}`),
  ]) {
    const { api, calls } = fixture(response);
    await assert.rejects(() => api.readGithubRun(conditions), error => {
      assert.equal(error.message, 'The PixelForge GitHub release connection is unavailable');
      assert.ok(!String(error.stack).includes(token));
      return true;
    });
    assert.equal(calls.length, 1);
  }
});
