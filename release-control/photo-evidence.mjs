import { isAbsolute, join } from 'node:path';

const repository = 'cheaply-fr/pixelforge-photo-editor';
const repositoryId = 3;
const workflowPath = '.gitea/workflows/ci.yml';
const sha256 = /^[a-f0-9]{64}$/;
const gitCommit = /^[a-f0-9]{40}$/;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const validDigest = value => typeof value === 'string' && sha256.test(value);

// The receipt reader owns approval, and the caller owns private scratch storage.
// The injected Photo verifier checks protected main, CI, and the downloaded ZIP.
export function createPhotoEvidenceAdapter({ verifyPhotoPublisherEvidence, readApprovedReceipt,
  createScratchDirectory, cleanupScratchDirectory } = {}) {
  if ([verifyPhotoPublisherEvidence, readApprovedReceipt, createScratchDirectory, cleanupScratchDirectory]
    .some(dependency => typeof dependency !== 'function')) {
    throw new TypeError('Photo evidence requires a verifier, approval reader, and private scratch storage');
  }

  return Object.freeze({
    async verify({ target, action, commit, runId, artifactId, archiveSha256, accessToken } = {}) {
      if (action !== 'stage-preview' || target?.id !== 'photo-preview' ||
          target.repository !== repository || target.repositoryId !== repositoryId ||
          target.workflowPath !== workflowPath || (target.protectedBranch ?? 'main') !== 'main' ||
          typeof commit !== 'string' || !gitCommit.test(commit) || !positiveInt(runId) ||
          !positiveInt(artifactId) || !validDigest(archiveSha256) || typeof accessToken !== 'string' || !accessToken) {
        throw new Error('Expected an exact Photo preview request for protected main');
      }

      const approval = await readApprovedReceipt({ repositoryId, runId, artifactId });
      if (!approval || approval.repositoryId !== repositoryId || approval.runId !== runId ||
          approval.artifactId !== artifactId || approval.commit !== commit || approval.zipSha256 !== archiveSha256 ||
          !validDigest(approval.inputsManifestSha256)) {
        throw new Error('The Photo preview request differs from the approved release receipt');
      }
      const { inputsManifestSha256 } = approval;

      const scratch = await createScratchDirectory();
      if (typeof scratch !== 'string' || !isAbsolute(scratch)) {
        throw new Error('Expected a private absolute Photo scratch directory');
      }
      try {
        let verified;
        try {
          verified = await verifyPhotoPublisherEvidence({
            repositoryId, commit, runId, token: accessToken, outputPath: join(scratch, 'site.zip'),
            approvedArtifact: { id: artifactId, zipSha256: archiveSha256 },
          });
        } catch { throw new Error('Photo CI and archive verification failed'); }
        if (!verified || verified.repository !== repository || verified.repositoryId !== repositoryId ||
            verified.runId !== runId || verified.commit !== commit || verified.attempt !== 1 ||
            verified.artifactId !== artifactId || verified.zipSha256 !== archiveSha256 ||
            verified.artifactName !== `site-${commit}-1` || !Array.isArray(verified.shardJobIds) ||
            verified.shardJobIds.length !== 6 || new Set(verified.shardJobIds).size !== 6 ||
            !verified.shardJobIds.every(positiveInt)) {
          throw new Error('Verified Photo evidence differs from the approved release');
        }
        return {
          repositoryId, commit, runId, artifactId, archiveSha256, inputsManifestSha256,
          branch: 'main', workflowPath, attempt: 1, allRequiredJobsPassed: true,
          protectedHead: true, terminalSuccess: true,
        };
      } finally { await cleanupScratchDirectory(scratch); }
    },
  });
}
