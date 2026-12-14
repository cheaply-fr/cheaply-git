import assert from 'node:assert/strict';
import test from 'node:test';
import { createPhotoPreviewReadiness } from './photo-preview-readiness.mjs';

const release = id => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${id}`;
const version = digit => `sites/photoeditor-cheaply/versions/${digit.repeat(16)}`;
const evidence = {
  repositoryId: 3, branch: 'main', workflowPath: '.gitea/workflows/ci.yml', attempt: 1,
  commit: 'a'.repeat(40), runId: 31, artifactId: 23, archiveSha256: 'b'.repeat(64),
  inputsManifestSha256: 'c'.repeat(64), terminalSuccess: true, allRequiredJobsPassed: true,
};
const approval = {
  commit: evidence.commit, repositoryId: 3, runId: 31, artifactId: 23,
  zipSha256: evidence.archiveSha256, inputsManifestSha256: evidence.inputsManifestSha256,
  version: '0.3.20', previewBaseline: { name: release(9), version: version('1'), message: '' },
  baselineCommit: 'd'.repeat(40), baselineVersion: '0.2.2064',
  liveRelease: 'sites/photoeditor-cheaply/channels/live/releases/8', liveVersion: version('1'),
};
const stage = { targetId: 'photo-preview', action: 'stage-preview', evidence };
const restore = { ...stage, action: 'restore-baseline' };
const verified = {
  requestId: `photo-${'e'.repeat(64)}`, action: 'stage-preview', status: 'verified',
  commit: approval.commit, version: approval.version,
  preview: { name: release(10), version: version('2') },
};

function fixture() {
  const world = { now: 10, latest: null, stageProof: { ...evidence, protectedHead: true }, hostingReady: true };
  const checks = [];
  const readiness = createPhotoPreviewReadiness({
    approval,
    now: () => world.now,
    async readLatestVerified() { return world.latest; },
    async readStageProof() { checks.push('ci'); return world.stageProof; },
    async checkBaseline(context) {
      checks.push(context);
      if (!world.hostingReady) throw new Error('test credential not reported');
    },
  });
  return { world, checks, ...readiness };
}

test('advertises only the approved protected artifact and rechecks evidence at intake', async () => {
  const runner = fixture();
  const { state, stageProof } = await runner.readState();
  assert.deepEqual(state.allowedActions, ['stage-preview']);
  assert.deepEqual(state.candidate, {
    commit: approval.commit, version: approval.version, runId: approval.runId,
    artifactId: approval.artifactId, sha256: approval.zipSha256,
  });
  assert.deepEqual(stageProof, { ...evidence, protectedHead: true });
  assert.equal(runner.checks[1].claim.phase, 'prewrite');
  await runner.readState();
  assert.equal(runner.checks.length, 2);
  assert.equal(await runner.verifyEvidence({ ...stage, evidence: { ...evidence, artifactId: 99 } }), null);
  runner.world.stageProof = { ...evidence, protectedHead: false };
  assert.equal(await runner.verifyEvidence(stage), null);
  assert.deepEqual((await runner.readState()).state.allowedActions, []);
});

test('restores only the exact independently verified historical stage', async () => {
  const runner = fixture();
  await runner.readState();
  runner.world.stageProof = undefined;
  runner.world.latest = { receipt: verified, evidence };
  const { state, rollbackProof } = await runner.readState();
  assert.deepEqual(state.allowedActions, ['restore-baseline']);
  assert.deepEqual(state.candidate, state.rollbackCandidate);
  assert.deepEqual(rollbackProof, { ...evidence, verifiedPreviewReceipt: true });
  const check = runner.checks.at(-1);
  assert.equal(check.claim.rollbackOf, verified.requestId);
  assert.deepEqual(check.stagedReceipt, verified);
  assert.deepEqual(await runner.verifyEvidence(restore), rollbackProof);
  assert.equal(await runner.verifyEvidence(stage), null);
  runner.world.latest = {
    receipt: { ...verified, action: 'restore-baseline', requestId: `photo-${'f'.repeat(64)}` }, evidence,
  };
  assert.deepEqual((await runner.readState()).state.allowedActions, []);
});

test('withdraws actions when Hosting verification or journal lineage fails', async () => {
  const runner = fixture();
  await runner.readState();
  runner.world.now += 10_000;
  runner.world.hostingReady = false;
  const result = await runner.readState();
  assert.equal(result.state.ready, false);
  assert.deepEqual(result.state.allowedActions, []);
  assert.ok(!JSON.stringify(result).includes('test credential'));
  runner.world.latest = { receipt: verified, evidence: { ...evidence, runId: 32 } };
  assert.equal(await runner.verifyEvidence(restore), null);
  assert.deepEqual((await runner.readState()).state.allowedActions, []);
});
