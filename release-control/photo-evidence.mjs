import { isAbsolute, join } from 'node:path';

const repository = 'cheaply-fr/pixelforge-photo-editor';
const repositoryId = 3;
const workflowPath = '.gitea/workflows/ci.yml';
const sha256 = /^[a-f0-9]{64}$/;
const gitCommit = /^[a-f0-9]{40}$/;
const evidenceCredential = /^[a-zA-Z0-9._~-]{20,8192}$/;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const validDigest = value => typeof value === 'string' && sha256.test(value);

export function photoStageProof(verified, approval) {
  const { commit, runId, artifactId, zipSha256, inputsManifestSha256 } = approval;
  if (!verified || verified.repository !== repository || verified.repositoryId !== repositoryId ||
      verified.runId !== runId || verified.commit !== commit || verified.attempt !== 1 ||
      verified.artifactId !== artifactId || verified.zipSha256 !== zipSha256 ||
      !validDigest(zipSha256) || !validDigest(inputsManifestSha256) ||
      verified.artifactName !== `site-${commit}-1` || !Array.isArray(verified.shardJobIds) ||
      verified.shardJobIds.length !== 6 || new Set(verified.shardJobIds).size !== 6 ||
      !verified.shardJobIds.every(positiveInt)) {
    throw new Error('Verified Photo evidence differs from the approved release');
  }
  return {
    repositoryId, commit, runId, artifactId, archiveSha256: zipSha256, inputsManifestSha256,
    branch: 'main', workflowPath, attempt: 1, allRequiredJobsPassed: true,
    protectedHead: true, terminalSuccess: true,
  };
}

// The trusted publisher worker supplies approval, credentials, and private scratch storage.
// The injected Photo verifier checks protected main, CI, and the downloaded ZIP.
export function createPhotoEvidenceAdapter({ verifyPhotoPublisherEvidence, readApprovedReceipt,
  readEvidenceCredential, createScratchDirectory, cleanupScratchDirectory } = {}) {
  if ([verifyPhotoPublisherEvidence, readApprovedReceipt, readEvidenceCredential,
    createScratchDirectory, cleanupScratchDirectory]
    .some(dependency => typeof dependency !== 'function')) {
    throw new TypeError('Photo evidence requires a verifier, approval reader, credential reader, and private scratch storage');
  }

  return Object.freeze({
    async verify({ target, action, commit, runId, artifactId, archiveSha256 } = {}) {
      if (action !== 'stage-preview' || target?.id !== 'photo-preview' ||
          target.repository !== repository || target.repositoryId !== repositoryId ||
          target.workflowPath !== workflowPath || (target.protectedBranch ?? 'main') !== 'main' ||
          typeof commit !== 'string' || !gitCommit.test(commit) || !positiveInt(runId) ||
          !positiveInt(artifactId) || !validDigest(archiveSha256)) {
        throw new Error('Expected an exact Photo preview request for protected main');
      }

      const approval = await readApprovedReceipt({ repositoryId, runId, artifactId });
      if (!approval || approval.repositoryId !== repositoryId || approval.runId !== runId ||
          approval.artifactId !== artifactId || approval.commit !== commit || approval.zipSha256 !== archiveSha256 ||
          !validDigest(approval.inputsManifestSha256)) {
        throw new Error('The Photo preview request differs from the approved release receipt');
      }
      let token;
      try {
        token = await readEvidenceCredential();
      } catch {
        throw new Error('Photo evidence credential is unavailable');
      }
      if (typeof token !== 'string' || !evidenceCredential.test(token)) {
        throw new Error('Photo evidence credential is unavailable');
      }

      const scratch = await createScratchDirectory();
      if (typeof scratch !== 'string' || !isAbsolute(scratch)) {
        throw new Error('Expected a private absolute Photo scratch directory');
      }
      try {
        let verified;
        try {
          verified = await verifyPhotoPublisherEvidence({
            repositoryId, commit, runId, token, outputPath: join(scratch, 'site.zip'),
            approvedArtifact: { id: artifactId, zipSha256: archiveSha256 },
          });
        } catch { throw new Error('Photo CI and archive verification failed'); }
        return photoStageProof(verified, approval);
      } finally { await cleanupScratchDirectory(scratch); }
    },
  });
}
