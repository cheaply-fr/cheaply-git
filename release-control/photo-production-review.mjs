import { createHash, randomUUID } from 'node:crypto';
import { pdfPreviewRollbackProof } from './pdf-preview-acceptance.mjs';

const target = 'photo-production';
const reviewLifetime = 5 * 60_000;
const observationLifetime = 60_000;
const commitSha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const account = /^ca-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const requestId = /^photo-[a-f0-9]{64}$/;
const previewRelease = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const liveRelease = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const appVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const sourceFields = ['repositoryId', 'runId', 'artifactId', 'commit', 'version', 'zipSha256', 'inputsManifestSha256'];

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const sameId = (a, b) => a?.name === b?.name && a?.version === b?.version;
const sameReceipt = (a, b) => sameId(a, b) && a?.message === b?.message;

export function photoProductionPublisher(value = 'cheaply-git') {
  if (value !== 'cheaply-git' && value !== 'github-hybrid') throw new Error('Unsupported Photo production publisher');
  return value;
}

export function photoProductionReviewer(actor) {
  if (!positiveInt(actor?.id) || !matches(account, actor.name) || actor.repositoryAdmin !== true) {
    throw new Error('Production approval requires the verified Photo repository administrator');
  }
  return { id: actor.id, name: actor.name };
}

function hostingReceipt(value, allowedRelease) {
  if (!matches(allowedRelease, value?.name) || !matches(hostingVersion, value.version) ||
      typeof value.message !== 'string' || value.message.length > 1024) {
    throw new Error('Production review requires an exact Photo Hosting receipt');
  }
  return { name: value.name, version: value.version, message: value.message };
}

function bindPhotoRehearsal(snapshot, approval, usePlan) {
  const baseline = hostingReceipt(approval.previewBaseline, previewRelease);
  if (usePlan && snapshot.previewPlan) {
    const observed = snapshot.previewPlan;
    if (observed.verified !== true || !sameReceipt(observed.currentPreview, baseline) ||
        observed.commit !== approval.baselineCommit || observed.version !== approval.baselineVersion ||
        !matches(commitSha, observed.commit) || !matches(appVersion, observed.version)) {
      throw new Error('Photo hybrid requires the exact verified preview baseline');
    }
    const identity = JSON.stringify([approval.commit, approval.runId, approval.artifactId, approval.zipSha256, baseline]);
    const allocated = action => `photo-${createHash('sha256').update(`github-hybrid:${action}:${identity}`).digest('hex')}`;
    return { preview: baseline, stageRequestId: allocated('stage'), rollbackRequestId: allocated('restore'),
      rehearsalPlan: { baselineCommit: observed.commit, baselineVersion: observed.version } };
  }
  const { rehearsal } = snapshot;
  const preview = hostingReceipt(rehearsal?.staged, previewRelease);
  const restored = hostingReceipt(rehearsal?.restored, previewRelease);
  if (rehearsal.verified !== true || !matches(requestId, rehearsal.stageRequestId) ||
      !matches(requestId, rehearsal.rollbackRequestId) || rehearsal.rollbackRequestId === rehearsal.stageRequestId ||
      rehearsal.rollbackOf !== rehearsal.stageRequestId || rehearsal.commit !== approval.commit ||
      rehearsal.version !== approval.version || rehearsal.zipSha256 !== approval.zipSha256 ||
      rehearsal.inputsManifestSha256 !== approval.inputsManifestSha256 ||
      preview.name === baseline.name || preview.version === baseline.version ||
      restored.name === preview.name || restored.name === baseline.name || restored.version !== baseline.version ||
      !sameReceipt(restored, rehearsal.currentPreview) ||
      !/^Cheaply Photo release [a-f0-9]{32}$/.test(preview.message) ||
      !/^Cheaply Photo rollback [a-f0-9]{32}$/.test(restored.message)) {
    throw new Error('Photo production requires a verified stage and exact preview rollback');
  }
  return { preview, restored, stageRequestId: rehearsal.stageRequestId, rollbackRequestId: rehearsal.rollbackRequestId };
}

// The host supplies these observations independently of the browser. The
// completed rehearsal is checked with rehearse.verify_completed_rehearsal.
function bindObservedPhoto(snapshot, now) {
  const { approval, source, live, authority, observedAt, validUntil, publisherIdle } = snapshot ?? {};
  const publisher = photoProductionPublisher(snapshot?.publisher);
  const githubPublishes = publisher === 'github-hybrid';
  const pdfRollback = githubPublishes ? pdfPreviewRollbackProof(snapshot.pdfRollback) : undefined;
  if (!Number.isSafeInteger(observedAt) || observedAt > now || now - observedAt >= observationLifetime ||
      (validUntil !== undefined && (!Number.isSafeInteger(validUntil) || now >= validUntil)) ||
      publisherIdle !== true) {
    throw new Error('Photo production requires a fresh observation and an idle publisher');
  }
  if (approval?.repositoryId !== 3 || source?.protectedHead !== true || source.attempt !== 1 ||
      source.allRequiredJobsPassed !== true || !positiveInt(approval.runId) || !positiveInt(approval.artifactId) ||
      !matches(commitSha, approval.commit) || !matches(appVersion, approval.version) ||
      !matches(digest, approval.zipSha256) || !matches(digest, approval.inputsManifestSha256) ||
      sourceFields.some(key => approval[key] !== source[key])) {
    throw new Error('Photo production requires the exact passing protected-main artifact');
  }
  const { preview, ...rehearsal } = bindPhotoRehearsal(snapshot, approval, githubPublishes);
  const liveBaseline = hostingReceipt(live?.receipt, liveRelease);
  if (live.originsVerified !== true || !matches(commitSha, live.commit) || !matches(appVersion, live.version) ||
      liveBaseline.name !== approval.liveRelease || liveBaseline.version !== approval.liveVersion ||
      authority?.fresh !== true || authority.active !== (githubPublishes ? 'github' : 'cheaply-git') || authority.phase !== null ||
      authority.pending !== null || authority.githubHostingGrant !== githubPublishes || authority.hostHostingGrant !== !githubPublishes ||
      authority.exclusiveIam !== true || authority.liveRevision !== live.commit || authority.liveRelease !== liveBaseline.name ||
      !Number.isSafeInteger(authority.intentVersion) || authority.intentVersion < 0) {
    throw new Error('Photo live baseline or exclusive publisher authority could not be verified');
  }
  return {
    authorization: {
      ...Object.fromEntries(sourceFields.map(key => [key, approval[key]])),
      preview, liveBaseline, liveBaselineCommit: live.commit, liveBaselineVersion: live.version,
    },
    ...rehearsal,
    authorityVersion: authority.intentVersion,
    ...(githubPublishes ? { publisher, pdfRollback } : {}),
  };
}

const reviewDigest = record => createHash('sha256').update('cheaply-git/photo-production-review/v1\n')
  .update(JSON.stringify(record)).digest('hex');

function candidateOf({ version, commit, runId, artifactId, zipSha256 }) {
  return { version, commit, runId, artifactId, sha256: zipSha256 };
}

export function readPhotoProductionCandidate({ snapshot, actor, now = Date.now }) {
  photoProductionReviewer(actor);
  return candidateOf(bindObservedPhoto(snapshot, now()).authorization);
}

export function preparePhotoProductionReview({ snapshot, actor, now = Date.now }) {
  const issuedAt = now();
  const record = {
    target, id: randomUUID(), issuedAt, expiresAt: issuedAt + reviewLifetime,
    actor: photoProductionReviewer(actor), bound: bindObservedPhoto(snapshot, issuedAt),
  };
  if (record.bound.rehearsalPlan) record.isolatedRehearsal = true;
  const { authorization, restored, rehearsalPlan } = record.bound;
  return {
    record,
    review: {
      id: record.id, target, digest: reviewDigest(record), expiresAt: record.expiresAt,
      ...candidateOf(authorization),
      liveCommit: authorization.liveBaselineCommit, liveVersion: authorization.liveBaselineVersion,
      ...(rehearsalPlan ? { publisher: 'github-hybrid', previewBaselineRelease: authorization.preview.name }
        : { previewRestoredRelease: restored.name }),
    },
  };
}

// The caller loads record from trusted storage and consumes its ID durably
// under the publisher lock before forwarding the returned host authorization.
export function authorizeReviewedPhotoProduction({ record, digest: submittedDigest, actor, snapshot, now = Date.now }) {
  const approvedBy = photoProductionReviewer(actor);
  const approvedAt = now();
  if (record?.target !== target || !Number.isSafeInteger(record.issuedAt) || record.issuedAt > approvedAt ||
      record.expiresAt !== record.issuedAt + reviewLifetime || approvedAt >= record.expiresAt ||
      record.actor?.id !== approvedBy.id || record.actor.name !== approvedBy.name ||
      !matches(digest, submittedDigest) || submittedDigest !== reviewDigest(record)) {
    throw new Error('Photo production review is expired, changed, or belongs to another approver');
  }
  const current = bindObservedPhoto(snapshot, approvedAt);
  if (JSON.stringify(record.bound) !== JSON.stringify(current)) {
    throw new Error('Photo production evidence changed. Request a fresh review');
  }
  return { reviewId: record.id, approvedBy, approvedAt, authorization: current.authorization };
}
