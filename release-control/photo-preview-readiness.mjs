import { checkPhotoRehearsalApproval } from './photo-rehearsal-evidence.mjs';

const targetId = 'photo-preview';
const evidenceKeys = ['repositoryId', 'branch', 'workflowPath', 'attempt', 'terminalSuccess',
  'allRequiredJobsPassed', 'commit', 'runId', 'artifactId', 'archiveSha256', 'inputsManifestSha256'];
const noActions = Object.freeze([]);
const unavailable = Object.freeze({ state: Object.freeze({
  ready: false, credentialStatus: 'unavailable', previewStatus: 'unknown', allowedActions: noActions,
}) });

function sameEvidence(expected, candidate) {
  return candidate && evidenceKeys.every(key => candidate[key] === expected[key]);
}

// Host-only. readStageProof confirms private CI and the exact ZIP independently.
// checkBaseline is the verified provider and served-metadata readback, not a write.
export function createPhotoPreviewReadiness({
  approval: pinned, readLatestVerified, readStageProof, checkBaseline, now = Date.now,
} = {}) {
  if ([readLatestVerified, readStageProof, checkBaseline, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo readiness requires protected evidence, journal, and Hosting adapters');
  }
  const approval = structuredClone(pinned);
  const evidence = {
    repositoryId: 3, branch: 'main', workflowPath: '.gitea/workflows/ci.yml', attempt: 1,
    terminalSuccess: true, allRequiredJobsPassed: true,
    commit: approval?.commit, runId: approval?.runId, artifactId: approval?.artifactId,
    archiveSha256: approval?.zipSha256, inputsManifestSha256: approval?.inputsManifestSha256,
  };
  const baseline = {
    preview: approval?.previewBaseline, commit: approval?.baselineCommit, version: approval?.baselineVersion,
  };
  const stage = { targetId, action: 'stage-preview', evidence, baseline, phase: 'prewrite' };
  checkPhotoRehearsalApproval(stage, approval);
  const candidate = Object.freeze({
    commit: evidence.commit, version: approval.version, runId: evidence.runId,
    artifactId: evidence.artifactId, sha256: evidence.archiveSha256,
  });

  async function observe(latest) {
    if (!latest) {
      const source = await readStageProof({ ...candidate });
      if (!sameEvidence(evidence, source) || source.protectedHead !== true) return unavailable;
      await checkBaseline({ claim: structuredClone(stage), approval: structuredClone(approval) });
      return {
        state: { ready: true, credentialStatus: 'connected', previewStatus: 'baseline verified',
          allowedActions: ['stage-preview'], candidate },
        stageProof: { ...evidence, protectedHead: true },
      };
    }

    const { receipt, evidence: historicalEvidence } = latest;
    if (receipt?.status !== 'verified' || !sameEvidence(evidence, historicalEvidence)) return unavailable;
    if (receipt.action === 'restore-baseline') {
      return { state: { ready: false, credentialStatus: 'connected', previewStatus: 'restore verified',
        allowedActions: noActions, candidate } };
    }
    if (receipt.action !== 'stage-preview' || !/^photo-[a-f0-9]{64}$/.test(receipt.requestId) ||
        receipt.commit !== candidate.commit || receipt.version !== candidate.version) return unavailable;
    const claim = { ...stage, action: 'restore-baseline', rollbackOf: receipt.requestId };
    await checkBaseline({
      claim: structuredClone(claim), approval: structuredClone(approval), stagedReceipt: structuredClone(receipt),
    });
    return {
      state: { ready: true, credentialStatus: 'connected', previewStatus: 'stage verified',
        allowedActions: ['restore-baseline'], candidate, rollbackCandidate: candidate },
      rollbackProof: { ...evidence, verifiedPreviewReceipt: true },
    };
  }

  let sampled;
  async function current(fresh = false) {
    try {
      const latest = await readLatestVerified();
      const marker = latest?.receipt?.requestId ?? null;
      const checkedAt = now();
      if (!fresh && sampled?.marker === marker && checkedAt >= sampled.at && checkedAt - sampled.at < 10_000) {
        return sampled.value;
      }
      const value = await observe(latest);
      sampled = { marker, at: checkedAt, value };
      return value;
    } catch { sampled = undefined; return unavailable; }
  }

  return Object.freeze({
    async readState() { return structuredClone(await current()); },
    async verifyEvidence(request) {
      if (request?.targetId !== targetId || !sameEvidence(evidence, request.evidence) ||
          !['stage-preview', 'restore-baseline'].includes(request.action)) return null;
      const snapshot = await current(true);
      if (!snapshot.state.allowedActions.includes(request.action)) return null;
      return structuredClone(request.action === 'stage-preview' ? snapshot.stageProof : snapshot.rollbackProof);
    },
  });
}
