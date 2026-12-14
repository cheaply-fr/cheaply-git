import { photoStageProof } from './photo-evidence.mjs';
import { createPhotoHostingReader } from './photo-hosting-reader.mjs';
import { readPhotoHostingOverIpv4 } from './photo-hosting-readback.mjs';
import { createPhotoPreviewHostAdapters } from './photo-preview-host-adapters.mjs';
import { createPhotoRehearsalProcess } from './photo-rehearsal-process.mjs';

// Set up the private worker. Only the R730 service owns its keys, credentials
// and schedule. The browser continues to submit a signed-candidate claim.
export async function createPhotoPreviewRuntime({
  host, release, toolchain, platform, readHosting, readHostingToken, readEvidenceToken,
  fetchImpl = readPhotoHostingOverIpv4,
} = {}) {
  const { createTrustedPhotoPublisher, readPhotoPreflightEvidence, checkPhotoPublishingBaseline,
    verifyPhotoPublisherReadiness } = platform ?? {};
  if ([createTrustedPhotoPublisher, readPhotoPreflightEvidence, checkPhotoPublishingBaseline,
    verifyPhotoPublisherReadiness, readHostingToken, readEvidenceToken, fetchImpl]
    .some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo runtime requires the reviewed host and read-only provider adapters');
  }
  const { approval, storeRoot, approvalPath, approvalSha256, receiptPath, receiptSha256,
    verifiedArchivePath, verifiedInputs, liveIdentity } = release;
  const { commit, runId, artifactId, zipSha256, repositoryId } = approval;
  const observeHosting = readHosting ?? createPhotoHostingReader({ readHostingToken, fetchImpl, now: host?.now });
  if (typeof observeHosting !== 'function') throw new TypeError('Expected a Photo Hosting reader');
  const pinned = { ...toolchain, commit, storeRoot, approvalPath, verifiedInputs, readHostingToken, readEvidenceToken };
  const runReviewedRehearsal = await createPhotoRehearsalProcess(pinned);

  return createTrustedPhotoPublisher({
    ...host,
    baseline: { preview: approval.previewBaseline, commit: approval.baselineCommit, version: approval.baselineVersion },
    createAdapters(readers) {
      return createPhotoPreviewHostAdapters({
        ...readers, approval, rehearsal: { storeRoot, approvalPath, approvalSha256 },
        runReviewedRehearsal, now: host?.now,
        async readStageProof() {
          const verified = await verifyPhotoPublisherReadiness({
            commit, repositoryId, runId, verifiedArchivePath, token: await readEvidenceToken(),
            approvedArtifact: { id: artifactId, zipSha256 },
          });
          return photoStageProof(verified, approval);
        },
        readPreflightEvidence(claim) {
          return readPhotoPreflightEvidence({ claim, approvalPath, approvalSha256, receiptPath, receiptSha256 });
        },
        verifyPublishingBaseline(context) {
          return checkPhotoPublishingBaseline({ ...context, liveIdentity, readHosting: observeHosting, fetchImpl, now: host?.now });
        },
      });
    },
  });
}
