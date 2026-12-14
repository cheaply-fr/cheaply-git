import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { authorizeReviewedPhotoProduction, preparePhotoProductionReview } from './photo-production-review.mjs';
import { openPhotoProductionApprovals } from './photo-production-approvals.mjs';

const now = () => Date.parse('2026-12-14T01:00:00.000Z');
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
const snapshot = {
  observedAt: now(), publisherIdle: true,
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

test('review exposes exact approval facts and only the host receives the promote.py authorization', () => {
  const { record, review } = preparePhotoProductionReview({ snapshot, actor, now });
  assert.equal(review.sha256, source.zipSha256);
  assert.equal(review.commit, source.commit);
  assert.equal(review.previewRestoredRelease, restore.name);
  assert.equal(review.liveCommit, liveCommit);
  assert.equal(review.authorization, undefined);
  assert.equal(review.actor, undefined);
  const accepted = authorizeReviewedPhotoProduction({
    record, digest: review.digest, actor,
    snapshot: { ...snapshot, observedAt: now() + 3000 }, now: () => now() + 3000,
  });
  assert.equal(accepted.reviewId, review.id);
  assert.deepEqual(accepted.approvedBy, { id: actor.id, name: actor.name });
  assert.deepEqual(accepted.authorization, {
    ...source, preview, liveBaseline, liveBaselineCommit: liveCommit, liveBaselineVersion: '0.2.2064',
  });
});

test('a stale observation, changed CI, unverified restore, or pending authority exposes no review', () => {
  for (const invalid of [
    { observedAt: now() - 60000 }, { publisherIdle: false },
    { source: { ...snapshot.source, commit: liveCommit } }, { source: { ...snapshot.source, protectedHead: false } },
    { rehearsal: { ...snapshot.rehearsal, verified: false } },
    { rehearsal: { ...snapshot.rehearsal, rollbackOf: snapshot.rehearsal.rollbackRequestId } },
    { rehearsal: { ...snapshot.rehearsal, currentPreview: preview } },
    { live: { ...snapshot.live, originsVerified: false } },
    { authority: { ...snapshot.authority, phase: 'applying' } },
    { authority: { ...snapshot.authority, pending: 'github' } },
    { authority: { ...snapshot.authority, githubHostingGrant: true } },
  ]) {
    assert.throws(() => preparePhotoProductionReview({ snapshot: { ...snapshot, ...invalid }, actor, now }));
  }
});

test('approval binds the same authenticated operator, immutable review, and current evidence', () => {
  const { record, review } = preparePhotoProductionReview({ snapshot, actor, now });
  const request = { record, digest: review.digest, actor, snapshot, now };
  for (const invalid of [
    { digest: '5'.repeat(64) }, { actor: { ...actor, id: 9 } },
    { actor: { ...actor, repositoryAdmin: false } }, { now: () => review.expiresAt },
    { record: { ...record, expiresAt: record.expiresAt + 1 } }, { record: { ...record, id: 'alternate' } },
    { snapshot: { ...snapshot, authority: { ...snapshot.authority, intentVersion: 5 } } },
    { snapshot: { ...snapshot, live: { ...snapshot.live, receipt: { ...liveBaseline, message: 'replaced' } } } },
    { snapshot: { ...snapshot, approval: { ...snapshot.approval, inputsManifestSha256: 'x'.repeat(64) } } },
  ]) {
    assert.throws(() => authorizeReviewedPhotoProduction({ ...request, ...invalid }));
  }
});

async function approvalsFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'photo-production-approvals-'));
  const databasePath = join(directory, 'production-approvals.sqlite');
  const clients = new Set();
  let time = now();
  t.after(async () => {
    for (const client of clients) client.close();
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  });
  return {
    databasePath,
    open() {
      const client = openPhotoProductionApprovals({ databasePath, now: () => time });
      clients.add(client);
      return client;
    },
    close(client) { client.close(); clients.delete(client); },
    advance(ms) { time += ms; },
  };
}

test('availability projects only the reviewable artifact without recording a review', async t => {
  const fixture = await approvalsFixture(t);
  const approvals = fixture.open();
  assert.deepEqual(approvals.reviewableCandidate({ snapshot, actor }), {
    version: source.version, commit: source.commit, runId: source.runId,
    artifactId: source.artifactId, sha256: source.zipSha256,
  });
  assert.equal(approvals.reviewableCandidate({ snapshot, actor: { ...actor, repositoryAdmin: false } }), null);
  assert.equal(approvals.reviewableCandidate({
    snapshot: { ...snapshot, authority: { ...snapshot.authority, githubHostingGrant: true } }, actor,
  }), null);
  const audit = new DatabaseSync(fixture.databasePath, { readOnly: true });
  try { assert.equal(audit.prepare('SELECT count(*) AS count FROM photo_production_reviews').get().count, 0); }
  finally { audit.close(); }
  const review = approvals.issue({ snapshot, actor });
  approvals.approve({ reviewId: review.id, digest: review.digest, snapshot, actor });
  assert.equal(approvals.reviewableCandidate({ snapshot, actor }), null);
});

test('approval and full evidence survive reopen, and a late lost-response retry returns the original receipt', async t => {
  const fixture = await approvalsFixture(t);
  let approvals = fixture.open();
  const review = approvals.issue({ snapshot, actor });
  const request = { reviewId: review.id, digest: review.digest, actor };
  const recorded = approvals.approve({ ...request, snapshot });
  assert.deepEqual(recorded, { reviewId: review.id, status: 'approved', approvedAt: now() });
  const original = approvals.readOpen();
  assert.equal(original.record.bound.rollbackRequestId, snapshot.rehearsal.rollbackRequestId);
  assert.equal(original.record.bound.authorityVersion, snapshot.authority.intentVersion);
  assert.equal(original.authorization.zipSha256, review.sha256);
  fixture.close(approvals);
  fixture.advance(10 * 60 * 1000);
  approvals = fixture.open();
  assert.deepEqual(approvals.approve(request), recorded);
  assert.deepEqual(approvals.readOpen(), original);
  assert.throws(() => approvals.approve({ ...request, actor: { ...actor, id: actor.id + 1 } }), /approver/);
  assert.throws(() => approvals.approve({ ...request, actor: { ...actor, repositoryAdmin: false } }), /administrator/);
  assert.throws(() => approvals.approve({ ...request, digest: 'd'.repeat(64) }), /approver/);
});

test('separate connections cannot approve two reviews concurrently and only exact live readback closes the first', async t => {
  const fixture = await approvalsFixture(t);
  const first = fixture.open();
  const second = fixture.open();
  const a = first.issue({ snapshot, actor });
  const b = second.issue({ snapshot, actor });
  const authorize = review => ({ reviewId: review.id, digest: review.digest, actor, snapshot });
  first.approve(authorize(a));
  assert.throws(() => second.approve(authorize(b)), /already open/);
  assert.throws(() => second.issue({ snapshot, actor }), /already open/);
  assert.equal(first.claimOpen(a.id), false);
  first.enqueueExecution({ reviewId: a.id, digest: a.digest, actor });
  assert.equal(first.claimOpen(a.id), true);
  assert.equal(second.claimOpen(a.id), false);
  assert.equal(second.readOpen().claimedAt, now());
  assert.throws(() => second.closeUnclaimed(a.id, 'evidence-changed'), /no longer unclaimed/);
  const observed = {
    live: { name: 'sites/photoeditor-cheaply/channels/live/releases/91', version: version('4') },
    commit: source.commit, version: source.version,
    origins: ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'],
  };
  assert.throws(() => second.recordVerified(a.id, { ...observed, origins: ['https://photoeditor.cheaply.fr'] }),
    /readback differs/);
  assert.throws(() => second.recordVerified(a.id, { ...observed, live: liveBaseline }),
    /readback differs/);
  const verified = second.recordVerified(a.id, observed);
  assert.equal(verified.status, 'verified');
  assert.deepEqual(first.recordVerified(a.id, observed), verified);
  assert.throws(() => first.recordVerified(a.id, { ...observed, live: { ...observed.live, version: version('5') } }),
    /immutable/);
  assert.equal(first.readOpen(), null);
});

test('a superseded approval can close before claim, without losing the original audit receipt', async t => {
  const fixture = await approvalsFixture(t);
  const approvals = fixture.open();
  const review = approvals.issue({ snapshot, actor });
  const request = { reviewId: review.id, digest: review.digest, actor };
  const accepted = approvals.approve({ ...request, snapshot });
  approvals.closeUnclaimed(review.id, 'evidence-changed');
  assert.equal(approvals.readOpen(), null);
  assert.equal(approvals.claimOpen(review.id), false);
  assert.deepEqual(approvals.approve(request), accepted);
  const next = approvals.issue({ snapshot, actor });
  assert.notEqual(next.id, review.id);
});

test('a failed authorization update leaves no partial approval or authorization', async t => {
  const fixture = await approvalsFixture(t);
  const approvals = fixture.open();
  const review = approvals.issue({ snapshot, actor });
  const request = { reviewId: review.id, digest: review.digest, actor, snapshot };
  const failure = new DatabaseSync(fixture.databasePath);
  try {
    failure.exec(`CREATE TRIGGER reject_test_approval BEFORE UPDATE ON photo_production_reviews
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    assert.throws(() => approvals.approve(request), /fixture write failure/);
    assert.equal(approvals.readOpen(), null);
    failure.exec('DROP TRIGGER reject_test_approval');
  } finally { failure.close(); }
  assert.equal(approvals.approve(request).status, 'approved');
  assert.equal(approvals.readOpen().record.id, review.id);
});
