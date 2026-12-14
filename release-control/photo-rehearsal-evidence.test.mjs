import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPhotoRehearsalApproval, photoRehearsalOutcome } from './photo-rehearsal-evidence.mjs';

const release = id => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${id}`;
const version = digit => `sites/photoeditor-cheaply/versions/${digit.repeat(16)}`;
const baseline = { preview: { name: release(100), version: version('1') }, commit: 'a'.repeat(40), version: '0.2.2064' };
const evidence = {
  repositoryId: 3, runId: 31, artifactId: 23, archiveSha256: 'b'.repeat(64), inputsManifestSha256: 'c'.repeat(64),
  commit: 'd'.repeat(40),
};
const approval = {
  repositoryId: 3, runId: 31, artifactId: 23, commit: evidence.commit, zipSha256: evidence.archiveSha256,
  inputsManifestSha256: evidence.inputsManifestSha256, version: '0.3.20',
  baselineCommit: baseline.commit, baselineVersion: baseline.version, previewBaseline: { ...baseline.preview, message: '' },
  liveRelease: 'sites/photoeditor-cheaply/channels/live/releases/90', liveVersion: version('2'),
};
const stage = { targetId: 'photo-preview', action: 'stage-preview', evidence, baseline, phase: 'armed' };
const report = {
  preview: { name: release(101), version: version('3'), message: `Cheaply Photo release ${'f'.repeat(32)}` },
  verifiedCommit: approval.commit, version: approval.version,
};
const channel = 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal';
const stageIntent = {
  channel, version: report.preview.version, message: report.preview.message, previous: approval.previewBaseline,
};
const now = () => Date.parse('2026-12-14T01:00:00.000Z');
const stageOutcome = {
  status: 'verified', preview: { name: report.preview.name, version: report.preview.version },
  commit: approval.commit, version: approval.version, verifiedAt: '2026-12-14T01:00:00.000Z',
};
const stagedReceipt = { ...stageOutcome, requestId: `photo-${'e'.repeat(64)}`, action: 'stage-preview' };
const restore = { ...stage, action: 'restore-baseline', rollbackOf: stagedReceipt.requestId };
const restored = {
  preview: { name: release(102), version: baseline.preview.version, message: `Cheaply Photo rollback ${'f'.repeat(32)}` },
  verifiedCommit: baseline.commit, version: baseline.version,
};
const protectedStageReceipt = { ...report, zipSha256: approval.zipSha256 };
const rollbackIntent = {
  channel, version: restored.preview.version, message: restored.preview.message, previous: report.preview,
};

test('preflight binds all approved artifact fields and the exact preview baseline', () => {
  assert.doesNotThrow(() => checkPhotoRehearsalApproval(stage, approval));
  for (const change of [
    { repositoryId: 4 }, { runId: 32 }, { artifactId: 24 }, { zipSha256: 'e'.repeat(64) },
    { inputsManifestSha256: 'e'.repeat(64) }, { commit: 'e'.repeat(40) }, { version: null },
  ]) {
    assert.throws(() => checkPhotoRehearsalApproval(stage, { ...approval, ...change }), /release evidence/);
  }
  for (const change of [
    { previewBaseline: { ...approval.previewBaseline, name: release(109) } },
    { baselineCommit: 'e'.repeat(40) }, { baselineVersion: approval.version },
    { liveRelease: baseline.preview.name }, { liveVersion: 'sites/other/versions/1111111111111111' },
  ]) {
    assert.throws(() => checkPhotoRehearsalApproval(stage, { ...approval, ...change }), /pinned baseline/);
  }
});

test('creates a journal receipt only for the exact staged app version on the pinned preview channel', () => {
  const settle = (claim, readback, intent = stageIntent) => photoRehearsalOutcome({ claim, approval, intent, report: readback, now });
  assert.deepEqual(settle(stage, report), stageOutcome);
  assert.throws(() => settle({ ...stage, phase: 'prewrite' }, report),
    /armed claim/);
  for (const change of [
    { verifiedCommit: baseline.commit }, { version: '0.3.21' },
    { preview: { ...report.preview, name: approval.liveRelease } },
    { preview: { ...report.preview, name: baseline.preview.name } },
    { preview: { ...report.preview, version: baseline.preview.version } },
    { preview: { ...report.preview, message: 'unrelated upload' } },
  ]) {
    assert.throws(() => settle(stage, { ...report, ...change }),
      /different release identity|protected release intent|did not confirm the staged version/);
  }
  for (const change of [
    { channel: 'sites/photoeditor-cheaply/channels/live' },
    { message: `Cheaply Photo release ${'c'.repeat(32)}` },
    { previous: { ...stageIntent.previous, message: 'other baseline receipt' } },
  ]) {
    assert.throws(() => settle(stage, report, { ...stageIntent, ...change }), /protected release intent/);
  }
});

test('restoration requires the exact historical stage and a new release of the original Hosting version', () => {
  const settle = (receipt, result = restored, prior = protectedStageReceipt) =>
    photoRehearsalOutcome({
      claim: restore, approval, intent: rollbackIntent, report: result,
      stagedReceipt: receipt, protectedStageReceipt: prior, now,
    });
  assert.deepEqual(settle(stagedReceipt), {
    ...stageOutcome, preview: { name: restored.preview.name, version: baseline.preview.version },
    commit: baseline.commit, version: baseline.version,
  });
  for (const receipt of [
    null, { ...stagedReceipt, status: 'claimed' }, { ...stagedReceipt, version: '0.3.21' },
    { ...stagedReceipt, requestId: `photo-${'1'.repeat(64)}` },
  ]) {
    assert.throws(() => settle(receipt), /restoration of the staged preview baseline/);
  }
  for (const preview of [
    { ...restored.preview, name: report.preview.name },
    { ...restored.preview, version: report.preview.version },
    { ...restored.preview, message: report.preview.message },
  ]) {
    assert.throws(() => settle(stagedReceipt, { ...restored, preview }),
      /protected release intent|restoration of the staged preview baseline/);
  }
  assert.throws(() => settle(stagedReceipt, restored, { ...protectedStageReceipt, zipSha256: 'a'.repeat(64) }),
    /restoration of the staged preview baseline/);
  assert.throws(() => settle(stagedReceipt, restored, {
    ...protectedStageReceipt, preview: { ...protectedStageReceipt.preview, message: 'another release' },
  }), /protected release intent/);
});
