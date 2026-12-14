import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openPhotoProductionApprovals } from './photo-production-approvals.mjs';
import { createPhotoProductionExecutor } from './photo-production-executor.mjs';

const start = Date.parse('2026-12-14T01:00:00.000Z');
const actor = { id: 8, name: 'ca-12345678-9abc-4def-8123-456789abcdef', repositoryAdmin: true };
const release = id => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${id}`;
const version = character => `sites/photoeditor-cheaply/versions/${character.repeat(16)}`;
const liveBaseline = { name: 'sites/photoeditor-cheaply/channels/live/releases/90', version: version('1'), message: '' };
const liveCommit = 'a'.repeat(40);
const source = {
  repositoryId: 3, runId: 31, artifactId: 23, commit: 'b'.repeat(40), version: '0.3.20',
  zipSha256: 'c'.repeat(64), inputsManifestSha256: 'd'.repeat(64),
};
const preview = { name: release(102), version: version('3'), message: `Cheaply Photo release ${'e'.repeat(32)}` };
const restore = { name: release(103), version: version('2'), message: `Cheaply Photo rollback ${'f'.repeat(32)}` };
const stageRequestId = `photo-${'4'.repeat(64)}`;
const evidence = {
  publisherIdle: true,
  approval: {
    ...source, liveRelease: liveBaseline.name, liveVersion: liveBaseline.version,
    previewBaseline: { ...restore, name: release(101), message: 'prior release' },
  },
  source: { ...source, protectedHead: true, attempt: 1, allRequiredJobsPassed: true },
  rehearsal: {
    ...source, stageRequestId, rollbackRequestId: `photo-${'5'.repeat(64)}`, rollbackOf: stageRequestId,
    staged: preview, restored: restore, currentPreview: restore, verified: true,
  },
  live: { originsVerified: true, receipt: liveBaseline, commit: liveCommit, version: '0.2.2064' },
  authority: {
    fresh: true, active: 'cheaply-git', phase: null, pending: null,
    hostHostingGrant: true, githubHostingGrant: false, exclusiveIam: true,
    liveRevision: liveCommit, liveRelease: liveBaseline.name, intentVersion: 4,
  },
};
const origins = ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'];
const baselineHosting = {
  commit: liveCommit, version: '0.2.2064', origins, live: { name: liveBaseline.name, version: liveBaseline.version },
};
const promotedHosting = {
  commit: source.commit, version: source.version, origins,
  live: { name: 'sites/photoeditor-cheaply/channels/live/releases/91', version: preview.version },
};
const secret = 'fixture-provider-credential';
const refusal = pattern => error => pattern.test(error.message) && !error.message.includes(secret);

// The provider and the public Hosting readback are fixtures. Applying moves
// the fixture live site, and readback reports whatever it currently serves.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'photo-production-executor-'));
  const lockDirectory = join(root, 'publisher-lock');
  await mkdir(lockDirectory);
  const databasePath = join(root, 'production-approvals.sqlite');
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) client.close();
    await rm(root, { force: true, recursive: true });
  });
  let time = start;
  const calls = [];
  const host = {
    hosting: baselineHosting,
    operator: () => actor,
    snapshot: () => ({ ...evidence, observedAt: time }),
    apply() { host.hosting = promotedHosting; },
    readback: () => host.hosting,
  };
  return {
    calls, host, databasePath, lockDirectory,
    now: () => time,
    advance(ms) { time += ms; },
    count: name => calls.filter(([called]) => called === name).length,
    open() {
      const client = openPhotoProductionApprovals({ databasePath, now: () => time });
      clients.add(client);
      return client;
    },
    close(client) { client.close(); clients.delete(client); },
    approve(approvals, { queue = true } = {}) {
      const snapshot = { ...evidence, observedAt: time };
      const review = approvals.issue({ snapshot, actor });
      approvals.approve({ reviewId: review.id, digest: review.digest, actor, snapshot });
      const intent = { reviewId: review.id, digest: review.digest };
      if (queue) approvals.enqueueExecution({ ...intent, actor });
      return intent;
    },
    executor(approvals) {
      return createPhotoProductionExecutor({
        approvals, lockDirectory, now: () => time,
        async verifyOperator(request) { calls.push(['verifyOperator', request]); return host.operator(request); },
        async readSnapshot(scope) { calls.push(['readSnapshot', scope]); return host.snapshot(); },
        async applyPromotion(request) { calls.push(['applyPromotion', request]); return host.apply(request); },
        async verifyPromotion(request) { calls.push(['verifyPromotion', request]); return host.readback(request); },
      });
    },
  };
}

test('the adapter requires the durable store, an absolute lock directory and every host callback', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const callback = () => assert.fail('a host callback ran without an execution intent');
  const valid = {
    approvals, lockDirectory: f.lockDirectory, readSnapshot: callback, verifyOperator: callback,
    applyPromotion: callback, verifyPromotion: callback,
  };
  assert.deepEqual(Object.keys(createPhotoProductionExecutor(valid)), ['promote', 'reconcile', 'tick']);
  for (const invalid of [
    { approvals: undefined }, { approvals: { ...approvals, claimOpen: undefined } },
    { approvals: { ...approvals, recordVerified: 'fixture' } }, { lockDirectory: 'publisher-lock' },
    { lockDirectory: undefined }, { readSnapshot: undefined }, { verifyOperator: {} },
    { applyPromotion: undefined }, { verifyPromotion: null }, { now: 0 },
  ]) {
    assert.throws(() => createPhotoProductionExecutor({ ...valid, ...invalid }), TypeError);
  }
  assert.throws(() => createPhotoProductionExecutor(), TypeError);
  const missing = createPhotoProductionExecutor({ ...valid, lockDirectory: join(f.lockDirectory, 'missing') });
  await assert.rejects(missing.promote({ reviewId: randomUUID(), digest: 'a'.repeat(64) }),
    error => /stopped before claiming/.test(error.message) && !error.message.includes('missing'));
});

test('recording an approval publishes nothing and an exact intent applies its durable authorization once', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals, { queue: false });
  const { authorization } = approvals.readOpen();
  assert.equal(await executor.tick(), null);
  await assert.rejects(executor.promote(intent), /explicit publish request/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.host.hosting, baselineHosting);

  approvals.enqueueExecution({ ...intent, actor });
  assert.deepEqual(await executor.tick(), {
    reviewId: intent.reviewId, status: 'verified', commit: source.commit, version: source.version,
    live: promotedHosting.live,
  });
  assert.deepEqual(f.calls.map(([name]) => name),
    ['verifyOperator', 'readSnapshot', 'verifyOperator', 'applyPromotion', 'verifyPromotion']);
  const [[, operatorRequest], [, scope], [, operatorBeforeClaim], [, applied], [, verifying]] = f.calls;
  assert.deepEqual(operatorRequest, { ...intent, approvedBy: { id: actor.id, name: actor.name } });
  assert.deepEqual(scope, { repositoryId: 3, targetId: 'photo-preview' });
  assert.equal(operatorBeforeClaim, operatorRequest);
  assert.deepEqual(applied, {
    reviewId: intent.reviewId, stageRequestId, rollbackRequestId: evidence.rehearsal.rollbackRequestId, authorization,
  });
  assert.equal(verifying, applied);
  assert.ok(Object.isFrozen(applied) && Object.isFrozen(applied.authorization.liveBaseline));
  assert.equal(approvals.readOpen(), null);
  await assert.rejects(executor.promote(intent), /exact open approval/);
  await assert.rejects(executor.reconcile(intent), /exact open approval/);
  assert.equal(f.count('applyPromotion'), 1);
});

test('malformed or caller-supplied execution payloads are refused before any host callback or claim', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  const { authorization } = approvals.readOpen();
  for (const invalid of [
    undefined, null, [], intent.reviewId, { reviewId: intent.reviewId }, Object.create(intent),
    { ...intent, reviewId: `${intent.reviewId}/../other` }, { ...intent, digest: 'F'.repeat(64) },
    { ...intent, digest: `${intent.digest}0` }, { ...intent, authorization }, { ...intent, actor },
  ]) {
    await assert.rejects(executor.promote(invalid), /exact review ID and digest/);
    await assert.rejects(executor.reconcile(invalid), /exact review ID and digest/);
  }
  for (const other of [{ ...intent, reviewId: randomUUID() }, { ...intent, digest: 'f'.repeat(64) }]) {
    await assert.rejects(executor.promote(other), /exact open approval/);
    await assert.rejects(executor.reconcile(other), /exact open approval/);
  }
  await assert.rejects(executor.reconcile(intent), /Only a claimed/);
  assert.deepEqual(f.calls, []);
  assert.equal(approvals.readOpen().claimedAt, null);
});

test('a durable approval is rechecked under the lock after the browser review lifetime expires', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  f.advance(10 * 60_000);
  for (const observe of [
    () => ({ ...evidence, observedAt: f.now() - 1 }),
    () => ({ ...evidence, observedAt: f.now(), publisherIdle: false }),
    () => ({ ...evidence, observedAt: f.now(), rehearsal: { ...evidence.rehearsal, verified: false } }),
    () => { throw new Error(secret); },
  ]) {
    f.host.snapshot = observe;
    await assert.rejects(executor.promote(intent), refusal(/evidence could not be verified/));
  }
  assert.equal(approvals.readOpen().claimedAt, null);
  assert.equal(f.count('applyPromotion'), 0);
  f.host.snapshot = () => ({ ...evidence, observedAt: f.now() });
  assert.equal((await executor.promote(intent)).status, 'verified');
  assert.equal(f.count('applyPromotion'), 1);
});

test('only the current approving administrator executes, and revoked access closes the approval unclaimed', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  for (const [operator, expected] of [
    [() => null, /current approving administrator/],
    [() => ({ ...actor, id: actor.id + 1 }), /current approving administrator/],
    [() => ({ ...actor, repositoryAdmin: undefined }), /current approving administrator/],
    [() => { throw new Error(secret); }, /could not be verified/],
  ]) {
    f.host.operator = operator;
    await assert.rejects(executor.promote(intent), refusal(expected));
  }
  assert.equal(f.count('readSnapshot'), 0);
  assert.equal(approvals.readOpen().claimedAt, null);
  f.host.operator = () => ({ ...actor, repositoryAdmin: false });
  assert.deepEqual(await executor.promote(intent),
    { reviewId: intent.reviewId, status: 'closed-before-publish', reason: 'operator-access-revoked' });
  assert.equal(approvals.readOpen(), null);
  assert.equal(f.count('applyPromotion'), 0);
});

test('revocation during provider verification prevents a production claim', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const intent = f.approve(approvals);
  f.host.snapshot = () => {
    f.host.operator = () => ({ ...actor, repositoryAdmin: false });
    return { ...evidence, observedAt: f.now() };
  };
  assert.deepEqual(await f.executor(approvals).promote(intent), {
    reviewId: intent.reviewId, status: 'closed-before-publish', reason: 'operator-access-revoked',
  });
  assert.equal(approvals.readOpen(), null);
  assert.equal(f.count('applyPromotion'), 0);
});

test('a changed candidate, live release or authority closes the approval before claim', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const replaced = { runId: 32, artifactId: 24, zipSha256: '9'.repeat(64) };
  for (const changed of [
    {
      approval: { ...evidence.approval, ...replaced }, source: { ...evidence.source, ...replaced },
      rehearsal: { ...evidence.rehearsal, ...replaced },
    },
    { live: { ...evidence.live, receipt: { ...liveBaseline, message: 'replaced outside Cheaply Git' } } },
    { authority: { ...evidence.authority, intentVersion: 5 } },
  ]) {
    const intent = f.approve(approvals);
    f.host.snapshot = () => ({ ...evidence, ...changed, observedAt: f.now() });
    assert.deepEqual(await executor.promote(intent),
      { reviewId: intent.reviewId, status: 'closed-before-publish', reason: 'evidence-changed' });
    assert.equal(approvals.readOpen(), null);
    f.host.snapshot = () => ({ ...evidence, observedAt: f.now() });
  }
  assert.equal(f.count('applyPromotion'), 0);
});

test('an authorization changed outside the approval store is refused without a claim', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  const { authorization } = approvals.readOpen();
  const raw = new DatabaseSync(f.databasePath);
  try {
    raw.prepare('UPDATE photo_production_reviews SET authorization_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...authorization, commit: liveCommit }), intent.reviewId);
  } finally { raw.close(); }
  await assert.rejects(executor.promote(intent), /exact open approval/);
  assert.deepEqual(f.calls, []);
  assert.equal(approvals.readOpen().claimedAt, null);
});

test('an approval claimed outside the host lock during the checks is never applied by this call', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const other = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  f.host.snapshot = () => {
    assert.equal(other.claimOpen(intent.reviewId), true);
    return { ...evidence, observedAt: f.now() };
  };
  await assert.rejects(executor.promote(intent), /changed before it was claimed/);
  assert.deepEqual(await executor.promote(intent), { reviewId: intent.reviewId, status: 'uncertain' });
  assert.equal(f.count('applyPromotion'), 0);
});

test('a failed claim write calls no provider and the durable row decides the next attempt', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  const failure = new DatabaseSync(f.databasePath);
  try {
    failure.exec(`CREATE TRIGGER reject_test_claim BEFORE UPDATE OF claimed_at ON photo_production_reviews
      BEGIN SELECT RAISE(ABORT, 'fixture claim failure'); END`);
    assert.deepEqual(await executor.promote(intent), { reviewId: intent.reviewId, status: 'uncertain' });
    failure.exec('DROP TRIGGER reject_test_claim');
  } finally { failure.close(); }
  assert.equal(f.count('applyPromotion'), 0);
  assert.equal(approvals.readOpen().claimedAt, null);
  assert.equal((await executor.promote(intent)).status, 'verified');
  assert.equal(f.count('applyPromotion'), 1);
});

test('a concurrent duplicate is serialized by the publisher host lock and claims once', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const first = f.open();
  const second = f.open();
  const intent = f.approve(first);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.host.apply = async () => {
    entered.resolve();
    await finish.promise;
    f.host.hosting = promotedHosting;
  };
  const running = f.executor(first).promote(intent);
  const duplicate = f.executor(second);
  await entered.promise;
  try {
    assert.equal(second.readOpen().claimedAt, start);
    assert.deepEqual(await duplicate.promote(intent), { status: 'busy' });
    assert.deepEqual(await duplicate.reconcile(intent), { status: 'busy' });
  } finally { finish.resolve(); }
  assert.equal((await running).status, 'verified');
  await assert.rejects(duplicate.promote(intent), /exact open approval/);
  assert.equal(f.count('verifyOperator'), 2);
  assert.equal(f.count('applyPromotion'), 1);
});

test('a lost provider response stays uncertain across reopen and only read-only readback resolves it', async t => {
  const f = await fixture(t);
  let approvals = f.open();
  const intent = f.approve(approvals);
  const held = { reviewId: intent.reviewId, status: 'uncertain' };
  f.host.apply = () => {
    f.host.hosting = promotedHosting;
    throw new Error(`provider response lost ${secret}`);
  };
  const outcome = await f.executor(approvals).promote(intent);
  assert.deepEqual(outcome, held);
  assert.equal(JSON.stringify(outcome).includes(secret), false);
  assert.equal(approvals.readOpen().claimedAt, start);

  f.close(approvals);
  f.advance(60 * 60_000);
  approvals = f.open();
  const restarted = f.executor(approvals);
  f.calls.length = 0;
  assert.deepEqual(await restarted.promote(intent), held);
  assert.deepEqual(f.calls, []);
  await assert.rejects(restarted.reconcile({ ...intent, digest: 'f'.repeat(64) }), /exact open approval/);
  f.host.readback = () => { throw new Error(secret); };
  assert.deepEqual(await restarted.reconcile(intent), held);
  f.host.readback = () => ({ ...promotedHosting, origins: origins.slice(1) });
  assert.deepEqual(await restarted.reconcile(intent), held);
  f.host.readback = () => f.host.hosting;
  assert.deepEqual(await restarted.reconcile(intent), {
    reviewId: intent.reviewId, status: 'verified', commit: source.commit, version: source.version,
    live: promotedHosting.live,
  });
  assert.deepEqual(f.calls.map(([name]) => name), ['verifyPromotion', 'verifyPromotion', 'verifyPromotion']);
  assert.equal(approvals.readOpen(), null);
  await assert.rejects(restarted.reconcile(intent), /exact open approval/);
});

test('an applied promotion with lagging readback is recorded only by a later exact readback', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  f.host.readback = () => ({ ...f.host.hosting, live: baselineHosting.live });
  assert.deepEqual(await executor.promote(intent), { reviewId: intent.reviewId, status: 'uncertain' });
  f.host.readback = () => f.host.hosting;
  assert.equal((await executor.reconcile(intent)).status, 'verified');
  assert.equal(f.count('applyPromotion'), 1);
});

test('a promotion that never reached the provider stays claimed instead of being applied again', async t => {
  const f = await fixture(t);
  const approvals = f.open();
  const executor = f.executor(approvals);
  const intent = f.approve(approvals);
  const held = { reviewId: intent.reviewId, status: 'uncertain' };
  f.host.apply = () => { throw new Error(`provider unavailable ${secret}`); };
  assert.deepEqual(await executor.promote(intent), held);
  f.host.apply = () => { f.host.hosting = promotedHosting; };
  assert.deepEqual(await executor.reconcile(intent), held);
  assert.deepEqual(await executor.promote(intent), held);
  assert.equal(f.count('applyPromotion'), 1);
  assert.equal(f.host.hosting, baselineHosting);
  assert.equal(Number.isSafeInteger(approvals.readOpen().claimedAt), true);
  assert.throws(() => approvals.closeUnclaimed(intent.reviewId, 'evidence-changed'), /no longer unclaimed/);
});
