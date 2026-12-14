import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createPhotoProductionHostAdapters } from './photo-production-host-adapters.mjs';

const previewChannel = 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal';
const liveChannel = 'sites/photoeditor-cheaply/channels/live';
const version = digit => `sites/photoeditor-cheaply/versions/${digit.repeat(16)}`;
const receipt = (channel, release, digit, message) => ({ name: `${channel}/releases/${release}`, version: version(digit), message });
const receiptId = ({ name, version }) => ({ name, version });
const requestId = digit => `photo-${digit.repeat(64)}`;
const source = { repositoryId: 3, runId: 31, artifactId: 23, commit: 'a'.repeat(40),
  version: '0.3.20', zipSha256: 'b'.repeat(64), inputsManifestSha256: 'c'.repeat(64) };
const { commit, version: appVersion, zipSha256, inputsManifestSha256 } = source;
const previewBaseline = receipt(previewChannel, 100, '1', 'Original rehearsal baseline');
const staged = receipt(previewChannel, 101, '2', `Cheaply Photo release ${'d'.repeat(32)}`);
const restored = receipt(previewChannel, 102, '1', `Cheaply Photo rollback ${'e'.repeat(32)}`);
const liveBaseline = receipt(liveChannel, 90, '3', 'Original production');
const published = receipt(liveChannel, 91, '4', `Cheaply Photo production release ${'f'.repeat(32)}`);
const approval = { ...source, previewBaseline, baselineCommit: 'e'.repeat(40), baselineVersion: '0.2.2064',
  liveRelease: liveBaseline.name, liveVersion: liveBaseline.version };
const review = {
  reviewId: '327eaf10-e04d-48e8-ac22-915b59919b88',
  stageRequestId: requestId('5'), rollbackRequestId: requestId('6'),
  authorization: { ...source, preview: staged, liveBaseline, liveBaselineCommit: 'f'.repeat(40), liveBaselineVersion: '0.2.2063' },
};
const origins = ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'];
const report = { commit, version: appVersion, origins, live: published };
const outcome = { ...report, live: receiptId(published) };
const evidence = { repositoryId: 3, runId: source.runId, artifactId: source.artifactId, commit,
  archiveSha256: zipSha256, inputsManifestSha256, branch: 'main', attempt: 1, allRequiredJobsPassed: true,
  terminalSuccess: true, workflowPath: '.gitea/workflows/ci.yml' };
const stageRow = { status: 'verified', requestId: review.stageRequestId, action: 'stage-preview',
  commit, version: appVersion, preview: receiptId(staged) };
const restoredRow = { status: 'verified', requestId: review.rollbackRequestId, action: 'restore-baseline',
  commit: approval.baselineCommit, version: approval.baselineVersion, preview: receiptId(restored) };
const stageProof = { preview: staged, verifiedCommit: commit, version: appVersion, zipSha256 };
const intent = (channel, previous, { version, message }) => ({ channel, previous, version, message });
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const writeJson = (filename, record) => writeFile(filename, JSON.stringify(record), { flag: 'wx' });

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'photo production host fixture ')));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    assert.ok(basename(root).startsWith('photo production host fixture '));
    await rm(root, { force: true, recursive: true });
  });
  const store = join(root, review.stageRequestId);
  await mkdir(store);
  const existing = {
    'approval.json': approval,
    'stage-verified.json': stageProof,
    'stage-intent.json': intent(previewChannel, previewBaseline, staged),
    'rollback-intent.json': intent(previewChannel, staged, restored),
  };
  await Promise.all(Object.entries(existing).map(([name, value]) => writeJson(join(store, name), value)));
  const calls = [];
  const journal = { stage: stageRow, restored: { receipt: restoredRow, evidence, rollbackOf: review.stageRequestId } };
  const launcher = { report };
  const options = {
    storeRoot: root,
    readVerifiedStage(id) { return id === journal.stage.requestId ? journal.stage : null; },
    latestVerifiedRequest() { return journal.restored; },
    async runGuardedProduction(command) {
      calls.push(command);
      assert.equal(command.store, store);
      if (command.action === 'promote') {
        assert.deepEqual(await readJson(command.authorizationPath), review.authorization);
        assert.deepEqual(await readJson(join(store, 'production-execution.json')), review);
        if (launcher.failBeforeIntent) throw new Error('fixture private error details');
        await writeJson(join(store, 'production-authorization.json'), review.authorization);
        await writeJson(join(store, 'production-version.json'), { commit, zipSha256, inputsManifestSha256, version: published.version });
        await writeJson(join(store, 'production-intent.json'), intent(liveChannel, liveBaseline, published));
        if (launcher.loseReply) throw new Error('fixture private error details');
      } else {
        assert.equal(command.action, 'verify-promotion');
        assert.equal(command.authorizationPath, undefined);
      }
      return launcher.report;
    },
  };
  return { root, store, calls, journal, launcher, options, adapter: await createPhotoProductionHostAdapters(options) };
}

test('calls the guarded launcher with the exact rehearsal and authorization', async t => {
  const { adapter, store, calls } = await fixture(t);
  assert.deepEqual(await adapter.applyPromotion(review), outcome);
  assert.deepEqual(await adapter.verifyPromotion(review), outcome);
  await assert.rejects(adapter.applyPromotion(review), /already armed/);
  assert.deepEqual(calls, [
    { action: 'promote', store, authorizationPath: join(store, 'production-execution-authorization.json') },
    { action: 'verify-promotion', store },
  ]);
});

test('a lost promotion reply is reconciled without applying again, including after reopening', async t => {
  const { adapter, launcher, options, calls } = await fixture(t);
  launcher.loseReply = true;
  await assert.rejects(adapter.applyPromotion(review), {
    message: 'The guarded Photo production launcher could not confirm the requested result',
  });
  const reopened = await createPhotoProductionHostAdapters(options);
  await assert.rejects(reopened.applyPromotion(review), /already armed/);
  assert.deepEqual(await reopened.verifyPromotion(review), outcome);
  assert.deepEqual(calls.map(({ action }) => action), ['promote', 'verify-promotion']);
});

test('an uncertain launch without a provider intent remains fenced', async t => {
  const { adapter, launcher, options, calls } = await fixture(t);
  launcher.failBeforeIntent = true;
  await assert.rejects(adapter.applyPromotion(review), /guarded Photo production launcher/);
  const reopened = await createPhotoProductionHostAdapters(options);
  await assert.rejects(reopened.applyPromotion(review), /already armed/);
  await assert.rejects(reopened.verifyPromotion(review), /evidence is unavailable/);
  assert.deepEqual(calls.map(({ action }) => action), ['promote']);
});

test('rejects invalid IDs, authorization, and rehearsal lineage before launch', async t => {
  const { adapter, journal, store, calls } = await fixture(t);
  for (const input of [
    { ...review, stageRequestId: '../other-store' },
    { ...review, rollbackRequestId: review.stageRequestId },
    { ...review, rollbackRequestId: requestId('7') },
    { ...review, authorization: { ...review.authorization, artifactId: 24 } },
    { ...review, authorization: { ...review.authorization, preview: { ...staged, version: version('7') } } },
    { ...review, authorization: { ...review.authorization, liveBaseline: { ...liveBaseline, version: version('7') } } },
  ]) await assert.rejects(adapter.applyPromotion(input));
  journal.restored = { ...journal.restored, rollbackOf: requestId('7') };
  await assert.rejects(adapter.applyPromotion(review), /verified stage or rollback/);
  journal.restored = { ...journal.restored, rollbackOf: review.stageRequestId };
  await writeFile(join(store, 'rollback-intent.json'), JSON.stringify(intent(previewChannel, previewBaseline, restored)));
  await assert.rejects(adapter.applyPromotion(review), /protected release intent/);
  assert.deepEqual(calls, []);
});

test('reports only verified readback of the exact claimed live publication', async t => {
  const { adapter, launcher, store, calls } = await fixture(t);
  await adapter.applyPromotion(review);
  for (const result of [
    { ...report, commit: '7'.repeat(40) },
    { ...report, version: '0.3.21' },
    { ...report, origins: [origins[0], origins[0]] },
    { ...report, live: { ...published, name: liveBaseline.name } },
    { ...report, live: { ...published, version: staged.version } },
    { ...report, live: { ...published, message: 'Other publisher' } },
  ]) {
    launcher.report = result;
    await assert.rejects(adapter.verifyPromotion(review), /launcher report differs/);
  }
  const launchCount = calls.length;
  await assert.rejects(adapter.verifyPromotion({ ...review, reviewId: '0ddacc16-1ca7-4861-bb88-6c8bac12f1a7' }),
    /differs from the protected execution/);
  await writeJson(join(store, 'production-rollback-intent.json'), intent(liveChannel, published, liveBaseline));
  await assert.rejects(adapter.verifyPromotion(review), /differs from the protected execution/);
  assert.equal(calls.length, launchCount);
  assert.equal(calls.filter(({ action }) => action === 'promote').length, 1);
});

test('rejects linked rehearsal stores and an existing external production intent', async t => {
  const { adapter, root, store, calls } = await fixture(t);
  const linkedId = requestId('7');
  await symlink(store, join(root, linkedId), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(adapter.applyPromotion({ ...review, stageRequestId: linkedId }), /exact protected Photo rehearsal store/);
  await writeJson(join(store, 'production-intent.json'), intent(liveChannel, liveBaseline, published));
  await assert.rejects(adapter.applyPromotion(review), /already armed/);
  assert.deepEqual(calls, []);
});
