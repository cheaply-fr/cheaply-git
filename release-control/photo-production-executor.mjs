import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { photoProductionPublisher, photoProductionReviewer, preparePhotoProductionReview } from './photo-production-review.mjs';
import { withPublisherHostLock } from './publisher-host-lock.mjs';

const scope = Object.freeze({ repositoryId: 3, targetId: 'photo-preview' });
const reviewIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const storeMethods = ['readOpen', 'readQueuedExecution', 'claimOpen', 'closeUnclaimed', 'recordVerified'];
const busy = Object.freeze({ status: 'busy' });

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const uncertain = id => Object.freeze({ reviewId: id, status: 'uncertain' });

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// The operator submits only a recorded review ID and its digest. Any other
// field, including a release payload, is refused instead of reaching the host.
function exactIntent(intent) {
  if (intent === null || typeof intent !== 'object' || Array.isArray(intent) || Object.keys(intent).length !== 2 ||
      !Object.hasOwn(intent, 'reviewId') || !Object.hasOwn(intent, 'digest') ||
      !matches(reviewIdPattern, intent.reviewId) || !matches(digestPattern, intent.digest)) {
    refuse('Photo production execution requires an exact review ID and digest');
  }
  return { reviewId: intent.reviewId, digest: intent.digest };
}

// Provider callbacks receive the durable review ID and authorization only, as
// a frozen copy that cannot change between the apply and readback calls.
function protectedRequest(open) {
  const { id, bound, isolatedRehearsal } = open.record;
  // Keep the original paths for durable reviews written before per-review isolation.
  const requestId = base => isolatedRehearsal === true
    ? 'photo-' + createHash('sha256').update(`github-hybrid:${id}:${base}`).digest('hex') : base;
  return deepFreeze({
    reviewId: id, stageRequestId: requestId(bound.stageRequestId), rollbackRequestId: requestId(bound.rollbackRequestId),
    authorization: structuredClone(open.authorization),
    ...(bound.rehearsalPlan ? { rehearsalPlan: structuredClone(bound.rehearsalPlan) } : {}),
  });
}

// Trusted host adapter for one approved production promotion. Recording an
// approval publishes nothing. The host acts on an exact intent from the current
// approving administrator, rechecks the bound evidence under the publisher
// lock, and claims the approval durably before one reviewed provider call.
// A claimed approval is never applied again. Only read-only readback resolves it.
export function createPhotoProductionExecutor({
  approvals, lockDirectory, readSnapshot, verifyOperator, applyPromotion, verifyPromotion, publisher, now = Date.now,
} = {}) {
  const selectedPublisher = photoProductionPublisher(publisher);
  if (typeof lockDirectory !== 'string' || !isAbsolute(lockDirectory) ||
      storeMethods.some(method => typeof approvals?.[method] !== 'function') ||
      [readSnapshot, verifyOperator, applyPromotion, verifyPromotion, now]
        .some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo production execution requires durable approvals, a publisher lock, and host callbacks');
  }

  function stored(operation) {
    try { return operation(); }
    catch { return refuse('Photo production approvals are unavailable'); }
  }

  // Use only the open approval named by both values. Its stored authorization
  // must still be the evidence bound when the administrator approved it.
  function readApproval({ reviewId, digest }) {
    const open = stored(() => approvals.readOpen());
    if (open?.record?.id !== reviewId || open.digest !== digest || open.record.target !== 'photo-production' ||
        (open.record.bound?.publisher ?? 'cheaply-git') !== selectedPublisher ||
        !Number.isSafeInteger(open.approvedAt) || (open.claimedAt !== null && !Number.isSafeInteger(open.claimedAt)) ||
        !Number.isSafeInteger(open.record.actor?.id) || typeof open.record.actor.name !== 'string' ||
        !isDeepStrictEqual(open.authorization, open.record.bound?.authorization)) {
      refuse('Photo production execution requires the exact open approval');
    }
    return open;
  }

  // Resolves the current approving administrator, or null when the host
  // reports that this administrator's repository access was revoked.
  async function currentOperator(request) {
    let actor;
    try { actor = await verifyOperator(request); }
    catch { refuse('The Photo production operator could not be verified'); }
    const { id, name, repositoryAdmin } = actor ?? {};
    const approver = id === request.approvedBy.id && name === request.approvedBy.name;
    if (approver && repositoryAdmin === false) return null;
    try {
      if (approver) return { ...photoProductionReviewer({ id, name, repositoryAdmin }), repositoryAdmin };
    } catch { /* refused below */ }
    return refuse('Photo production promotion requires the current approving administrator');
  }

  // The durable approval already accepted this evidence, so the expired browser
  // review lifetime does not apply. The host observes it again under the lock.
  async function currentEvidence(operator, lockedAt) {
    try {
      const snapshot = await readSnapshot(scope);
      if (snapshot?.observedAt >= lockedAt) {
        return preparePhotoProductionReview({ snapshot, actor: operator, now }).record.bound;
      }
    } catch { /* refused below without host details */ }
    return refuse('Current Photo production evidence could not be verified');
  }

  function close(reviewId, reason) {
    stored(() => approvals.closeUnclaimed(reviewId, reason));
    return Object.freeze({ reviewId, status: 'closed-before-publish', reason });
  }

  // Record only verified public Hosting readback. Anything else leaves the
  // claimed approval uncertain for another read-only reconciliation.
  async function readback(open, request = protectedRequest(open)) {
    try {
      const observed = await verifyPromotion(request);
      if (selectedPublisher === 'github-hybrid' && request.rehearsalPlan && observed?.status === 'failed-before-stage') {
        const evidence = await currentEvidence({ ...open.record.actor, repositoryAdmin: true }, now());
        if (isDeepStrictEqual(evidence, open.record.bound)) {
          return deepFreeze(approvals.recordFailedBeforeStage(request.reviewId, observed.githubRunId));
        }
        return uncertain(request.reviewId);
      }
      const verified = approvals.recordVerified(request.reviewId, {
        commit: observed?.commit, version: observed?.version,
        origins: Array.isArray(observed?.origins) ? [...observed.origins] : null,
        live: { name: observed?.live?.name, version: observed?.live?.version },
      });
      if (verified?.reviewId === request.reviewId && verified.status === 'verified') return deepFreeze(verified);
    } catch { /* the claimed approval remains uncertain */ }
    return uncertain(request.reviewId);
  }

  async function publish(open) {
    let request;
    try {
      const claimed = approvals.readOpen();
      if (!Number.isSafeInteger(claimed?.claimedAt) || !isDeepStrictEqual({ ...claimed, claimedAt: null }, open)) {
        return uncertain(open.record.id);
      }
      request = protectedRequest(claimed);
      await applyPromotion(request);
    } catch { return uncertain(open.record.id); }
    return readback(open, request);
  }

  // A rejection means this call claimed nothing and made no provider call.
  // Once a claim may exist, every failure resolves as uncertain instead.
  async function underLock(reviewId, operation) {
    const claim = { held: false };
    try {
      const locked = await withPublisherHostLock(lockDirectory, () => operation(claim));
      return locked.acquired ? locked.result : busy;
    } catch (error) {
      if (claim.held) return uncertain(reviewId);
      throw error instanceof Refusal ? error
        : new Error('Photo production execution stopped before claiming the approval');
    }
  }

  const executor = {
    async promote(intent) {
      const request = exactIntent(intent);
      return underLock(request.reviewId, async claim => {
        const lockedAt = now();
        const open = readApproval(request);
        if (open.claimedAt !== null) {
          claim.held = true;
          return uncertain(request.reviewId);
        }
        const queued = stored(() => approvals.readQueuedExecution());
        if (queued?.reviewId !== request.reviewId || queued.digest !== request.digest || queued.claimed !== false) {
          refuse('Photo production requires an explicit publish request');
        }
        const operatorRequest = deepFreeze({
          ...request, approvedBy: { id: open.record.actor.id, name: open.record.actor.name },
        });
        const operator = await currentOperator(operatorRequest);
        if (!operator) return close(request.reviewId, 'operator-access-revoked');
        if (!isDeepStrictEqual(await currentEvidence(operator, lockedAt), open.record.bound)) {
          return close(request.reviewId, 'evidence-changed');
        }
        if (!await currentOperator(operatorRequest)) return close(request.reviewId, 'operator-access-revoked');
        if (!isDeepStrictEqual(readApproval(request), open)) {
          refuse('The Photo production approval changed before it was claimed');
        }
        let won;
        try { won = approvals.claimOpen(request.reviewId); }
        catch {
          claim.held = true;
          return uncertain(request.reviewId);
        }
        if (won !== true) refuse('The Photo production approval changed before it was claimed');
        claim.held = true;
        return publish(open);
      });
    },

    // Read-only recovery for the same claimed approval. It never applies.
    async reconcile(intent) {
      const request = exactIntent(intent);
      return underLock(request.reviewId, async claim => {
        const open = readApproval(request);
        if (open.claimedAt === null) refuse('Only a claimed Photo production approval can be reconciled');
        claim.held = true;
        return readback(open);
      });
    },

    // Called by the protected host scheduler. Once a request may have been
    // applied, the worker can only verify that same operation.
    async tick() {
      const queued = stored(() => approvals.readQueuedExecution());
      if (!queued) return null;
      const { reviewId, digest, claimed } = queued;
      return claimed ? executor.reconcile({ reviewId, digest }) : executor.promote({ reviewId, digest });
    },
  };
  return Object.freeze(executor);
}
