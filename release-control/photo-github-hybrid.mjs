import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const reviewIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const requestIdPattern = /^photo-[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const appVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const site = 'photoeditor-cheaply';
const liveRelease = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const liveReceiptRelease = /^sites\/photoeditor-cheaply\/(?:channels\/live\/)?releases\/([1-9][0-9]{0,20})$/;
const previewRelease = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const previewMessage = /^Cheaply Photo release [a-f0-9]{32}$/;
const productionMessage = /^Cheaply Photo production release [a-f0-9]{32}$/;
const pdfChannel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const pdfRelease = /^sites\/cheaply-pdf-preview\/channels\/r730-signed\/releases\/[1-9][0-9]{0,20}$/;
const pdfVersion = /^sites\/cheaply-pdf-preview\/versions\/[a-f0-9]{16}$/;
const origins = Object.freeze(['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr']);
const workflow = 'ci-cd.yml';
const githubRuns = 'https://github.com/cheaply-fr/pixelforge-photo-editor/actions/runs/';
const interrupted = new Set(['failure', 'cancelled', 'timed_out']);
const lease = 60 * 60_000;
const maxBytes = 64 * 1024;
const requestFields = ['reviewId', 'stageRequestId', 'rollbackRequestId', 'authorization'];
const rehearsalPlanFields = ['baselineCommit', 'baselineVersion'];
const sourceFields = ['repositoryId', 'runId', 'artifactId', 'commit', 'version', 'zipSha256', 'inputsManifestSha256'];
const authorizationFields = [...sourceFields, 'preview', 'liveBaseline', 'liveBaselineCommit', 'liveBaselineVersion'];
const releaseFields = ['name', 'version', 'message'];
const pdfFields = ['stageRelease', 'restoredRelease', 'baselineVersion', 'restoredVersion'];
const rehearsalWrites = ['stage-intent.json', 'stage-verified.json', 'rollback-intent.json',
  'hybrid-production-authorization.json', 'production-authorization.json', 'production-intent.json',
  'production-version.json', 'production-rollback-intent.json', 'hybrid-production-receipt.json'];

const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const serialize = value => Buffer.from(JSON.stringify(value) + '\n', 'utf8');

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function protectedRelease(value, namePattern) {
  if (!exactFields(value, releaseFields) || !matches(namePattern, value.name) ||
      !matches(hostingVersion, value.version) || typeof value.message !== 'string' || value.message.length > 1024) {
    throw new Error('Photo hybrid publishing requires protected Hosting receipts');
  }
  return { name: value.name, version: value.version, message: value.message };
}

function protectedRequest(input) {
  const hasRehearsalPlan = input != null && Object.hasOwn(input, 'rehearsalPlan');
  if (!exactFields(input, hasRehearsalPlan ? [...requestFields, 'rehearsalPlan'] : requestFields) ||
      !matches(reviewIdPattern, input.reviewId) ||
      !matches(requestIdPattern, input.stageRequestId) || !matches(requestIdPattern, input.rollbackRequestId) ||
      input.stageRequestId === input.rollbackRequestId) {
    throw new Error('Photo hybrid publishing requires the exact protected review and rehearsal IDs');
  }
  const { authorization, rehearsalPlan } = input;
  if (hasRehearsalPlan && (!exactFields(rehearsalPlan, rehearsalPlanFields) ||
      !matches(commitPattern, rehearsalPlan.baselineCommit) || !matches(appVersionPattern, rehearsalPlan.baselineVersion))) {
    throw new Error('Photo hybrid publishing requires the exact protected rehearsal plan');
  }
  if (!exactFields(authorization, authorizationFields) || authorization.repositoryId !== 3 ||
      !positiveInt(authorization.runId) || !positiveInt(authorization.artifactId) ||
      !matches(commitPattern, authorization.commit) || !matches(appVersionPattern, authorization.version) ||
      !matches(digestPattern, authorization.zipSha256) || !matches(digestPattern, authorization.inputsManifestSha256) ||
      !matches(commitPattern, authorization.liveBaselineCommit) || !matches(appVersionPattern, authorization.liveBaselineVersion) ||
      (!hasRehearsalPlan && !matches(previewMessage, authorization.preview?.message))) {
    throw new Error('Photo hybrid publishing requires the exact protected authorization');
  }
  return {
    reviewId: input.reviewId,
    stageRequestId: input.stageRequestId,
    rollbackRequestId: input.rollbackRequestId,
    authorization: {
      ...Object.fromEntries(sourceFields.map(field => [field, authorization[field]])),
      preview: protectedRelease(authorization.preview, previewRelease),
      liveBaseline: protectedRelease(authorization.liveBaseline, liveRelease),
      liveBaselineCommit: authorization.liveBaselineCommit,
      liveBaselineVersion: authorization.liveBaselineVersion,
    },
    ...(hasRehearsalPlan ? {
      rehearsalPlan: { baselineCommit: rehearsalPlan.baselineCommit, baselineVersion: rehearsalPlan.baselineVersion },
    } : {}),
  };
}

function protectedPdfRollback(proof) {
  if (!exactFields(proof, pdfFields) || !matches(pdfRelease, proof.stageRelease) ||
      !matches(pdfRelease, proof.restoredRelease) || proof.stageRelease === proof.restoredRelease ||
      !matches(pdfVersion, proof.baselineVersion) || proof.baselineVersion !== proof.restoredVersion) {
    throw new Error('Photo hybrid publishing requires an independently verified PDF preview rollback');
  }
  return Object.fromEntries(pdfFields.map(field => [field, proof[field]]));
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new Error('Protected Photo hybrid handoff storage is unavailable');
  }
}

async function readHandoff(path) {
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
      return bytes;
    } finally { await file.close(); }
  } catch { throw new Error('Protected Photo hybrid handoff is unavailable or invalid'); }
}

async function recordHandoff(path, bytes) {
  try {
    if (bytes.length > maxBytes) throw new Error();
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
  } catch { throw new Error('Photo hybrid publishing requires a fresh protected handoff'); }
}

function checkHandoff(bytes, approved, now) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const fields = Object.hasOwn(approved, 'rehearsalPlan') ? [...requestFields, 'rehearsalPlan'] : requestFields;
    if (!exactFields(value, ['schema', ...fields, 'pdfRollback', 'expiresAt']) || value.schema !== 1 ||
        !positiveInt(value.expiresAt) || value.expiresAt > now + lease) throw new Error();
    const { schema, pdfRollback, expiresAt, ...input } = value;
    const request = protectedRequest(input);
    if (!isDeepStrictEqual(request, approved) ||
        !bytes.equals(serialize({ schema, ...request, pdfRollback: protectedPdfRollback(pdfRollback), expiresAt }))) {
      throw new Error();
    }
    return expiresAt;
  } catch { throw new Error('Protected Photo hybrid handoff differs from the exact approved request'); }
}

function verifiedGithubRun(run, reviewId, notBefore, notAfter, now, verifyInterrupted) {
  const createdAt = typeof run?.created_at === 'string' ? Date.parse(run.created_at) : NaN;
  const acceptableConclusion = run?.conclusion === 'success' ||
    (verifyInterrupted && run?.publisherReached === true && interrupted.has(run.conclusion));
  if (!positiveInt(run?.id) || run.path !== `.github/workflows/${workflow}` || run.event !== 'workflow_dispatch' ||
      run.head_branch !== 'main' || !matches(commitPattern, run.head_sha) ||
      run.run_attempt !== 1 || run.status !== 'completed' || !acceptableConclusion ||
      run.display_title !== `PixelForge hybrid ${reviewId}` || run.html_url !== githubRuns + run.id ||
      !Number.isSafeInteger(createdAt) || createdAt < notBefore || createdAt >= notAfter || createdAt > now) {
    throw new Error(verifyInterrupted
      ? 'The exact first-attempt GitHub Photo publisher execution could not be verified'
      : 'The exact first-attempt GitHub Photo workflow success could not be verified');
  }
}

function verifiedPublication(report, authorization) {
  const live = report?.live;
  if (report?.commit !== authorization.commit || report.version !== authorization.version ||
      !Array.isArray(report.origins) || report.origins.length !== origins.length ||
      !origins.every(origin => report.origins.includes(origin)) ||
      !matches(liveRelease, live?.name) || live.name === authorization.liveBaseline.name ||
      !matches(hostingVersion, live.version) || live.version === authorization.liveBaseline.version ||
      live.version === authorization.preview.version) {
    throw new Error('Photo hybrid provider readback differs from the approved release');
  }
  return { commit: report.commit, version: report.version, origins: [...origins],
    live: { name: live.name, version: live.version } };
}

function recordedPublication(report, expected, authorization) {
  const { reviewId, handoffSha256, photoCommit, photoVersion, githubRunId, githubCommit } = expected;
  const live = report?.live;
  const release = matches(liveReceiptRelease, live?.name) ? liveReceiptRelease.exec(live.name) : null;
  if (!release || report.schemaVersion !== 1 || report.requestId !== reviewId || report.handoffSha256 !== handoffSha256 ||
      report.photoCommit !== photoCommit || report.photoVersion !== photoVersion ||
      report.githubRunId !== githubRunId || report.githubRunAttempt !== 1 || report.githubCommit !== githubCommit ||
      report.liveRelease !== live.name || report.liveHostingVersion !== live.version ||
      !matches(productionMessage, live.message) || report.liveReleaseMessage !== live.message) {
    throw new Error('The protected Photo production receipt differs from the original execution');
  }
  // The verifier reads the pinned live channel. Normalize Hosting's
  // site-scoped alias only after binding the release to that verified claim.
  return verifiedPublication({ ...report, live: { ...live,
    name: `sites/${site}/channels/live/releases/${release[1]}` } }, authorization);
}

// Invoke only from the existing trusted Photo production executor. Its durable
// claim, operator check and authority policy precede this provider selection.
export async function createPhotoGithubHybridPublisher({
  handoffRoot, readPdfRollbackProof, dispatchWorkflow, readGithubRun, readPublishedHosting, verifyRecordedPromotion,
  recovery, now = Date.now,
} = {}) {
  const verifyInterrupted = typeof verifyRecordedPromotion === 'function';
  if (typeof handoffRoot !== 'string' || !isAbsolute(handoffRoot) ||
      [readPdfRollbackProof, dispatchWorkflow, readGithubRun, now].some(callback => typeof callback !== 'function') ||
      (verifyRecordedPromotion !== undefined && !verifyInterrupted) ||
      (!verifyInterrupted && typeof readPublishedHosting !== 'function')) {
    throw new TypeError('Photo hybrid publishing requires protected handoff storage and trusted callbacks');
  }
  if (!(await lstat(handoffRoot)).isDirectory()) throw new Error('Expected the protected Photo hybrid handoff directory');
  const root = await realpath(handoffRoot);
  let stores;
  if (recovery !== undefined) {
    if (!verifyInterrupted || !matches(commitPattern, recovery.workflowCommit) ||
        typeof recovery.storeRoot !== 'string' || !isAbsolute(recovery.storeRoot) ||
        !(await lstat(recovery.storeRoot)).isDirectory()) throw new TypeError('Expected the pinned hybrid recovery store');
    stores = await realpath(recovery.storeRoot);
  }

  async function failedBeforeStage(request, expected, run) {
    if (!stores || !request.rehearsalPlan || run.conclusion !== 'failure' ||
        expected.githubCommit !== recovery.workflowCommit) return false;
    const { reviewId, handoffSha256, githubRunId, githubCommit } = expected;
    const stage = join(stores, request.stageRequestId);
    if (!(await lstat(stage)).isDirectory() || await realpath(stage) !== stage) return false;
    const claimFile = join(stores, request.stageRequestId + '.hybrid-claim.json');
    const claim = JSON.parse((await readHandoff(claimFile)).toString('utf8'));
    if (!isDeepStrictEqual(claim, { reviewId, handoffSha256, githubRunId, githubRunAttempt: 1, githubCommit })) return false;
    // The pinned workflow writes its durable intent before any channel release.
    // Missing or unreadable directories may never establish that proof.
    for (const filename of rehearsalWrites) {
      if (await exists(join(stage, filename))) return false;
    }
    return (await lstat(stage)).isDirectory() && await realpath(stage) === stage;
  }

  function clock() {
    const value = now();
    if (!positiveInt(value) || !Number.isSafeInteger(value + lease)) throw new Error('The Photo hybrid clock is invalid');
    return value;
  }

  return Object.freeze({
    async applyPromotion(input) {
      const request = protectedRequest(input);
      const path = join(root, `${request.reviewId}.json`);
      if (await exists(path)) throw new Error('Photo hybrid publishing is already armed. Verify the original execution.');
      let pdfRollback;
      try { pdfRollback = protectedPdfRollback(await readPdfRollbackProof({ channel: pdfChannel })); }
      catch { throw new Error('Photo hybrid publishing requires an independently verified PDF preview rollback'); }
      // GitHub timestamps run creation to the second. Use that precision for
      // the issuance boundary and keep the acceptance lease at most one hour.
      const issuedAt = Math.floor(clock() / 1000) * 1000;
      const expiresAt = issuedAt + lease;
      const bytes = serialize({ schema: 1, ...request, pdfRollback, expiresAt });
      await recordHandoff(path, bytes);
      const stored = await readHandoff(path);
      if (!stored.equals(bytes)) throw new Error('The protected Photo hybrid handoff changed before dispatch');
      const sha256 = createHash('sha256').update(stored).digest('hex');
      if (clock() >= expiresAt) throw new Error('The protected Photo hybrid handoff expired before dispatch');
      try {
        // The handoff file is the write-once dispatch fence. A lost response
        // never permits calling this transport again for the same review.
        await dispatchWorkflow({ workflow, ref: 'main', inputs: {
          photo_hybrid_request: request.reviewId, photo_hybrid_sha256: sha256,
        } });
      } catch { throw new Error('The GitHub Photo workflow dispatch outcome is uncertain'); }
    },

    async verifyPromotion(input) {
      const request = protectedRequest(input);
      const bytes = await readHandoff(join(root, `${request.reviewId}.json`));
      const notAfter = checkHandoff(bytes, request, clock());
      const notBefore = notAfter - lease;
      let run;
      try {
        run = await readGithubRun({ reviewId: request.reviewId, notBefore, notAfter,
          ...(verifyInterrupted ? { allowInterrupted: true } : {}) });
      }
      catch { throw new Error('The exact GitHub Photo workflow run could not be read'); }
      verifiedGithubRun(run, request.reviewId, notBefore, notAfter, clock(), verifyInterrupted);
      const { repositoryId, commit, version } = request.authorization;
      if (verifyInterrupted) {
        const expected = { reviewId: request.reviewId, handoffSha256: createHash('sha256').update(bytes).digest('hex'),
          photoCommit: commit, photoVersion: version, githubRunId: run.id, githubCommit: run.head_sha };
        if (await failedBeforeStage(request, expected, run).catch(() => false)) {
          return { status: 'failed-before-stage', githubRunId: run.id };
        }
        let report;
        try { report = await verifyRecordedPromotion(expected); }
        catch { throw new Error('The protected Photo production intent could not be verified'); }
        return recordedPublication(report, expected, request.authorization);
      }
      let report;
      try {
        report = await readPublishedHosting({ reviewId: request.reviewId, repositoryId, project: site,
          commit, version, githubRunId: run.id });
      } catch { throw new Error('The published Photo Firebase release could not be independently read'); }
      return verifiedPublication(report, request.authorization);
    },
  });
}
