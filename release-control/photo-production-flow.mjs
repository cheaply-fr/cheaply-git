import { createPhotoProductionApi, createPhotoProductionCommands } from './photo-production-api.mjs';
import { openPhotoProductionApprovals } from './photo-production-approvals.mjs';
import { createPhotoProductionExecutor } from './photo-production-executor.mjs';
import { photoProductionPublisher, photoProductionReviewer } from './photo-production-review.mjs';
import { createPhotoGithubHybridPublisher } from './photo-github-hybrid.mjs';
import { createPhotoGithubHybridApi } from './photo-github-hybrid-api.mjs';
import { createPdfPreviewRollbackReader } from './pdf-preview-acceptance.mjs';
import { createPdfPreviewHostingReader } from './pdf-preview-hosting-reader.mjs';

const scope = Object.freeze({ repositoryId: 3, targetId: 'photo-preview' });
const browserObservationLifetime = 55_000;

// Compose the same authenticated review and execution flow for either
// publisher. Only the trusted host chooses the publisher and owns its inputs.
export async function createPhotoProductionFlow({ publisher, databasePath, lockDirectory, readObservation,
  verifyOperator, native, github, now = Date.now, backgroundObservation = false } = {}) {
  const selected = photoProductionPublisher(publisher);
  if ([readObservation, verifyOperator, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo production requires a host observation and repository administrator verification');
  }
  let transport = native;
  let readPdfRollback;
  if (selected === 'github-hybrid') {
    readPdfRollback = createPdfPreviewRollbackReader({ directory: github?.pdfReceipts, readConfirmation: github?.readPdfConfirmation,
      readHosting: github?.readPdfHosting ?? (github?.readPdfHostingToken
        ? createPdfPreviewHostingReader({ readToken: github.readPdfHostingToken, now }) : undefined) });
    const api = createPhotoGithubHybridApi({ readToken: github?.readToken, fetchImpl: github?.fetchImpl, now });
    transport = await createPhotoGithubHybridPublisher({
      handoffRoot: github.handoffRoot, readPdfRollbackProof: readPdfRollback, readPublishedHosting: github.readPublishedHosting,
      verifyRecordedPromotion: github.verifyRecordedPromotion,
      recovery: github.recovery,
      dispatchWorkflow: api.dispatchWorkflow, readGithubRun: api.readGithubRun, now,
    });
  }

  async function observe() {
    const pdfRollback = readPdfRollback ? await readPdfRollback() : undefined;
    if (readPdfRollback && !pdfRollback) return undefined;
    const snapshot = await readObservation({ ...scope, publisher: selected, ...(pdfRollback ? { pdfRollback } : {}) });
    if (!snapshot || photoProductionPublisher(snapshot.publisher) !== selected) return undefined;
    return snapshot;
  }

  let browserSnapshot;
  let refreshingBrowserObservation;
  function isFreshBrowserObservation(snapshot) {
    const time = now();
    const observedAt = snapshot?.observedAt;
    const validUntil = snapshot?.validUntil;
    return Number.isSafeInteger(time) && Number.isSafeInteger(observedAt) && observedAt > 0 &&
      observedAt <= time && time - observedAt < browserObservationLifetime &&
      (validUntil === undefined || (Number.isSafeInteger(validUntil) && time < validUntil));
  }

  function refreshBrowserObservation() {
    refreshingBrowserObservation ??= observe().then(snapshot => {
      const observed = structuredClone(snapshot);
      browserSnapshot = isFreshBrowserObservation(observed) ? observed : undefined;
      return browserSnapshot !== undefined;
    }).catch(() => {
      browserSnapshot = undefined;
      return false;
    }).finally(() => { refreshingBrowserObservation = undefined; });
    return refreshingBrowserObservation;
  }

  function readBrowserObservation() {
    if (!isFreshBrowserObservation(browserSnapshot)) browserSnapshot = undefined;
    return browserSnapshot;
  }

  const browserObserve = backgroundObservation === true ? readBrowserObservation : observe;

  const approvals = openPhotoProductionApprovals({ databasePath, now });
  try {
    // Publishing rechecks evidence under the executor's host lock, including
    // when the browser is using a recent background observation.
    const executor = createPhotoProductionExecutor({
      approvals, lockDirectory, publisher: selected, readSnapshot: observe, verifyOperator, now,
      applyPromotion: transport?.applyPromotion, verifyPromotion: transport?.verifyPromotion,
    });
    const commands = Object.freeze({
      ...createPhotoProductionCommands({ readSnapshot: browserObserve, approvals, executions: {
        enqueue: request => approvals.enqueueExecution({ ...request, includeCreated: true }),
      } }),
      async readState({ targetId, actor } = {}) {
        if (targetId !== scope.targetId) throw new Error('Photo production target does not match');
        const reviewer = { ...photoProductionReviewer(actor), repositoryAdmin: true };
        const latestExecution = approvals.readLatestExecution({ actor: reviewer });
        let snapshot;
        try { snapshot = await browserObserve(); } catch { /* The host is temporarily unable to prove readiness. */ }
        return {
          latestExecution,
          reviewCandidate: snapshot ? approvals.reviewableCandidate({ snapshot, actor: reviewer }) : null,
          executionCandidate: snapshot ? approvals.readExecutionCandidate({ actor: reviewer }) : null,
        };
      },
    });
    const production = Object.freeze({
      executionsEnabled: true,
      createRequestHandler({ readSession, resolveActor }) {
        return createPhotoProductionApi({ readSession, resolveActor, commands });
      },
      readState: commands.readState,
    });
    return Object.freeze({ commands, production, tick: executor.tick, close: approvals.close,
      ...(backgroundObservation === true ? { refreshBrowserObservation } : {}) });
  } catch (error) {
    approvals.close();
    throw error;
  }
}
