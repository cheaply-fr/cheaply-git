import assert from 'node:assert/strict';
import test from 'node:test';
import { assemblePhotoProductionObservation } from './photo-production-observation.mjs';
import { preparePhotoProductionReview } from './photo-production-review.mjs';

const now = () => Date.parse('2026-12-14T01:00:00.000Z');
const actor = { id: 8, name: 'ca-12345678-9abc-4def-8123-456789abcdef', repositoryAdmin: true };
const release = number => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${number}`;
const version = character => `sites/photoeditor-cheaply/versions/${character.repeat(16)}`;

function verifiedInputs() {
  const stageId = `photo-${'5'.repeat(64)}`;
  const restoreId = `photo-${'6'.repeat(64)}`;
  const staged = { name: release(102), version: version('3'), message: `Cheaply Photo release ${'7'.repeat(32)}` };
  const restored = { name: release(103), version: version('2'), message: `Cheaply Photo rollback ${'8'.repeat(32)}` };
  const live = { name: 'sites/photoeditor-cheaply/channels/live/releases/90', version: version('1'), message: 'production' };
  const historical = {
    repositoryId: 3, branch: 'main', workflowPath: '.gitea/workflows/ci.yml', attempt: 1,
    terminalSuccess: true, allRequiredJobsPassed: true, commit: 'a'.repeat(40), runId: 31, artifactId: 23,
    archiveSha256: 'b'.repeat(64), inputsManifestSha256: 'c'.repeat(64),
  };
  const approval = {
    repositoryId: 3, runId: historical.runId, artifactId: historical.artifactId, commit: historical.commit,
    zipSha256: historical.archiveSha256, inputsManifestSha256: historical.inputsManifestSha256, version: '0.3.20',
    liveRelease: live.name, liveVersion: live.version, baselineCommit: 'd'.repeat(40), baselineVersion: '0.2.2063',
    previewBaseline: { ...restored, name: release(101), message: 'preview before stage' },
  };
  return {
    now, observedAt: now(), publisherIdle: true, approval,
    sourceProof: { ...historical, protectedHead: true },
    stageReceipt: {
      requestId: stageId, action: 'stage-preview', status: 'verified', commit: approval.commit, version: approval.version,
      preview: { name: staged.name, version: staged.version },
    },
    restoredRequest: { rollbackOf: stageId, evidence: { ...historical }, receipt: {
      requestId: restoreId, action: 'restore-baseline', status: 'verified',
      preview: { name: restored.name, version: restored.version }, commit: approval.baselineCommit, version: approval.baselineVersion,
    } },
    protectedStageReceipt: {
      preview: { ...staged }, verifiedCommit: approval.commit, version: approval.version, zipSha256: approval.zipSha256,
    },
    verifiedRestore: { preview: { ...restored }, verifiedCommit: approval.baselineCommit, version: approval.baselineVersion },
    hosting: { live: { ...live }, preview: { ...restored }, previewExpiresAt: new Date(now() + 60_000).toISOString() },
    verifiedLive: {
      live: { ...live }, commit: 'e'.repeat(40), version: '0.2.2064',
      origins: ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'],
    },
    authority: {
      configured: true, fresh: true, active: 'cheaply-git', phase: null, pending: null,
      githubHostingGrant: false, hostHostingGrant: true, liveRelease: live.name, liveRevision: 'e'.repeat(40), intentVersion: 4,
      observedAt: new Date(now() - 10_000).toISOString(),
    },
    iam: { project: 'photoeditor-cheaply', permission: 'firebasehosting.sites.update', githubHostingUpdateGranted: false,
      cheaplyGitHostingUpdateGranted: true, exclusiveHostPublisherGrant: true },
  };
}

test('assembles the exact approved stage, restored preview and live authority into the production review', () => {
  const inputs = verifiedInputs();
  inputs.authority.adapterExtra = 'private adapter field';
  const snapshot = assemblePhotoProductionObservation(inputs);
  const { record, review } = preparePhotoProductionReview({ snapshot, actor, now });
  assert.deepEqual(record.bound.authorization, {
    repositoryId: 3, commit: inputs.approval.commit, version: inputs.approval.version, runId: 31, artifactId: 23,
    zipSha256: inputs.approval.zipSha256, inputsManifestSha256: inputs.approval.inputsManifestSha256,
    preview: inputs.protectedStageReceipt.preview, liveBaseline: inputs.hosting.live,
    liveBaselineCommit: inputs.verifiedLive.commit, liveBaselineVersion: inputs.verifiedLive.version,
  });
  assert.equal(record.bound.stageRequestId, inputs.stageReceipt.requestId);
  assert.equal(record.bound.rollbackRequestId, inputs.restoredRequest.receipt.requestId);
  assert.equal(record.bound.authorityVersion, inputs.authority.intentVersion);
  assert.equal(review.previewRestoredRelease, inputs.hosting.preview.name);
  assert.equal(snapshot.authority.adapterExtra, undefined);
  assert.notEqual(snapshot.live.receipt, inputs.hosting.live);
});

test('hybrid binds the planned rehearsal and verified PDF rollback before GitHub publishing', () => {
  const inputs = verifiedInputs();
  const pdfVersion = `sites/cheaply-pdf-preview/versions/${'a'.repeat(16)}`;
  Object.assign(inputs, {
    publisher: 'github-hybrid',
    pdfRollback: {
      stageRelease: 'sites/cheaply-pdf-preview/channels/r730-signed/releases/101',
      restoredRelease: 'sites/cheaply-pdf-preview/channels/r730-signed/releases/102',
      baselineVersion: pdfVersion, restoredVersion: pdfVersion,
    },
    verifiedPreview: { preview: inputs.approval.previewBaseline, commit: inputs.approval.baselineCommit,
      version: inputs.approval.baselineVersion,
      origin: 'https://photoeditor-cheaply--r730-photo-rehearsal-rkkwki5x.web.app' },
  });
  inputs.hosting.preview = inputs.approval.previewBaseline;
  Object.assign(inputs.authority, { active: 'github', githubHostingGrant: true, hostHostingGrant: false });
  Object.assign(inputs.iam, { githubHostingUpdateGranted: true, cheaplyGitHostingUpdateGranted: false,
    exclusiveGithubPublisherGrant: true, exclusiveHostPublisherGrant: false });
  const snapshot = assemblePhotoProductionObservation(inputs);
  const { record, review } = preparePhotoProductionReview({ snapshot, actor, now });
  assert.equal(record.bound.publisher, 'github-hybrid');
  assert.equal(review.publisher, 'github-hybrid');
  assert.equal(review.previewBaselineRelease, inputs.approval.previewBaseline.name);
  assert.equal(review.previewRestoredRelease, undefined);
  assert.equal(record.bound.authorization.preview.name, inputs.approval.previewBaseline.name);
  assert.deepEqual(record.bound.rehearsalPlan, { baselineCommit: inputs.approval.baselineCommit,
    baselineVersion: inputs.approval.baselineVersion });
  assert.deepEqual(record.bound, preparePhotoProductionReview({ snapshot, actor, now }).record.bound);
  for (const change of [{ pdfRollback: undefined }, { authority: { ...inputs.authority, hostHostingGrant: true } },
    { verifiedPreview: { ...inputs.verifiedPreview, commit: '0'.repeat(40) } }]) {
    assert.throws(() => assemblePhotoProductionObservation({ ...inputs, ...change }));
  }
});

test('refuses source drift and a restore without exact durable stage lineage', () => {
  for (const change of [
    inputs => { inputs.sourceProof.protectedHead = false; },
    inputs => { inputs.sourceProof.terminalSuccess = false; },
    inputs => { inputs.sourceProof.branch = 'work'; },
    inputs => { inputs.sourceProof.archiveSha256 = 'f'.repeat(64); },
    inputs => { inputs.restoredRequest.evidence.artifactId += 1; },
    inputs => { delete inputs.restoredRequest.rollbackOf; },
    inputs => { inputs.restoredRequest.rollbackOf = `photo-${'f'.repeat(64)}`; },
    inputs => { inputs.restoredRequest.receipt.status = 'uncertain'; },
    inputs => { inputs.stageReceipt.preview.name = release(104); },
    inputs => { inputs.protectedStageReceipt.zipSha256 = 'f'.repeat(64); },
  ]) {
    const inputs = verifiedInputs();
    change(inputs);
    assert.throws(() => assemblePhotoProductionObservation(inputs));
  }
});

test('refuses same-version republishing, stale or dual authority, and incomplete live verification', () => {
  for (const change of [
    inputs => { inputs.hosting.preview.name = release(104); },
    inputs => { inputs.hosting.preview.message = `Cheaply Photo rollback ${'0'.repeat(32)}`; },
    inputs => { inputs.hosting.previewExpiresAt = new Date(now()).toISOString(); },
    inputs => { inputs.hosting.live.message = 'different Hosting receipt'; },
    inputs => { inputs.verifiedLive.origins.pop(); },
    inputs => { inputs.authority.observedAt = new Date(now() - 120_000).toISOString(); },
    inputs => { inputs.authority.liveRevision = 'f'.repeat(40); },
    inputs => { inputs.authority.pending = 'github'; },
    inputs => { inputs.iam.githubHostingUpdateGranted = true; },
    inputs => { inputs.observedAt = now() - 60_000; },
    inputs => { inputs.publisherIdle = false; },
  ]) {
    const inputs = verifiedInputs();
    change(inputs);
    assert.throws(() => assemblePhotoProductionObservation(inputs));
  }
});
