import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createPhotoProductionFlow } from './photo-production-flow.mjs';
import { assemblePhotoProductionObservation } from './photo-production-observation.mjs';

const start = Date.parse('2026-12-14T09:30:00Z');
const admin = { id: 8, name: 'ca-12345678-9abc-4def-8123-456789abcdef', repositoryAdmin: true };
const csrfToken = 'fixture-csrf-token-0123456789abcdef';
const githubToken = 'ghs_fixture1234567890123456789';
const githubRepository = 'cheaply-fr/pixelforge-photo-editor';
const githubApi = `https://api.github.com/repos/${githubRepository}/actions`;
const githubRunId = 301;
const githubSha = 'a'.repeat(40);
const pdfChannel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const pdfOrigin = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const photoOrigin = 'https://photoeditor-cheaply--r730-photo-rehearsal-rkkwki5x.web.app';
const liveOrigins = ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'];
const preview = { name: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/108',
  version: 'sites/photoeditor-cheaply/versions/1111111111111111', message: 'Previous preview release' };
const liveBaseline = { name: 'sites/photoeditor-cheaply/channels/live/releases/90',
  version: 'sites/photoeditor-cheaply/versions/2222222222222222', message: 'Previous live release' };
const published = { name: 'sites/photoeditor-cheaply/channels/live/releases/91',
  version: 'sites/photoeditor-cheaply/versions/3333333333333333' };
const source = { repositoryId: 3, runId: 31, artifactId: 23, commit: 'b'.repeat(40), version: '0.3.20',
  zipSha256: 'c'.repeat(64), inputsManifestSha256: 'd'.repeat(64) };
const photoApproval = { ...source, previewBaseline: preview, baselineCommit: 'e'.repeat(40), baselineVersion: '0.2.2063',
  liveRelease: liveBaseline.name, liveVersion: liveBaseline.version };
const sourceProof = { ...source, branch: 'main', workflowPath: '.gitea/workflows/ci.yml', attempt: 1,
  terminalSuccess: true, allRequiredJobsPassed: true, protectedHead: true, archiveSha256: source.zipSha256 };
const liveCommit = 'f'.repeat(40);
const liveVersion = '0.2.2064';
const pdfBaseline = { name: `${pdfChannel}/releases/201`, version: 'sites/cheaply-pdf-preview/versions/aaaaaaaaaaaaaaaa',
  message: `Cheaply PDF release ${'b'.repeat(32)}` };
const pdfStage = { name: `${pdfChannel}/releases/202`, version: 'sites/cheaply-pdf-preview/versions/cccccccccccccccc',
  message: `Cheaply PDF release ${'d'.repeat(32)}` };
const pdfRestored = { ...pdfBaseline, name: `${pdfChannel}/releases/203`, message: `Cheaply PDF rollback ${'e'.repeat(32)}` };
const pdfRestoreId = 'c0d91234-a789-48df-8a01-000000000001';
const baselineRun = 'cheaply-git:30:1';
const stageRun = 'cheaply-git:32:1';
const restoreRun = `rollback:${pdfRestoreId}`;
const confirmationScope = { projectNumber: '335982786296', channel: pdfChannel, origin: pdfOrigin };

async function writePdfReceipt(directory, name, runId, release, revision, archiveSha256) {
  const receiptDirectory = join(directory, name);
  await mkdir(receiptDirectory);
  await writeFile(join(receiptDirectory, 'receipt.json'), JSON.stringify({ scope: 'preview', projectNumber: '335982786296',
    channel: pdfChannel, origin: pdfOrigin, runId, release, revision, archiveSha256 }));
}

test('one approved hybrid request recovers from an uncertain dispatch after verified PDF rollback', runHybridFlow);
test('an exact failed-before-stage proof closes the old claim and isolates a newly approved rehearsal',
  t => runHybridFlow(t, true));

async function runHybridFlow(t, failedBeforeStage = false) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'photo-production-flow-'));
  const handoffRoot = join(directory, 'release-handoffs');
  const pdfReceipts = join(directory, 'pdf-receipts');
  const storeRoot = join(directory, 'stores');
  await Promise.all([mkdir(handoffRoot), mkdir(pdfReceipts), mkdir(storeRoot)]);
  await writePdfReceipt(pdfReceipts, 'cheaply-git-30-1', baselineRun, pdfBaseline, '1'.repeat(40), '2'.repeat(64));
  await writePdfReceipt(pdfReceipts, 'cheaply-git-32-1', stageRun, pdfStage, '3'.repeat(40), '4'.repeat(64));

  let time = start;
  let pdfHosting = pdfStage;
  let observedHosting = null;
  let githubRun = null;
  let githubJob = null;
  let postedInputs;
  let host;
  let server;
  let handler;
  let dispatches = 0;
  let hostingReadbacks = 0;
  let authorityVersion = 4;
  const pdfConfirmations = new Map([
    [baselineRun, { runId: baselineRun, confirmedAt: 1797240600, release: pdfBaseline, previous: null,
      revision: '1'.repeat(40), archiveSha256: '2'.repeat(64) }],
    [stageRun, { runId: stageRun, confirmedAt: 1797240600, release: pdfStage,
      previous: { name: pdfBaseline.name, version: pdfBaseline.version },
      revision: '3'.repeat(40), archiveSha256: '4'.repeat(64) }],
  ]);
  const restoreConfirmation = { runId: restoreRun, confirmedAt: 1797240600, release: pdfRestored,
    previous: { name: pdfStage.name, version: pdfStage.version }, revision: '1'.repeat(40), archiveSha256: '2'.repeat(64) };
  const now = () => time;
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    host?.close();
    assert.equal(dirname(await realpath(directory)), parent);
    assert.match(basename(directory), /^photo-production-flow-/);
    await rm(directory, { recursive: true, force: true });
  });

  async function restart() {
    host?.close();
    host = undefined;
    host = await createPhotoProductionFlow({
      publisher: 'github-hybrid', databasePath: join(directory, 'review.sqlite'), lockDirectory: directory, now,
      async readObservation(input) {
        assert.deepEqual(input, { repositoryId: 3, targetId: 'photo-preview', publisher: 'github-hybrid', pdfRollback: {
          stageRelease: pdfStage.name, restoredRelease: pdfRestored.name, baselineVersion: pdfBaseline.version,
          restoredVersion: pdfBaseline.version,
        } });
        return assemblePhotoProductionObservation({ publisher: input.publisher, pdfRollback: input.pdfRollback,
          approval: photoApproval, sourceProof, now, observedAt: time, publisherIdle: true,
          hosting: { preview, live: liveBaseline, previewExpiresAt: '2026-12-20T00:00:00Z' },
          verifiedPreview: { preview, commit: photoApproval.baselineCommit, version: photoApproval.baselineVersion,
            origin: photoOrigin },
          verifiedLive: { live: liveBaseline, commit: liveCommit, version: liveVersion, origins: liveOrigins },
          authority: { configured: true, fresh: true, active: 'github', phase: null, pending: null,
            githubHostingGrant: true, hostHostingGrant: false, liveRevision: liveCommit, liveRelease: liveBaseline.name,
            intentVersion: authorityVersion, observedAt: new Date(time).toISOString() },
          iam: { project: 'photoeditor-cheaply', permission: 'firebasehosting.sites.update',
            githubHostingUpdateGranted: true, cheaplyGitHostingUpdateGranted: false, exclusiveGithubPublisherGrant: true },
        });
      },
      async verifyOperator({ approvedBy }) {
        assert.deepEqual(approvedBy, { id: admin.id, name: admin.name });
        return admin;
      },
      github: {
        handoffRoot, pdfReceipts, readToken: () => githubToken,
        ...(failedBeforeStage ? { recovery: { storeRoot, workflowCommit: githubSha },
          async verifyRecordedPromotion() { throw new Error('No recorded release'); } } : {}),
        async readPdfHosting(scope) {
          assert.deepEqual(scope, confirmationScope);
          return pdfHosting;
        },
        async readPdfConfirmation({ runId, ...scope }) {
          assert.deepEqual(scope, confirmationScope);
          return pdfConfirmations.get(runId) ?? null;
        },
        async fetchImpl(url, options) {
          assert.equal(options.headers.Authorization, `Bearer ${githubToken}`);
          const endpoint = new URL(url);
          assert.equal(endpoint.origin, 'https://api.github.com');
          if (options.method === 'POST') {
            assert.equal(url, `${githubApi}/workflows/ci-cd.yml/dispatches`);
            const body = JSON.parse(options.body);
            assert.equal(body.ref, 'main');
            postedInputs = body.inputs;
            dispatches++;
            // Simulate GitHub accepting the first request before its response is lost.
            throw new Error('simulated lost GitHub dispatch response');
          }
          assert.equal(options.method, 'GET');
          if (endpoint.origin + endpoint.pathname === `${githubApi}/workflows/ci-cd.yml/runs`) {
            assert.equal(endpoint.searchParams.get('branch'), 'main');
            assert.equal(endpoint.searchParams.get('event'), 'workflow_dispatch');
            return Response.json({ total_count: githubRun ? 1 : 0, workflow_runs: githubRun ? [githubRun] : [] });
          }
          assert.equal(url, `${githubApi}/runs/${githubRunId}/attempts/1/jobs?per_page=100`);
          return Response.json({ total_count: githubJob ? 1 : 0, jobs: githubJob ? [githubJob] : [] });
        },
        async readPublishedHosting(scope) {
          hostingReadbacks++;
          assert.deepEqual(scope, { reviewId: postedInputs.photo_hybrid_request, repositoryId: 3, project: 'photoeditor-cheaply',
            commit: source.commit, version: source.version, githubRunId });
          return observedHosting;
        },
      },
    });
    handler = host.production.createRequestHandler({
      readSession: incoming => incoming.headers.cookie === 'session=admin' ? { csrfToken } : null,
      resolveActor({ repositoryId }) { assert.equal(repositoryId, 3); return admin; },
    });
  }

  await restart();
  assert.equal(host.refreshBrowserObservation, undefined);
  const state = () => host.production.readState({ targetId: 'photo-preview', actor: admin });
  server = createServer(async (incoming, response) => {
    if (!await handler(incoming, response)) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function post(action, value) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release-control/api/production/${action}`, {
      method: 'POST', headers: { Origin: 'https://git.cheaply.fr', 'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json', Cookie: 'session=admin', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(value),
    });
    return { status: response.status, payload: await response.json() };
  }

  const candidate = { targetId: 'photo-preview', runId: source.runId, artifactId: source.artifactId, sha256: source.zipSha256 };
  assert.equal(host.commands.readState, host.production.readState);
  await assert.rejects(() => host.commands.review({ body: { ...candidate, evidence: sourceProof }, actor: admin }),
    { code: 'invalid-request' });
  await assert.rejects(() => host.commands.review({ body: candidate, actor: { ...admin, repositoryAdmin: false } }),
    { code: 'admin-required' });
  await assert.rejects(() => host.commands.review({ body: candidate, actor: admin }), { code: 'evidence-unavailable' });
  assert.equal((await state()).reviewCandidate, null);
  assert.equal((await post('review', candidate)).status, 503);
  await writePdfReceipt(pdfReceipts, `rollback-${pdfRestoreId}`, restoreRun, pdfRestored,
    '1'.repeat(40), '2'.repeat(64));
  assert.equal((await post('review', candidate)).status, 503);
  assert.equal(await host.tick(), null);
  assert.equal(dispatches, 0);
  assert.deepEqual(await readdir(handoffRoot), []);

  pdfHosting = pdfRestored;
  assert.equal((await post('review', candidate)).status, 503);
  pdfConfirmations.set(restoreRun, restoreConfirmation);
  assert.equal((await state()).reviewCandidate?.commit, source.commit);
  const review = await post('review', candidate);
  assert.equal(review.status, 200);
  assert.equal(review.payload.commit, source.commit);
  const reviewId = review.payload.id;
  const approval = { targetId: 'photo-preview', reviewId, digest: review.payload.digest };
  assert.equal((await post('approvals', approval)).status, 200);
  assert.equal((await state()).executionCandidate?.reviewId, reviewId);
  assert.equal(await host.tick(), null);
  assert.equal(dispatches, 0);

  const queued = { status: 202, payload: { reviewId, status: 'queued' } };
  const enqueue = () => host.commands.enqueue({ body: approval, actor: admin });
  assert.deepEqual(await enqueue(), { ...queued.payload, created: true });
  assert.deepEqual(await post('executions', approval), queued);
  assert.deepEqual(await enqueue(), { ...queued.payload, created: false });
  assert.equal((await state()).latestExecution.status, 'queued');
  assert.equal(dispatches, 0);
  pdfConfirmations.delete(restoreRun);
  await assert.rejects(() => host.tick(), /Current Photo production evidence could not be verified/);
  assert.equal(dispatches, 0);
  assert.deepEqual(await readdir(handoffRoot), []);
  pdfConfirmations.set(restoreRun, restoreConfirmation);
  const uncertain = { reviewId, status: 'uncertain' };
  assert.deepEqual(await host.tick(), uncertain);
  assert.deepEqual((await state()).latestExecution, uncertain);
  const bytes = await readFile(join(handoffRoot, `${reviewId}.json`));
  assert.deepEqual(postedInputs, { photo_hybrid_request: reviewId,
    photo_hybrid_sha256: createHash('sha256').update(bytes).digest('hex') });
  const handoff = JSON.parse(bytes);
  assert.equal(handoff.authorization.commit, source.commit);
  assert.equal(handoff.pdfRollback.restoredRelease, pdfRestored.name);
  assert.equal(dispatches, 1);

  // Reopen the real approval store and return through the existing flow.
  // Neither duplicate enqueue nor missing GitHub evidence can replay the POST.
  await restart();
  time += 60_000;
  assert.deepEqual(await enqueue(), { ...queued.payload, created: false });
  assert.deepEqual(await post('executions', approval), queued);
  assert.deepEqual(await host.tick(), uncertain);
  assert.equal(hostingReadbacks, 0);
  githubRun = { id: githubRunId, display_title: `PixelForge hybrid ${reviewId}`, path: '.github/workflows/ci-cd.yml',
    event: 'workflow_dispatch', head_branch: 'main', head_sha: githubSha, run_attempt: 1, status: 'completed',
    conclusion: 'success', created_at: new Date(start).toISOString().replace('.000Z', 'Z'),
    repository: { full_name: githubRepository }, head_repository: { full_name: githubRepository },
    html_url: `https://github.com/${githubRepository}/actions/runs/${githubRunId}` };
  githubJob = { id: 601, name: 'Publish Photo from Cheaply Git', status: 'completed', conclusion: 'success',
    run_id: githubRunId, head_sha: githubSha, labels: ['self-hosted', 'Windows', 'photo-github-publish'] };
  if (failedBeforeStage) {
    githubRun.conclusion = 'failure';
    githubJob.conclusion = 'failure';
    githubJob.steps = ['Validate hybrid dispatch inputs', 'Checkout protected GitHub revision',
      'Verify the approved Cheaply Git handoff', 'Authenticate to Google Cloud', 'Complete the approved Photo release']
      .map((name, index) => ({ name, number: index + 1, status: 'completed',
        conclusion: index === 4 ? 'failure' : 'success', started_at: githubRun.created_at }));
    const stage = join(storeRoot, handoff.stageRequestId);
    await mkdir(stage);
    const claimFile = stage + '.hybrid-claim.json';
    const claim = { reviewId, handoffSha256: postedInputs.photo_hybrid_sha256, githubRunId,
      githubRunAttempt: 1, githubCommit: githubSha };
    await writeFile(claimFile, JSON.stringify({ ...claim, githubRunId: 302 }));
    assert.deepEqual(await host.tick(), uncertain);
    await writeFile(claimFile, JSON.stringify(claim));
    const marker = join(stage, 'stage-intent.json');
    await writeFile(marker, '{}');
    assert.deepEqual(await host.tick(), uncertain);
    await rm(marker);
    authorityVersion++;
    assert.deepEqual(await host.tick(), uncertain);
    authorityVersion--;
    const closed = { reviewId, status: 'closed-before-publish', reason: 'github-failed-before-stage', githubRunId };
    assert.deepEqual(await host.tick(), closed);
    assert.deepEqual((await state()).latestExecution, closed);
    assert.equal(await host.tick(), null);
    assert.equal(dispatches, 1);
    const next = await post('review', candidate);
    assert.equal(next.status, 200);
    const second = { targetId: 'photo-preview', reviewId: next.payload.id, digest: next.payload.digest };
    assert.notEqual(second.reviewId, reviewId);
    assert.equal((await post('approvals', second)).status, 200);
    assert.equal((await post('executions', second)).status, 202);
    await host.tick();
    const nextHandoff = JSON.parse(await readFile(join(handoffRoot, second.reviewId + '.json')));
    assert.notEqual(nextHandoff.stageRequestId, handoff.stageRequestId);
    assert.notEqual(nextHandoff.rollbackRequestId, handoff.rollbackRequestId);
    assert.equal(dispatches, 2);
    return;
  }
  assert.deepEqual(await host.tick(), uncertain);
  assert.equal(hostingReadbacks, 1);
  observedHosting = { commit: source.commit, version: source.version, origins: liveOrigins, live: published };
  const verified = { reviewId, status: 'verified', commit: source.commit, version: source.version, live: published };
  assert.deepEqual(await host.tick(), verified);
  assert.deepEqual((await state()).latestExecution, verified);
  assert.equal(await host.tick(), null);
  assert.equal(dispatches, 1);
}

const candidateInput = { targetId: 'photo-preview', runId: source.runId, artifactId: source.artifactId, sha256: source.zipSha256 };

function nativeSnapshot(observedAt) {
  const stageRequestId = `photo-${'4'.repeat(64)}`;
  const staged = { name: preview.name.replace(/108$/, '109'), version: published.version,
    message: `Cheaply Photo release ${'7'.repeat(32)}` };
  const restored = { ...preview, name: preview.name.replace(/108$/, '110'), message: `Cheaply Photo rollback ${'8'.repeat(32)}` };
  return {
    observedAt, publisherIdle: true,
    approval: structuredClone(photoApproval),
    source: { ...source, protectedHead: true, attempt: 1, allRequiredJobsPassed: true },
    rehearsal: { ...source, stageRequestId, rollbackRequestId: `photo-${'5'.repeat(64)}`, rollbackOf: stageRequestId,
      staged, restored, currentPreview: restored, verified: true },
    live: { originsVerified: true, receipt: liveBaseline, commit: liveCommit, version: liveVersion },
    authority: { fresh: true, active: 'cheaply-git', phase: null, pending: null, hostHostingGrant: true,
      githubHostingGrant: false, exclusiveIam: true, liveRevision: liveCommit, liveRelease: liveBaseline.name, intentVersion: 4 },
  };
}

async function backgroundFlow(t) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'photo-background-flow-'));
  let time = start;
  let readCount = 0;
  let publishCount = 0;
  let observed = () => nativeSnapshot(time);
  const host = await createPhotoProductionFlow({ backgroundObservation: true,
    databasePath: join(directory, 'reviews.sqlite'), lockDirectory: directory, now: () => time,
    readObservation() { readCount++; return observed(); },
    verifyOperator: () => admin,
    native: {
      applyPromotion() { publishCount++; },
      verifyPromotion: () => ({ commit: source.commit, version: source.version, origins: liveOrigins, live: published }),
    },
  });
  t.after(async () => {
    host.close();
    assert.equal(dirname(await realpath(directory)), parent);
    assert.match(basename(directory), /^photo-background-flow-/);
    await rm(directory, { recursive: true, force: true });
  });
  return { host, readState: () => host.production.readState({ targetId: 'photo-preview', actor: admin }),
    advance(ms) { time += ms; }, reads: () => readCount, publishes: () => publishCount,
    setObservation(reader) { observed = reader; }, restoreObservation() { observed = () => nativeSnapshot(time); } };
}

test('browser operations use a completed observation for less than 55 seconds from its source timestamp', async t => {
  const flow = await backgroundFlow(t);
  const { host } = flow;
  const pending = Promise.withResolvers();
  flow.setObservation(() => pending.promise);
  const refresh = host.refreshBrowserObservation();
  assert.equal(host.refreshBrowserObservation(), refresh);
  assert.equal((await flow.readState()).reviewCandidate, null);
  await assert.rejects(() => host.commands.review({ body: candidateInput, actor: admin }), { code: 'evidence-unavailable' });
  assert.equal(flow.reads(), 1);

  const snapshot = nativeSnapshot(start);
  flow.advance(54_999);
  pending.resolve(snapshot);
  assert.equal(await refresh, true);
  snapshot.source.commit = '0'.repeat(40);
  assert.equal((await flow.readState()).reviewCandidate?.commit, source.commit);
  const review = await host.commands.review({ body: candidateInput, actor: admin });
  assert.equal(review.commit, source.commit);

  flow.advance(1);
  assert.equal((await flow.readState()).reviewCandidate, null);
  const approval = { targetId: 'photo-preview', reviewId: review.id, digest: review.digest };
  await assert.rejects(() => host.commands.approve({ body: approval, actor: admin }), { code: 'evidence-unavailable' });
  assert.equal(flow.reads(), 1);
});

test('browser operations expire when a verified dependency expires earlier than the cache', async t => {
  const flow = await backgroundFlow(t);
  flow.setObservation(() => ({ ...nativeSnapshot(start), validUntil: start + 500 }));
  assert.equal(await flow.host.refreshBrowserObservation(), true);
  flow.advance(499);
  assert.equal((await flow.readState()).reviewCandidate?.commit, source.commit);
  flow.advance(1);
  assert.equal((await flow.readState()).reviewCandidate, null);
  assert.equal(flow.reads(), 1);
});

test('failed refresh clears the browser cache and an executor failure cannot fall back to a cached observation', async t => {
  const flow = await backgroundFlow(t);
  const { host } = flow;
  assert.equal(await host.refreshBrowserObservation(), true);
  flow.setObservation(() => { throw new Error('test provider unavailable'); });
  assert.equal(await host.refreshBrowserObservation(), false);
  assert.equal((await flow.readState()).reviewCandidate, null);
  assert.equal(flow.reads(), 2);

  flow.restoreObservation();
  assert.equal(await host.refreshBrowserObservation(), true);
  const review = await host.commands.review({ body: candidateInput, actor: admin });
  const body = { targetId: 'photo-preview', reviewId: review.id, digest: review.digest };
  const approval = { body, actor: admin };
  assert.equal((await host.commands.approve(approval)).status, 'approved');
  assert.deepEqual(await host.commands.enqueue(approval), { reviewId: review.id, status: 'queued', created: true });
  assert.deepEqual(await host.commands.enqueue(approval), { reviewId: review.id, status: 'queued', created: false });
  assert.equal(flow.reads(), 3);

  flow.setObservation(() => undefined);
  await assert.rejects(() => host.tick(), /Current Photo production evidence could not be verified/);
  assert.equal(flow.reads(), 4);
  assert.equal(flow.publishes(), 0);
  assert.equal((await flow.readState()).latestExecution.status, 'queued');

  flow.advance(1);
  flow.restoreObservation();
  assert.equal((await host.tick()).status, 'verified');
  assert.equal(flow.reads(), 5);
  assert.equal(flow.publishes(), 1);
});
