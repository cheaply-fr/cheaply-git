const previewChannel = 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal';
const previewRelease = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const liveRelease = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const commitSha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const appVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const requestId = /^photo-[a-f0-9]{64}$/;
const stagedMessage = /^Cheaply Photo release [a-f0-9]{32}$/;
const rollbackMessage = /^Cheaply Photo rollback [a-f0-9]{32}$/;

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const validPreview = preview => matches(previewRelease, preview?.name) && matches(hostingVersion, preview?.version);
const samePreview = (a, b) => a?.name === b?.name && a?.version === b?.version && a?.message === b?.message;

// Preflight receives the independent approval and the durable journal claim.
export function checkPhotoRehearsalApproval(claim, approval) {
  const { action, evidence, baseline } = claim ?? {};
  const preview = approval?.previewBaseline;
  if (claim?.targetId !== 'photo-preview' || !['stage-preview', 'restore-baseline'].includes(action) ||
      approval?.repositoryId !== 3 || evidence?.repositoryId !== 3 ||
      !positiveInt(approval.runId) || approval.runId !== evidence.runId ||
      !positiveInt(approval.artifactId) || approval.artifactId !== evidence.artifactId ||
      !matches(commitSha, approval.commit) || approval.commit !== evidence.commit ||
      !matches(sha256, approval.zipSha256) || approval.zipSha256 !== evidence.archiveSha256 ||
      !matches(sha256, approval.inputsManifestSha256) || approval.inputsManifestSha256 !== evidence.inputsManifestSha256 ||
      !matches(appVersion, approval.version)) {
    throw new Error('Photo rehearsal approval differs from the release evidence');
  }
  if (!matches(liveRelease, approval.liveRelease) || !matches(hostingVersion, approval.liveVersion) ||
      !validPreview(preview) || typeof preview.message !== 'string' || preview.message.length > 1024 ||
      preview.name !== baseline?.preview?.name || preview.version !== baseline.preview.version ||
      !matches(commitSha, approval.baselineCommit) || approval.baselineCommit !== baseline.commit ||
      !matches(appVersion, approval.baselineVersion) || approval.baselineVersion !== baseline.version) {
    throw new Error('Photo rehearsal approval differs from the pinned baseline');
  }
}

// The protected rehearsal has verified the serving endpoints before returning
// this report. Recheck the approved identities before writing a journal receipt.
export function photoRehearsalOutcome({
  claim, approval, intent, report, stagedReceipt, protectedStageReceipt, now = Date.now,
}) {
  checkPhotoRehearsalApproval(claim, approval);
  if (claim.phase !== 'armed') throw new Error('A Photo rehearsal receipt requires an armed claim');
  const staging = claim.action === 'stage-preview';
  const observed = report?.preview;
  const baseline = approval.previewBaseline;
  const commit = staging ? approval.commit : approval.baselineCommit;
  const version = staging ? approval.version : approval.baselineVersion;
  if (!validPreview(observed) || observed.name === baseline.name ||
      report.verifiedCommit !== commit || report.version !== version) {
    throw new Error('Photo Hosting returned a different release identity');
  }
  const prior = staging ? baseline : protectedStageReceipt?.preview;
  if (intent?.channel !== previewChannel || intent.version !== observed.version || intent.message !== observed.message ||
      !validPreview(prior) || !samePreview(intent.previous, prior)) {
    throw new Error('Photo Hosting readback differs from the protected release intent');
  }
  if (staging) {
    if (observed.version === baseline.version || !matches(stagedMessage, observed.message)) {
      throw new Error('Photo Hosting did not confirm the staged version');
    }
  } else {
    const staged = stagedReceipt?.preview;
    if (!matches(requestId, claim.rollbackOf) || stagedReceipt?.requestId !== claim.rollbackOf ||
        stagedReceipt.action !== 'stage-preview' || stagedReceipt.status !== 'verified' ||
        stagedReceipt.commit !== approval.commit || stagedReceipt.version !== approval.version ||
        !validPreview(staged) || staged.name === baseline.name || staged.version === baseline.version ||
        prior.name !== staged.name || prior.version !== staged.version || !matches(stagedMessage, prior.message) ||
        protectedStageReceipt.verifiedCommit !== approval.commit || protectedStageReceipt.version !== approval.version ||
        protectedStageReceipt.zipSha256 !== approval.zipSha256 ||
        observed.name === staged.name || observed.version !== baseline.version ||
        !matches(rollbackMessage, observed.message)) {
      throw new Error('Photo Hosting did not confirm restoration of the staged preview baseline');
    }
  }
  return {
    status: 'verified', preview: { name: observed.name, version: observed.version }, commit, version,
    verifiedAt: new Date(now()).toISOString(),
  };
}
