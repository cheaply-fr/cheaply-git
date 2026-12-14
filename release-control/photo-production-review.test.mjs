import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeReviewedPhotoProduction, preparePhotoProductionReview } from './photo-production-review.mjs';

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
