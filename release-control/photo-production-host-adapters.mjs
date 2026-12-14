import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { photoRehearsalOutcome } from './photo-rehearsal-evidence.mjs';

const requestIdPattern = /^photo-[a-f0-9]{64}$/;
const reviewIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const appVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const liveChannel = 'sites/photoeditor-cheaply/channels/live';
const liveReleasePattern = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersionPattern = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const liveMessagePattern = /^Cheaply Photo production release [a-f0-9]{32}$/;
const origins = Object.freeze(['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr']);
const releaseFields = ['name', 'version', 'message'];
const sourceFields = ['repositoryId', 'runId', 'artifactId', 'commit', 'version', 'zipSha256', 'inputsManifestSha256'];
const authorizationFields = [...sourceFields, 'preview', 'liveBaseline', 'liveBaselineCommit', 'liveBaselineVersion'];
const preparationFields = ['commit', 'zipSha256', 'inputsManifestSha256'];
const executionMarker = 'production-execution.json';
const launcherAuthorization = 'production-execution-authorization.json';
const productionAuthorization = 'production-authorization.json';
const productionIntent = 'production-intent.json';
const productionVersion = 'production-version.json';
const productionRollbackIntent = 'production-rollback-intent.json';
const maxBytes = 64 * 1024;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new Error('Protected Photo production storage is unavailable');
  }
}

async function readJson(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxBytes) throw new Error();
    const file = await open(path, 'r');
    try {
      const current = await file.stat();
      if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev ||
          current.size !== info.size) throw new Error();
      const chunks = [];
      for await (const chunk of file.createReadStream({ start: 0, end: maxBytes, autoClose: false })) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== info.size) throw new Error();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally { await file.close(); }
  } catch {
    throw new Error('Protected Photo production evidence is unavailable or invalid');
  }
}

async function record(path, value) {
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + '\n');
      await file.sync();
    } finally { await file.close(); }
  } catch {
    throw new Error('Photo production execution requires a fresh protected authorization');
  }
}

function exactReview(input) {
  if (!exactFields(input, ['reviewId', 'stageRequestId', 'rollbackRequestId', 'authorization']) ||
      !matches(reviewIdPattern, input.reviewId) ||
      !matches(requestIdPattern, input.stageRequestId) || !matches(requestIdPattern, input.rollbackRequestId) ||
      input.stageRequestId === input.rollbackRequestId) {
    throw new Error('Photo production requires the exact protected review and rehearsal request IDs');
  }
  const { authorization } = input;
  const { liveBaseline, preview } = authorization ?? {};
  if (!exactFields(authorization, authorizationFields) || authorization.repositoryId !== 3 ||
      !exactFields(preview, releaseFields) || !exactFields(liveBaseline, releaseFields) ||
      !matches(liveReleasePattern, liveBaseline.name) || !matches(hostingVersionPattern, liveBaseline.version) ||
      typeof liveBaseline.message !== 'string' || liveBaseline.message.length > 1024 ||
      !matches(commitPattern, authorization.liveBaselineCommit) || !matches(appVersionPattern, authorization.liveBaselineVersion)) {
    throw new Error('Photo production requires an exact protected authorization');
  }
  return structuredClone(input);
}

function isJournalReceipt(receipt, requestId, action) {
  return receipt?.requestId === requestId && receipt.action === action && receipt.status === 'verified';
}

function matchesOutcome(receipt, outcome) {
  return receipt.commit === outcome.commit && receipt.version === outcome.version &&
    isDeepStrictEqual(receipt.preview, outcome.preview);
}

// The injected launcher must be Invoke-PhotoProductionPublisher or its
// reviewed adapter, with the existing Maintain and exclusive IAM guards.
// The executor already holds the common publisher lock and a durable claim.
export async function createPhotoProductionHostAdapters({
  storeRoot, readVerifiedStage, latestVerifiedRequest, runGuardedProduction, now = Date.now,
} = {}) {
  if (typeof storeRoot !== 'string' || !isAbsolute(storeRoot) ||
      [readVerifiedStage, latestVerifiedRequest, runGuardedProduction, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo production host requires a protected store, journal readers, and guarded launcher');
  }
  if (!(await lstat(storeRoot)).isDirectory()) throw new Error('Expected the protected Photo release directory');
  const root = await realpath(storeRoot);

  async function rehearsal(input) {
    const request = exactReview(input);
    const { authorization, stageRequestId, rollbackRequestId } = request;
    const store = join(root, stageRequestId);
    if (!(await lstat(store)).isDirectory() || relative(root, await realpath(store)) !== stageRequestId) {
      throw new Error('Expected the exact protected Photo rehearsal store');
    }

    const [stage, restored, approval, stageIntent, protectedStageReceipt, rollbackIntent] = await Promise.all([
      readVerifiedStage(stageRequestId),
      latestVerifiedRequest(),
      readJson(join(store, 'approval.json')),
      readJson(join(store, 'stage-intent.json')),
      readJson(join(store, 'stage-verified.json')),
      readJson(join(store, 'rollback-intent.json')),
    ]);
    const rollback = restored?.receipt;
    if (!isJournalReceipt(stage, stageRequestId, 'stage-preview') ||
        !isJournalReceipt(rollback, rollbackRequestId, 'restore-baseline') || restored.rollbackOf !== stageRequestId ||
        sourceFields.some(key => authorization[key] !== approval?.[key]) ||
        !isDeepStrictEqual(authorization.preview, protectedStageReceipt?.preview) ||
        authorization.liveBaseline.name !== approval.liveRelease || authorization.liveBaseline.version !== approval.liveVersion ||
        protectedStageReceipt.zipSha256 !== authorization.zipSha256) {
      throw new Error('Photo production approval differs from the verified stage or rollback');
    }
    const claim = { targetId: 'photo-preview', phase: 'armed', evidence: restored.evidence,
      baseline: { preview: approval.previewBaseline, commit: approval.baselineCommit, version: approval.baselineVersion } };
    const staged = photoRehearsalOutcome({ claim: { ...claim, action: 'stage-preview' }, approval, intent: stageIntent,
      report: protectedStageReceipt, now });
    const rolledBack = photoRehearsalOutcome({
      claim: { ...claim, action: 'restore-baseline', rollbackOf: stageRequestId },
      approval, intent: rollbackIntent, stagedReceipt: stage, protectedStageReceipt, now,
      report: { preview: { ...rollback.preview, message: rollbackIntent.message },
        verifiedCommit: rollback.commit, version: rollback.version },
    });
    if (!matchesOutcome(stage, staged) || !matchesOutcome(rollback, rolledBack)) {
      throw new Error('Photo production approval differs from the verified stage or rollback');
    }
    return { store, request };
  }

  async function protectedPublication({ store, request }) {
    const [execution, submitted, accepted, prepared, intent] = await Promise.all([
      readJson(join(store, executionMarker)),
      readJson(join(store, launcherAuthorization)),
      readJson(join(store, productionAuthorization)),
      readJson(join(store, productionVersion)),
      readJson(join(store, productionIntent)),
    ]);
    const { authorization } = request;
    if (!isDeepStrictEqual(execution, request) || !isDeepStrictEqual(submitted, authorization) ||
        !isDeepStrictEqual(accepted, authorization) || !exactFields(prepared, [...preparationFields, 'version']) ||
        preparationFields.some(field => prepared[field] !== authorization[field]) ||
        !matches(hostingVersionPattern, prepared.version) || prepared.version === authorization.preview.version ||
        prepared.version === authorization.liveBaseline.version ||
        !exactFields(intent, ['channel', 'previous', 'message', 'version']) || intent.channel !== liveChannel ||
        intent.version !== prepared.version || !matches(liveMessagePattern, intent.message) ||
        !isDeepStrictEqual(intent.previous, authorization.liveBaseline) ||
        await exists(join(store, productionRollbackIntent))) {
      throw new Error('Photo production readback differs from the protected execution');
    }
    return intent;
  }

  function verifyReport(context, report, intent) {
    const { authorization } = context.request;
    const live = report?.live;
    if (report?.commit !== authorization.commit || report.version !== authorization.version ||
        !Array.isArray(report.origins) || report.origins.length !== origins.length ||
        !origins.every(origin => report.origins.includes(origin)) ||
        !matches(liveReleasePattern, live?.name) || live.name === authorization.liveBaseline.name ||
        live.version !== intent.version || live.message !== intent.message) {
      throw new Error('Photo production launcher report differs from the protected release');
    }
    return { commit: report.commit, version: report.version, origins: [...origins],
      live: { name: live.name, version: live.version } };
  }

  async function launch(action, store, authorizationPath) {
    try {
      return await runGuardedProduction({ action, store, ...(authorizationPath ? { authorizationPath } : {}) });
    } catch { throw new Error('The guarded Photo production launcher could not confirm the requested result'); }
  }

  return Object.freeze({
    async applyPromotion(input) {
      const context = await rehearsal(input);
      const { store, request } = context;
      const previous = [executionMarker, launcherAuthorization, productionAuthorization,
        productionVersion, productionIntent, productionRollbackIntent];
      if ((await Promise.all(previous.map(file => exists(join(store, file))))).some(Boolean)) {
        throw new Error('Photo production is already armed. Verify the original execution.');
      }
      // Reserve before invoking the launcher. Any uncertain launch is
      // reconciled through readback alone, including after a host restart.
      await record(join(store, executionMarker), request);
      const authorizationPath = join(store, launcherAuthorization);
      await record(authorizationPath, request.authorization);
      const report = await launch('promote', store, authorizationPath);
      return verifyReport(context, report, await protectedPublication(context));
    },
    async verifyPromotion(input) {
      const context = await rehearsal(input);
      const prior = await protectedPublication(context);
      const report = await launch('verify-promotion', context.store);
      const current = await protectedPublication(context);
      if (!isDeepStrictEqual(current, prior)) throw new Error('Photo production changed during guarded verification');
      return verifyReport(context, report, current);
    },
  });
}
