const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;
const COMPONENT = /^[A-Za-z0-9_.-]{1,100}$/;
const WORKER_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class PrivateCiWorkerError extends Error {
  constructor(code) {
    super('Private repository CI worker failed closed.');
    this.name = 'PrivateCiWorkerError';
    this.code = code;
  }
}

function fail(code) { throw new PrivateCiWorkerError(code); }

function validBinding(binding, record) {
  if (!binding || binding.enabled !== true || binding.private !== true ||
      binding.sourceDirection !== 'github-to-cheaply-git' ||
      binding.githubRepositoryId !== record.repositoryId ||
      binding.installationId !== record.installationId ||
      !COMPONENT.test(binding.githubOwner ?? '') || !COMPONENT.test(binding.githubRepositoryName ?? '') ||
      !Number.isSafeInteger(binding.cheaplyGitRepositoryId) || binding.cheaplyGitRepositoryId <= 0 ||
      !COMPONENT.test(binding.cheaplyGitOwner ?? '') || !COMPONENT.test(binding.cheaplyGitRepositoryName ?? '') ||
      !COMPONENT.test(binding.workflowId ?? '') || !/\.ya?ml$/i.test(binding.workflowId) ||
      !REF.test(record.ref) || !SHA.test(record.commitSha)) {
    fail('private_binding_invalid');
  }
}

function validRun(run, expected) {
  if (!run || run.repositoryId !== expected.repositoryId || run.workflowId !== expected.workflowId ||
      run.commitSha?.toLowerCase() !== expected.commitSha.toLowerCase() || run.ref !== expected.ref ||
      !Number.isSafeInteger(run.runId) || run.runId <= 0 ||
      !['requested', 'pending', 'queued', 'in_progress', 'success', 'failure', 'cancelled', 'skipped'].includes(run.status)) {
    fail('workflow_run_binding_invalid');
  }
  return run;
}

function successfulEvidence(evidence, run) {
  if (!evidence || evidence.verified !== true || !Number.isSafeInteger(evidence.artifactId) || evidence.artifactId <= 0 ||
      typeof evidence.artifactDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(evidence.artifactDigest) ||
      evidence.repositoryId !== run.repositoryId || evidence.commitSha?.toLowerCase() !== run.commitSha.toLowerCase() ||
      evidence.runId !== run.runId || !Number.isSafeInteger(run.attempt) || run.attempt <= 0 ||
      evidence.runAttempt !== run.attempt ||
      !Number.isSafeInteger(evidence.runAttempt) || evidence.runAttempt <= 0 ||
      typeof evidence.summary !== 'string' || evidence.summary.length < 1 || evidence.summary.length > 20_000) {
    fail('artifact_evidence_invalid');
  }
  return evidence;
}

/**
 * One-claim worker for private GitHub→Cheaply Git CI. Adapters are injected so
 * credential readers and network clients remain in the trusted host process.
 * A durable dispatch intent is never repeated: ambiguous outcomes are reconciled
 * by listing exact workflow/SHA/ref runs and remain queued if none is visible yet.
 */
export function createPrivateCiWorker({
  workerId,
  store,
  resolveBinding,
  importer,
  checkRuns,
  createActionsClient,
  buildWorkflowInputs,
  verifyArtifact,
  now = () => Date.now(),
}) {
  if (!WORKER_ID.test(workerId ?? '') || !store ||
      typeof resolveBinding !== 'function' || typeof importer?.importExactEventCommit !== 'function' ||
      typeof checkRuns?.start !== 'function' || typeof checkRuns?.complete !== 'function' ||
      typeof createActionsClient !== 'function' || typeof buildWorkflowInputs !== 'function' ||
      typeof verifyArtifact !== 'function' || typeof now !== 'function') {
    throw new TypeError('Private CI worker configuration is invalid.');
  }

  async function finishFailure(record, binding, checkRunId, code, runId = null) {
    const summary = `Cheaply Git validation did not complete successfully (${code}).`;
    await checkRuns.complete({
      installationId: record.installationId,
      repositoryId: record.repositoryId,
      owner: binding.githubOwner,
      repository: binding.githubRepository,
      sha: record.commitSha,
      deliveryId: record.deliveryId,
      checkRunId,
      conclusion: 'failure',
      summary,
    });
    store.complete(record.deliveryId, workerId, { runId: runId === null ? null : String(runId), errorCode: code });
    return Object.freeze({ status: 'failed', deliveryId: record.deliveryId, code, runId });
  }

  return Object.freeze({
    async processNext({ leaseMs = 120_000 } = {}) {
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp <= 0) fail('clock_invalid');
      const record = store.claimNext(workerId, { now: timestamp, leaseMs });
      if (!record) return Object.freeze({ status: 'idle' });

      let binding;
      let checkRunId = record.checkRunId;
      let trackedRunId = record.runId;
      try {
        binding = await resolveBinding(record);
        validBinding(binding, record);

        const checkIdentity = {
          installationId: record.installationId,
          repositoryId: record.repositoryId,
          owner: binding.githubOwner,
          repository: binding.githubRepositoryName,
          sha: record.commitSha,
          deliveryId: record.deliveryId,
        };
        const check = record.checkRunId === null
          ? await checkRuns.start(checkIdentity)
          : { ...checkIdentity, checkRunId: record.checkRunId };
        if (!check || check.repositoryId !== record.repositoryId || check.installationId !== record.installationId ||
            check.sha?.toLowerCase() !== record.commitSha.toLowerCase() || check.deliveryId !== record.deliveryId ||
            !Number.isSafeInteger(check.checkRunId) || check.checkRunId <= 0) fail('check_binding_invalid');
        checkRunId = check.checkRunId;
        store.recordCheckRun(record.deliveryId, workerId, check.checkRunId);

        const source = await importer.importExactEventCommit({ record });
        if (!source || source.repositoryId !== record.repositoryId || source.cheaplyGitRepositoryId !== binding.cheaplyGitRepositoryId ||
            source.commitSha?.toLowerCase() !== record.commitSha.toLowerCase() || !REF.test(source.ref ?? '')) {
          fail('source_import_binding_invalid');
        }

        const actions = await createActionsClient(binding);
        if (!actions || actions.repository?.id !== binding.cheaplyGitRepositoryId ||
            typeof actions.dispatchWorkflow !== 'function' || typeof actions.readWorkflowRun !== 'function' ||
            typeof actions.findWorkflowRuns !== 'function') fail('gitea_client_binding_invalid');

        const expected = Object.freeze({
          repositoryId: binding.cheaplyGitRepositoryId,
          workflowId: binding.workflowId,
          ref: source.ref,
          commitSha: record.commitSha.toLowerCase(),
        });

        let runId = record.runId === null ? null : Number(record.runId);
        if (runId !== null && (!Number.isSafeInteger(runId) || runId <= 0)) fail('persisted_run_id_invalid');
        if (record.dispatchStartedAt === null) {
          store.beginDispatch(record.deliveryId, workerId, now());
          try {
            const dispatched = await actions.dispatchWorkflow({
              repositoryId: binding.cheaplyGitRepositoryId,
              workflowId: binding.workflowId,
              ref: source.ref,
              commitSha: record.commitSha,
              inputs: buildWorkflowInputs({ record, binding, source }),
            });
            if (!dispatched || dispatched.repositoryId !== expected.repositoryId || dispatched.workflowId !== expected.workflowId ||
                dispatched.expectedCommitSha?.toLowerCase() !== expected.commitSha || dispatched.ref !== expected.ref ||
                dispatched.event !== 'workflow_dispatch' || !Number.isSafeInteger(dispatched.runId) || dispatched.runId <= 0) {
              fail('dispatch_identity_invalid');
            }
            runId = dispatched.runId;
          } catch {
            const candidates = await actions.findWorkflowRuns({
              ...expected,
              notBefore: record.createdAt,
            });
            if (!Array.isArray(candidates) || candidates.length > 1) {
              store.release(record.deliveryId, workerId, 'dispatch_ambiguous');
              return Object.freeze({ status: 'uncertain', deliveryId: record.deliveryId, code: 'dispatch_ambiguous' });
            }
            if (candidates.length === 0) {
              store.release(record.deliveryId, workerId, 'dispatch_unconfirmed');
              return Object.freeze({ status: 'uncertain', deliveryId: record.deliveryId, code: 'dispatch_unconfirmed' });
            }
            const candidate = validRun(candidates[0], expected);
            runId = candidate.runId;
          }
          store.recordRunId(record.deliveryId, workerId, runId);
          trackedRunId = String(runId);
        } else if (runId === null) {
          const candidates = await actions.findWorkflowRuns({ ...expected, notBefore: record.dispatchStartedAt });
          if (!Array.isArray(candidates) || candidates.length > 1) {
            store.release(record.deliveryId, workerId, 'dispatch_ambiguous');
            return Object.freeze({ status: 'uncertain', deliveryId: record.deliveryId, code: 'dispatch_ambiguous' });
          }
          if (candidates.length === 0) {
            store.release(record.deliveryId, workerId, 'dispatch_unconfirmed');
            return Object.freeze({ status: 'uncertain', deliveryId: record.deliveryId, code: 'dispatch_unconfirmed' });
          }
          const candidate = validRun(candidates[0], expected);
          runId = candidate.runId;
          store.recordRunId(record.deliveryId, workerId, runId);
          trackedRunId = String(runId);
        }

        const run = validRun(await actions.readWorkflowRun({ ...expected, runId }), expected);
        if (run.runId !== runId) fail('workflow_run_id_mismatch');
        if (['requested', 'pending', 'queued', 'in_progress'].includes(run.status)) {
          store.release(record.deliveryId, workerId, 'workflow_in_progress');
          return Object.freeze({ status: 'running', deliveryId: record.deliveryId, runId });
        }
        if (run.status !== 'success' || run.conclusion !== 'success') {
          return finishFailure(record, binding, check.checkRunId, 'workflow_failed', runId);
        }

        const evidence = successfulEvidence(await verifyArtifact({ record, binding, run, actions }), run);
        await checkRuns.complete({
          installationId: record.installationId,
          repositoryId: record.repositoryId,
          owner: binding.githubOwner,
      repository: binding.githubRepositoryName,
          sha: record.commitSha,
          deliveryId: record.deliveryId,
          checkRunId: check.checkRunId,
          conclusion: 'success',
          summary: evidence.summary,
        });
        store.complete(record.deliveryId, workerId, { runId: String(runId) });
        return Object.freeze({
          status: 'completed', deliveryId: record.deliveryId, runId,
          artifactId: evidence.artifactId, artifactDigest: evidence.artifactDigest,
        });
      } catch (error) {
        const code = error instanceof PrivateCiWorkerError ? error.code : 'worker_operation_failed';
        if (error instanceof PrivateCiWorkerError && checkRunId !== null) {
          try { return await finishFailure(record, binding ?? {}, checkRunId, code, trackedRunId); }
          catch { /* Leave the claim recoverable; never claim an outcome that GitHub has not confirmed. */ }
        }
        try { store.release(record.deliveryId, workerId, code); } catch { /* Lease recovery remains authoritative. */ }
        return Object.freeze({ status: 'retryable', deliveryId: record.deliveryId, code });
      }
    },
  });
}
