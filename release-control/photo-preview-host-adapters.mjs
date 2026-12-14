import { isDeepStrictEqual } from 'node:util';
import { createPhotoPreviewReadiness } from './photo-preview-readiness.mjs';
import { createPhotoRehearsalRunner } from './photo-rehearsal-runner.mjs';

// Compose the reviewed preview workflow on the private publisher host. The
// caller supplies the protected preflight and provider readers. Importing
// this module starts no server or publisher.
export async function createPhotoPreviewHostAdapters({
  approval, rehearsal, runReviewedRehearsal, latestVerifiedRequest, readVerifiedStage,
  readStageProof, readPreflightEvidence, verifyPublishingBaseline, now = Date.now,
} = {}) {
  if ([readPreflightEvidence, verifyPublishingBaseline].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo preview requires protected preflight adapters');
  }
  const pinned = structuredClone(approval);
  const runner = await createPhotoRehearsalRunner({
    ...rehearsal, runReviewedRehearsal, readStageReceipt: readVerifiedStage, now,
  });

  async function preflight(claim) {
    const observed = await readPreflightEvidence(claim);
    if (!isDeepStrictEqual(observed?.approval, pinned)) {
      throw new Error('Photo preview approval changed after evidence verification');
    }
    const historical = claim.action === 'restore-baseline' ? await runner.readProtectedStage(claim) : {};
    await verifyPublishingBaseline({ claim, approval: structuredClone(pinned), ...historical });
  }

  const readiness = createPhotoPreviewReadiness({
    approval: pinned, readLatestVerified: latestVerifiedRequest, readStageProof,
    checkBaseline: ({ claim }) => preflight(claim), now,
  });
  return Object.freeze({
    ...readiness, preflight, applyPreview: runner.applyPreview, reconcile: runner.reconcile,
  });
}
