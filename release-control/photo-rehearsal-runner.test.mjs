import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPhotoRehearsalRunner } from './photo-rehearsal-runner.mjs';

const release = id => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${id}`;
const version = digit => `sites/photoeditor-cheaply/versions/${digit.repeat(16)}`;
const requestId = digit => `photo-${digit.repeat(64)}`;
const channel = 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal';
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
const stage = { requestId: requestId('0'), targetId: 'photo-preview', action: 'stage-preview', evidence, baseline, phase: 'armed', rollbackOf: null };
const restore = { ...stage, requestId: requestId('1'), action: 'restore-baseline', rollbackOf: stage.requestId };
const staged = {
  preview: { name: release(101), version: version('3'), message: `Cheaply Photo release ${'f'.repeat(32)}` },
  verifiedCommit: approval.commit, version: approval.version,
};
const restored = {
  preview: { name: release(102), version: baseline.preview.version, message: `Cheaply Photo rollback ${'e'.repeat(32)}` },
  verifiedCommit: baseline.commit, version: baseline.version,
};
const now = () => Date.parse('2026-12-14T01:00:00.000Z');
const withReceipt = outcome => ({ ...outcome, requestId: stage.requestId, action: stage.action });
const writeJson = (filename, value) => writeFile(filename, JSON.stringify(value), { flag: 'wx' });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'photo-rehearsal-runner-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const storeRoot = join(root, 'release-store');
  await mkdir(storeRoot);
  const store = join(storeRoot, stage.requestId);
  const approvalPath = join(root, 'bound-approval.json');
  const approvalBytes = JSON.stringify(approval);
  await writeFile(approvalPath, approvalBytes);
  const calls = [];
  const state = {};
  const runner = await createPhotoRehearsalRunner({
    storeRoot, approvalPath, approvalSha256: createHash('sha256').update(approvalBytes).digest('hex'),
    now,
    readStageReceipt(id) {
      assert.equal(id, stage.requestId);
      return state.stageReceipt;
    },
    async runReviewedRehearsal(args) {
      calls.push(args);
      const { action } = args;
      if (action === 'stage') {
        await mkdir(args.store);
        await writeJson(join(args.store, 'approval.json'), approval);
        await writeJson(join(args.store, 'stage-intent.json'), {
          channel, version: staged.preview.version, message: staged.preview.message, previous: approval.previewBaseline,
        });
      } else if (action === 'rollback') {
        await writeJson(join(args.store, 'rollback-intent.json'), {
          channel, version: restored.preview.version, message: restored.preview.message, previous: staged.preview,
        });
      }
      if (action === 'stage' || action === 'verify-stage') {
        const receiptPath = join(args.store, 'stage-verified.json');
        const receipt = {
          ...staged, zipSha256: state.invalidStageDigest ? '0'.repeat(64) : approval.zipSha256,
        };
        if (action === 'stage') await writeJson(receiptPath, receipt);
        else assert.deepEqual(JSON.parse(await readFile(receiptPath, 'utf8')), receipt);
        if (action === state.lostReply) throw new Error('Unconfirmed provider call');
        return staged;
      }
      if (action === state.lostReply) throw new Error('Unconfirmed provider call');
      return restored;
    },
  });
  return { root, approvalPath, store, runner, calls, state };
}

test('stage and restore use one exact store and never overwrite an intent', async t => {
  const { approvalPath, store, runner, calls, state } = await fixture(t);
  const outcome = await runner.applyPreview(stage);
  assert.deepEqual(outcome, {
    status: 'verified', preview: { name: staged.preview.name, version: staged.preview.version },
    commit: approval.commit, version: approval.version, verifiedAt: new Date(now()).toISOString(),
  });
  state.stageReceipt = withReceipt(outcome);
  await assert.rejects(runner.applyPreview(stage), /already exists/);
  const restored = await runner.applyPreview(restore);
  assert.deepEqual(restored, {
    ...outcome, preview: { name: release(102), version: baseline.preview.version },
    commit: baseline.commit, version: baseline.version,
  });
  await assert.rejects(runner.applyPreview(restore), /already armed/);
  assert.deepEqual(calls, [
    { action: 'stage', store, approvalPath },
    { action: 'rollback', store },
  ]);
});

test('lost stage and rollback responses reconcile with verification commands only', async t => {
  const { approvalPath, store, runner, calls, state } = await fixture(t);
  state.lostReply = 'stage';
  await assert.rejects(runner.applyPreview(stage), /did not confirm/);
  const recoveredStage = await runner.reconcile(stage);
  assert.equal(recoveredStage.status, 'verified');
  state.stageReceipt = withReceipt(recoveredStage);

  state.lostReply = 'rollback';
  await assert.rejects(runner.applyPreview(restore), /did not confirm/);
  assert.equal((await runner.reconcile(restore)).commit, baseline.commit);
  assert.deepEqual(calls, [
    { action: 'stage', store, approvalPath },
    { action: 'verify-stage', store },
    { action: 'rollback', store },
    { action: 'verify-rollback', store },
  ]);
});

test('an armed claim without a provider intent remains held without launching a command', async t => {
  const { runner, calls, store } = await fixture(t);
  assert.deepEqual(await runner.reconcile(stage), { status: 'uncertain' });
  await mkdir(store);
  await writeJson(join(store, 'approval.json'), approval);
  assert.deepEqual(await runner.reconcile(stage), { status: 'uncertain' });
  assert.deepEqual(calls, []);
});

test('rejects invalid claims and a changed pinned approval before invoking the launcher', async t => {
  const { approvalPath, runner, calls } = await fixture(t);
  for (const change of [
    { phase: 'prewrite' }, { requestId: '../other-store' }, { rollbackOf: restore.requestId },
    { action: 'production' }, { evidence: { ...evidence, runId: 32 } },
  ]) {
    await assert.rejects(runner.applyPreview({ ...stage, ...change }));
  }
  await writeFile(approvalPath, JSON.stringify({ ...approval, version: '0.3.21' }));
  await assert.rejects(runner.applyPreview(stage), /protected Photo approval/);
  assert.deepEqual(calls, []);
});

test('stage output must match its protected receipt and restore must match journal and stored approval', async t => {
  const invalid = await fixture(t);
  invalid.state.invalidStageDigest = true;
  await assert.rejects(invalid.runner.applyPreview(stage), /protected stage receipt/);

  const { store, runner, calls, state } = await fixture(t);
  const outcome = await runner.applyPreview(stage);
  state.stageReceipt = { ...withReceipt(outcome), commit: baseline.commit };
  await assert.rejects(runner.applyPreview(restore), /exact verified stage receipt/);
  state.stageReceipt = withReceipt(outcome);
  await writeFile(join(store, 'approval.json'), JSON.stringify({ ...approval, version: '0.3.21' }));
  await assert.rejects(runner.applyPreview(restore), /approval changed/);
  await writeFile(join(store, 'approval.json'), ' '.repeat(64 * 1024 + 1));
  await assert.rejects(runner.applyPreview(restore), /protected Photo approval/);
  assert.deepEqual(calls.map(call => call.action), ['stage']);
});

test('a linked rehearsal store is rejected before reconciling', async t => {
  const { root, store, runner, calls } = await fixture(t);
  const outside = join(root, 'not-a-rehearsal-store');
  await mkdir(outside);
  await symlink(outside, store, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(runner.reconcile(stage), /exact protected Photo rehearsal store/);
  assert.deepEqual(calls, []);
});
