import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createPhotoGithubHybridPublisher } from './photo-github-hybrid.mjs';

const reviewId = '45d43ad6-1107-49ca-9226-89da97b2da35';
const request = {
  reviewId,
  stageRequestId: `photo-${'a'.repeat(64)}`,
  rollbackRequestId: `photo-${'b'.repeat(64)}`,
  authorization: {
    repositoryId: 3, runId: 31, artifactId: 23, commit: 'c'.repeat(40), version: '0.3.20',
    zipSha256: 'd'.repeat(64), inputsManifestSha256: 'e'.repeat(64),
    preview: {
      name: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/1796952165212000',
      version: 'sites/photoeditor-cheaply/versions/aaaaaaaaaaaaaaaa',
      message: `Cheaply Photo release ${'b'.repeat(32)}`,
    },
    liveBaseline: {
      name: 'sites/photoeditor-cheaply/channels/live/releases/1796902165212000',
      version: 'sites/photoeditor-cheaply/versions/bbbbbbbbbbbbbbbb', message: '',
    },
    liveBaselineCommit: 'f'.repeat(40), liveBaselineVersion: '0.2.2064',
  },
};
const pdfChannel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const pdfRollback = {
  stageRelease: `${pdfChannel}/releases/1796902165212001`,
  restoredRelease: `${pdfChannel}/releases/1796902165212002`,
  baselineVersion: 'sites/cheaply-pdf-preview/versions/cccccccccccccccc',
  restoredVersion: 'sites/cheaply-pdf-preview/versions/cccccccccccccccc',
};
const issuedAt = Date.parse('2026-12-14T12:00:00Z');
const expiresAt = issuedAt + 60 * 60_000;
const githubRun = {
  id: 501, path: '.github/workflows/ci-cd.yml', event: 'workflow_dispatch', head_branch: 'main',
  head_sha: '1'.repeat(40),
  run_attempt: 1, status: 'completed', conclusion: 'success', display_title: `PixelForge hybrid ${reviewId}`,
  html_url: 'https://github.com/cheaply-fr/pixelforge-photo-editor/actions/runs/501',
  created_at: '2026-12-14T12:00:00Z',
};
const hosting = {
  commit: request.authorization.commit, version: request.authorization.version,
  origins: ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'],
  live: {
    name: 'sites/photoeditor-cheaply/channels/live/releases/1796902165212003',
    version: 'sites/photoeditor-cheaply/versions/dddddddddddddddd',
  },
};

async function fixture(t) {
  const tmp = await realpath(tmpdir());
  const handoffRoot = await mkdtemp(join(tmp, 'photo-hybrid-fixture-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(handoffRoot)), tmp);
    assert.match(basename(handoffRoot), /^photo-hybrid-fixture-/);
    await rm(handoffRoot, { recursive: true, force: true });
  });
  const path = join(handoffRoot, `${reviewId}.json`);
  const calls = [];
  const options = {
    handoffRoot,
    now: () => issuedAt + 812,
    async readPdfRollbackProof(scope) { calls.push(['pdf', scope]); return pdfRollback; },
    async dispatchWorkflow(input) { calls.push(['dispatch', input, await readFile(path)]); },
    async readGithubRun(input) { calls.push(['run', input]); return githubRun; },
    async readPublishedHosting(input) { calls.push(['hosting', input]); return hosting; },
  };
  return { path, options, calls, handoffRoot };
}

test('Photo hybrid writes the approved handoff before the single exact dispatch, then verifies published Hosting', async t => {
  const { options, calls, path, handoffRoot } = await fixture(t);
  const publisher = await createPhotoGithubHybridPublisher(options);
  await publisher.applyPromotion(request);
  const stored = await readFile(path);
  const sha256 = createHash('sha256').update(stored).digest('hex');
  assert.deepEqual(await readdir(handoffRoot), [`${reviewId}.json`]);
  assert.deepEqual(JSON.parse(stored), { schema: 1, ...request, pdfRollback, expiresAt });
  assert.deepEqual(calls, [
    ['pdf', { channel: pdfChannel }],
    ['dispatch', { workflow: 'ci-cd.yml', ref: 'main', inputs: {
      photo_hybrid_request: reviewId, photo_hybrid_sha256: sha256,
    } }, stored],
  ]);
  assert.deepEqual(await publisher.verifyPromotion(request), hosting);
  assert.deepEqual(calls.slice(2), [
    ['run', { reviewId, notBefore: issuedAt, notAfter: expiresAt }],
    ['hosting', { reviewId, repositoryId: 3, project: 'photoeditor-cheaply', githubRunId: 501,
      commit: request.authorization.commit, version: request.authorization.version }],
  ]);
});

test('Photo hybrid binds a planned workflow rehearsal to the approved preview baseline', async t => {
  const { options, calls, path, handoffRoot } = await fixture(t);
  const publisher = await createPhotoGithubHybridPublisher(options);
  const planned = {
    ...request,
    authorization: { ...request.authorization, preview: { ...request.authorization.preview, message: '' } },
    rehearsalPlan: { baselineCommit: '1'.repeat(40), baselineVersion: '0.2.2063' },
  };
  for (const plan of [null, { ...planned.rehearsalPlan, baselineCommit: 'main' },
    { ...planned.rehearsalPlan, baselineVersion: 'v0.2.2063' },
    { ...planned.rehearsalPlan, path: '../untrusted' }]) {
    await assert.rejects(publisher.applyPromotion({ ...planned, rehearsalPlan: plan }), /exact protected rehearsal plan/);
  }
  await assert.rejects(publisher.applyPromotion({ ...request, authorization: planned.authorization }),
    /exact protected authorization/);
  assert.deepEqual(await readdir(handoffRoot), []);
  assert.deepEqual(calls, []);
  await publisher.applyPromotion(planned);
  const stored = await readFile(path);
  assert.deepEqual(stored, Buffer.from(JSON.stringify({ schema: 1, ...planned, pdfRollback, expiresAt }) + '\n'));
  const altered = { ...planned, rehearsalPlan: { ...planned.rehearsalPlan, baselineVersion: '0.2.2064' } };
  await assert.rejects(publisher.verifyPromotion(altered), /differs from the exact approved request/);
  await assert.rejects(publisher.verifyPromotion(request), /differs from the exact approved request/);
  assert.deepEqual(calls.map(([kind]) => kind), ['pdf', 'dispatch']);
  assert.deepEqual(await publisher.verifyPromotion(planned), hosting);
});

test('Photo hybrid never dispatches when PDF rollback proof is absent or for a different baseline', async t => {
  const { options, calls, handoffRoot } = await fixture(t);
  for (const proof of [null, { ...pdfRollback, restoredRelease: pdfRollback.stageRelease },
    { ...pdfRollback, restoredVersion: 'sites/cheaply-pdf-preview/versions/ffffffffffffffff' },
    { ...pdfRollback, stageRelease: 'sites/cheaply-pdf-preview/channels/live/releases/1796902165212001' },
    { ...pdfRollback, untrusted: true }]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readPdfRollbackProof: () => proof });
    await assert.rejects(publisher.applyPromotion(request), /independently verified PDF preview rollback/);
  }
  assert.deepEqual(await readdir(handoffRoot), []);
  assert.deepEqual(calls, []);
});

test('Photo hybrid fences concurrent dispatch and reconciles a lost response after restart and expiry', async t => {
  const { options, calls } = await fixture(t);
  const dispatchWorkflow = async input => {
    await options.dispatchWorkflow(input);
    throw new Error('injected credential-bearing transport error');
  };
  const first = await createPhotoGithubHybridPublisher({ ...options, dispatchWorkflow });
  const second = await createPhotoGithubHybridPublisher({ ...options, dispatchWorkflow });
  const failures = await Promise.allSettled([first.applyPromotion(request), second.applyPromotion(request)]);
  const messages = failures.map(result => result.reason?.message);
  assert(messages.includes('The GitHub Photo workflow dispatch outcome is uncertain'));
  assert(messages.some(message => /already armed|fresh protected handoff/.test(message)));
  const afterRestart = await createPhotoGithubHybridPublisher({ ...options, now: () => expiresAt + 120_000 });
  await assert.rejects(afterRestart.applyPromotion(request), /Verify the original execution/);
  assert.deepEqual(await afterRestart.verifyPromotion(request), hosting);
  assert.equal(calls.filter(([kind]) => kind === 'dispatch').length, 1);
});

test('Photo hybrid rejects path injection and refuses changed or malformed stored authorization', async t => {
  const { options, path, calls, handoffRoot } = await fixture(t);
  const publisher = await createPhotoGithubHybridPublisher(options);
  await assert.rejects(publisher.applyPromotion({ ...request, reviewId: '../outside' }), /exact protected review/);
  await assert.rejects(publisher.applyPromotion({ ...request, handoffRoot: 'untrusted' }), /exact protected review/);
  await assert.rejects(publisher.verifyPromotion(request), /handoff is unavailable/);
  assert.deepEqual(await readdir(handoffRoot), []);
  assert.deepEqual(calls, []);
  await publisher.applyPromotion(request);
  const candidate = { ...request, authorization: { ...request.authorization, artifactId: 24 } };
  await assert.rejects(publisher.verifyPromotion(candidate), /differs from the exact approved request/);
  const stored = await readFile(path);
  await writeFile(path, JSON.stringify({ ...JSON.parse(stored), expiresAt: expiresAt + 60_000 }) + '\n');
  await assert.rejects(publisher.verifyPromotion(request), /differs from the exact approved request/);
  await writeFile(path, Buffer.alloc(64 * 1024 + 1));
  await assert.rejects(publisher.verifyPromotion(request), /handoff is unavailable/);
  assert.deepEqual(calls.map(([kind]) => kind), ['pdf', 'dispatch']);
});

test('Photo hybrid does not read Hosting without exact first-attempt workflow success in the lease', async t => {
  const { options, calls } = await fixture(t);
  await (await createPhotoGithubHybridPublisher(options)).applyPromotion(request);
  for (const run of [null, { ...githubRun, run_attempt: 2 }, { ...githubRun, event: 'push' },
    { ...githubRun, conclusion: 'skipped' }, { ...githubRun, display_title: 'another release' },
    { ...githubRun, path: '.github/workflows/preview.yml' }, { ...githubRun, head_branch: 'feature' },
    { ...githubRun, html_url: 'https://example.test/misrouted-run' },
    { ...githubRun, created_at: '2026-12-14T11:59:59Z' }, { ...githubRun, created_at: '2026-12-14T13:00:00Z' }]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readGithubRun: () => run });
    await assert.rejects(publisher.verifyPromotion(request), /first-attempt GitHub Photo workflow success/);
  }
  assert.deepEqual(calls.map(([kind]) => kind), ['pdf', 'dispatch']);
});

test('Photo hybrid requires both public origins and a new exact production Hosting release', async t => {
  const { options, calls } = await fixture(t);
  await (await createPhotoGithubHybridPublisher(options)).applyPromotion(request);
  for (const report of [{ ...hosting, commit: request.authorization.liveBaselineCommit },
    { ...hosting, version: request.authorization.liveBaselineVersion },
    { ...hosting, origins: [hosting.origins[0], hosting.origins[0]] },
    { ...hosting, live: request.authorization.preview }, { ...hosting, live: request.authorization.liveBaseline },
    { ...hosting, live: { ...hosting.live, version: request.authorization.preview.version } }]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readPublishedHosting: () => report });
    await assert.rejects(publisher.verifyPromotion(request), /provider readback differs from the approved release/);
  }
  assert.equal(calls.filter(([kind]) => kind === 'dispatch').length, 1);
});

function protectedReceipt(expected, liveName = hosting.live.name) {
  const { reviewId: requestId, ...bound } = expected;
  const live = { ...hosting.live, name: liveName, message: `Cheaply Photo production release ${'a'.repeat(32)}` };
  return { schemaVersion: 1, requestId, ...bound, githubRunAttempt: 1,
    liveRelease: live.name, liveHostingVersion: live.version, liveReleaseMessage: live.message, ...hosting, live };
}

test('a post-write release job failure can reconcile the original promotion after restart without another dispatch', async t => {
  const { options, calls, path } = await fixture(t);
  let observed = false;
  const interruptedOptions = {
    ...options,
    now: () => expiresAt + 120_000,
    async readGithubRun(input) {
      calls.push(['run', input]);
      return { ...githubRun, conclusion: 'failure', publisherReached: true };
    },
    async verifyRecordedPromotion(expected) {
      calls.push(['verify', expected]);
      if (!observed) throw new Error('injected missing production readback');
      return protectedReceipt(expected, 'sites/photoeditor-cheaply/releases/1796902165212003');
    },
  };
  const first = await createPhotoGithubHybridPublisher({ ...interruptedOptions, now: options.now,
    async dispatchWorkflow(input) {
      await options.dispatchWorkflow(input);
      throw new Error('injected response loss after accepting the original dispatch');
    },
  });
  await assert.rejects(first.applyPromotion(request), /dispatch outcome is uncertain/);

  const afterRestart = await createPhotoGithubHybridPublisher(interruptedOptions);
  await assert.rejects(afterRestart.verifyPromotion(request), /protected Photo production intent could not be verified/);
  observed = true;
  assert.deepEqual(await afterRestart.verifyPromotion(request), hosting);
  await assert.rejects(afterRestart.applyPromotion(request), /Verify the original execution/);
  const stored = await readFile(path);
  const expected = { reviewId, handoffSha256: createHash('sha256').update(stored).digest('hex'),
    photoCommit: request.authorization.commit, photoVersion: request.authorization.version,
    githubRunId: githubRun.id, githubCommit: githubRun.head_sha };
  assert.deepEqual(calls, [
    ['pdf', { channel: pdfChannel }],
    ['dispatch', { workflow: 'ci-cd.yml', ref: 'main', inputs: {
      photo_hybrid_request: reviewId, photo_hybrid_sha256: expected.handoffSha256,
    } }, stored],
    ['run', { reviewId, notBefore: issuedAt, notAfter: expiresAt, allowInterrupted: true }], ['verify', expected],
    ['run', { reviewId, notBefore: issuedAt, notAfter: expiresAt, allowInterrupted: true }], ['verify', expected],
  ]);
});

test('the protected verifier must independently confirm the immutable claim and both origins on green and red runs', async t => {
  const { options, calls } = await fixture(t);
  await (await createPhotoGithubHybridPublisher(options)).applyPromotion(request);
  const interrupted = { ...githubRun, conclusion: 'cancelled', publisherReached: true };
  for (const run of [{ ...interrupted, publisherReached: false }, { ...interrupted, head_sha: 'main' }]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readGithubRun: () => run,
      verifyRecordedPromotion: () => assert.fail('No protected read without exact GitHub proof') });
    await assert.rejects(publisher.verifyPromotion(request), /first-attempt GitHub Photo publisher execution/);
  }
  for (const report of [
    { handoffSha256: '0'.repeat(64) }, { githubRunId: 502 }, { githubCommit: request.authorization.commit },
    { githubRunAttempt: 2 }, { requestId: 'other' }, { liveReleaseMessage: 'other operation' },
    { liveRelease: request.authorization.liveBaseline.name },
  ]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readGithubRun: () => interrupted,
      verifyRecordedPromotion: expected => ({ ...protectedReceipt(expected), ...report }) });
    await assert.rejects(publisher.verifyPromotion(request), /protected Photo production receipt differs/);
  }
  for (const report of [
    { origins: [hosting.origins[0], hosting.origins[0]] },
    { ...hosting, version: request.authorization.liveBaselineVersion },
  ]) {
    const publisher = await createPhotoGithubHybridPublisher({ ...options, readGithubRun: () => interrupted,
      verifyRecordedPromotion: expected => ({ ...protectedReceipt(expected), ...report }) });
    await assert.rejects(publisher.verifyPromotion(request), /differs from the approved release|production receipt differs/);
  }
  const publisher = await createPhotoGithubHybridPublisher({ ...options,
    verifyRecordedPromotion: () => { throw new Error('injected unavailable protected journal'); } });
  await assert.rejects(publisher.verifyPromotion(request), /protected Photo production intent could not be verified/);
  assert.notEqual(calls.at(-1)?.[0], 'hosting');
  assert.equal(calls.filter(([kind]) => kind === 'dispatch').length, 1);
});
