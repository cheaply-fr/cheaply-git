import { checkPhotoRehearsalApproval } from './photo-rehearsal-evidence.mjs';
import { photoProductionPublisher } from './photo-production-review.mjs';
import { pdfPreviewRollbackProof } from './pdf-preview-acceptance.mjs';

const targetId = 'photo-preview';
const requestId = /^photo-[a-f0-9]{64}$/;
const previewRelease = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const commitSha = /^[a-f0-9]{40}$/;
const appVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const origins = ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'];
const proofFields = ['repositoryId', 'branch', 'workflowPath', 'attempt', 'terminalSuccess', 'allRequiredJobsPassed',
  'commit', 'runId', 'artifactId', 'archiveSha256', 'inputsManifestSha256'];
const approvalFields = ['repositoryId', 'runId', 'artifactId', 'commit', 'version', 'zipSha256', 'inputsManifestSha256',
  'liveRelease', 'liveVersion', 'baselineCommit', 'baselineVersion'];
const authorityFields = ['fresh', 'active', 'phase', 'pending', 'githubHostingGrant', 'hostHostingGrant',
  'liveRevision', 'liveRelease', 'intentVersion'];

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const pick = (record, fields) => Object.fromEntries(fields.map(field => [field, record[field]]));
const sameVersion = (a, b) => a?.name === b?.name && a?.version === b?.version;
const fullReceipt = value => ({ name: value.name, version: value.version, message: value.message });
const sameReceipt = (a, b) => sameVersion(a, b) && a?.message === b?.message;
const validPreview = value => matches(previewRelease, value?.name) && matches(hostingVersion, value?.version);

// Host-only mapping from independently verified inputs. The caller obtains the
// stage and rollback from protected storage and performs fresh provider, CI,
// IAM and authenticated Maintain reads. The browser never supplies these values.
export function assemblePhotoProductionObservation({
  approval, sourceProof, stageReceipt, restoredRequest, protectedStageReceipt, verifiedRestore,
  hosting, verifiedLive, verifiedPreview, pdfRollback, authority, iam, publisherIdle, observedAt, publisher, now = Date.now,
} = {}) {
  const checkedAt = now();
  const selectedPublisher = photoProductionPublisher(publisher);
  const githubPublishes = selectedPublisher === 'github-hybrid';
  const exclusiveIam = githubPublishes ? iam?.exclusiveGithubPublisherGrant : iam?.exclusiveHostPublisherGrant;
  if (publisherIdle !== true || !Number.isSafeInteger(observedAt) || observedAt > checkedAt ||
      checkedAt - observedAt >= 60_000) {
    throw new Error('Production observation is stale or the Photo publisher is busy');
  }
  const prior = approval?.previewBaseline;
  checkPhotoRehearsalApproval({ targetId, action: 'stage-preview', evidence: sourceProof,
    baseline: { preview: prior, commit: approval?.baselineCommit, version: approval?.baselineVersion } }, approval);
  if (sourceProof.branch !== 'main' || sourceProof.workflowPath !== '.gitea/workflows/ci.yml' ||
      sourceProof.attempt !== 1 || sourceProof.protectedHead !== true ||
      sourceProof.terminalSuccess !== true || sourceProof.allRequiredJobsPassed !== true) {
    throw new Error('Production observation lacks the exact protected Photo run');
  }
  const previewDeadline = Date.parse(hosting?.previewExpiresAt);
  if (!(previewDeadline > checkedAt)) throw new Error('Photo preview has expired');
  let previewEvidence;
  if (githubPublishes && verifiedPreview) {
    if (!sameReceipt(verifiedPreview.preview, prior) || !sameReceipt(hosting.preview, prior) ||
        verifiedPreview.commit !== approval.baselineCommit || verifiedPreview.version !== approval.baselineVersion ||
        verifiedPreview.origin !== 'https://photoeditor-cheaply--r730-photo-rehearsal-rkkwki5x.web.app') {
      throw new Error('Photo hybrid requires the exact served preview baseline');
    }
    previewEvidence = { previewPlan: { verified: true, currentPreview: fullReceipt(prior),
      commit: verifiedPreview.commit, version: verifiedPreview.version } };
  } else {
    const restoredReceipt = restoredRequest?.receipt;
    const staged = protectedStageReceipt?.preview;
    const restored = verifiedRestore?.preview;
    if (proofFields.some(field => restoredRequest?.evidence?.[field] !== sourceProof[field]) ||
        stageReceipt?.status !== 'verified' || stageReceipt.action !== 'stage-preview' ||
        !matches(requestId, stageReceipt.requestId) || restoredRequest.rollbackOf !== stageReceipt.requestId ||
        restoredReceipt?.status !== 'verified' || restoredReceipt.action !== 'restore-baseline' ||
        !matches(requestId, restoredReceipt.requestId) || restoredReceipt.requestId === stageReceipt.requestId ||
        !validPreview(staged) || !validPreview(restored) || staged.name === prior.name || staged.version === prior.version ||
        restored.name === prior.name || restored.name === staged.name || restored.version !== prior.version ||
        !matches(/^Cheaply Photo release [a-f0-9]{32}$/, staged.message) ||
        !matches(/^Cheaply Photo rollback [a-f0-9]{32}$/, restored.message) ||
        !sameVersion(stageReceipt.preview, staged) || !sameVersion(restoredReceipt.preview, restored) ||
        !sameReceipt(hosting.preview, restored) || stageReceipt.commit !== approval.commit || stageReceipt.version !== approval.version ||
        protectedStageReceipt.verifiedCommit !== approval.commit || protectedStageReceipt.version !== approval.version ||
        protectedStageReceipt.zipSha256 !== approval.zipSha256 || restoredReceipt.commit !== approval.baselineCommit ||
        restoredReceipt.version !== approval.baselineVersion || verifiedRestore.verifiedCommit !== approval.baselineCommit ||
        verifiedRestore.version !== approval.baselineVersion) {
      throw new Error('Production observation lacks the verified Photo stage and current rollback');
    }
    previewEvidence = { rehearsal: { commit: stageReceipt.commit, version: stageReceipt.version,
      zipSha256: protectedStageReceipt.zipSha256, inputsManifestSha256: restoredRequest.evidence.inputsManifestSha256,
      stageRequestId: stageReceipt.requestId, rollbackRequestId: restoredReceipt.requestId,
      rollbackOf: restoredRequest.rollbackOf, verified: true,
      staged: fullReceipt(staged), restored: fullReceipt(restored), currentPreview: fullReceipt(hosting.preview) } };
  }

  const live = hosting.live;
  const authorityTime = Date.parse(authority?.observedAt);
  if (live?.name !== approval.liveRelease || live.version !== approval.liveVersion ||
      typeof live.message !== 'string' || live.message.length > 1024 || !sameReceipt(verifiedLive?.live, live) ||
      !matches(commitSha, verifiedLive.commit) || !matches(appVersion, verifiedLive.version) ||
      !Array.isArray(verifiedLive.origins) || verifiedLive.origins.length !== origins.length ||
      origins.some(origin => !verifiedLive.origins.includes(origin)) ||
      authority?.configured !== true || authority.fresh !== true ||
      !(authorityTime <= checkedAt && checkedAt - authorityTime < 120_000) ||
      authority.active !== (githubPublishes ? 'github' : 'cheaply-git') || authority.phase !== null || authority.pending !== null ||
      authority.githubHostingGrant !== githubPublishes || authority.hostHostingGrant !== !githubPublishes ||
      authority.liveRelease !== live.name || authority.liveRevision !== verifiedLive.commit ||
      !Number.isSafeInteger(authority.intentVersion) || authority.intentVersion < 0 ||
      iam?.project !== 'photoeditor-cheaply' || iam.permission !== 'firebasehosting.sites.update' ||
      iam.githubHostingUpdateGranted !== githubPublishes || iam.cheaplyGitHostingUpdateGranted !== !githubPublishes ||
      exclusiveIam !== true) {
    throw new Error('Production observation lacks the verified live baseline and exclusive Hosting authority');
  }

  const approved = pick(approval, approvalFields);
  return {
    observedAt, validUntil: Math.min(previewDeadline, authorityTime + 120_000),
    publisherIdle, ...(githubPublishes ? { publisher: selectedPublisher, pdfRollback: pdfPreviewRollbackProof(pdfRollback) } : {}),
    approval: { ...approved, previewBaseline: fullReceipt(prior) },
    source: { ...pick(sourceProof, ['repositoryId', 'commit', 'runId', 'artifactId', 'inputsManifestSha256',
      'attempt', 'protectedHead', 'allRequiredJobsPassed']), version: approval.version, zipSha256: sourceProof.archiveSha256 },
    ...previewEvidence,
    live: { receipt: fullReceipt(live), commit: verifiedLive.commit, version: verifiedLive.version, originsVerified: true },
    authority: { ...pick(authority, authorityFields), exclusiveIam },
  };
}
