import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkPhotoRehearsalApproval, photoRehearsalOutcome } from './photo-rehearsal-evidence.mjs';

const requestIdPattern = /^photo-[a-f0-9]{64}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const maxReceiptBytes = 64 * 1024;
const uncertain = Object.freeze({ status: 'uncertain' });

const requestId = value => typeof value === 'string' && requestIdPattern.test(value);

async function entry(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Photo rehearsal storage is unavailable');
  }
}

async function readJson(path, sha256) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > maxReceiptBytes) throw new Error();
    const file = await open(path, 'r');
    let data;
    try {
      const current = await file.stat();
      if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev) throw new Error();
      const bytes = Buffer.alloc(maxReceiptBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxReceiptBytes) throw new Error();
      data = bytes.subarray(0, length);
    } finally { await file.close(); }
    if (sha256 !== undefined && createHash('sha256').update(data).digest('hex') !== sha256) throw new Error();
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new Error('The protected Photo approval or receipt is invalid or unavailable');
  }
}

// The trusted host supplies the exact reviewed Python launcher and opens this
// adapter inside its publisher lock. No browser fields become filesystem paths.
export async function createPhotoRehearsalRunner({
  storeRoot, approvalPath, approvalSha256, runReviewedRehearsal, readStageReceipt, now = Date.now,
} = {}) {
  if ([storeRoot, approvalPath].some(path => typeof path !== 'string' || !isAbsolute(path)) ||
      typeof approvalSha256 !== 'string' || !sha256Pattern.test(approvalSha256) ||
      [runReviewedRehearsal, readStageReceipt, now].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Photo rehearsal requires a protected store, pinned approval, and trusted host callbacks');
  }
  if (!(await entry(storeRoot))?.isDirectory()) throw new Error('Expected a protected Photo rehearsal directory');
  const root = await realpath(storeRoot);
  const pinnedApproval = resolve(approvalPath);

  async function requireStore(store, stageId) {
    if (!(await entry(store))?.isDirectory() || relative(root, await realpath(store)) !== stageId) {
      throw new Error('Expected the exact protected Photo rehearsal store');
    }
  }

  async function requireApproval(store, approval) {
    const recorded = await readJson(join(store, 'approval.json'));
    if (!isDeepStrictEqual(recorded, approval)) throw new Error('The Photo rehearsal approval changed');
  }

  async function readStage(store, claim, approval) {
    let stagedReceipt;
    try { stagedReceipt = await readStageReceipt(claim.rollbackOf); }
    catch { throw new Error('The verified Photo journal stage receipt is unavailable'); }
    const [protectedStageReceipt, stageIntent] = await Promise.all([
      readJson(join(store, 'stage-verified.json')),
      readJson(join(store, 'stage-intent.json')),
    ]);
    const historical = photoRehearsalOutcome({
      claim: { ...claim, action: 'stage-preview', requestId: claim.rollbackOf, rollbackOf: null, phase: 'armed' },
      approval, intent: stageIntent,
      report: protectedStageReceipt, now,
    });
    if (stagedReceipt?.requestId !== claim.rollbackOf || stagedReceipt.action !== 'stage-preview' ||
        stagedReceipt.status !== 'verified' || stagedReceipt.commit !== historical.commit ||
        stagedReceipt.version !== historical.version || !isDeepStrictEqual(stagedReceipt.preview, historical.preview) ||
        protectedStageReceipt.zipSha256 !== approval.zipSha256) {
      throw new Error('Photo restore requires the exact verified stage receipt');
    }
    return { stagedReceipt, protectedStageReceipt };
  }

  async function execute(claim, verifying) {
    const staging = claim?.action === 'stage-preview';
    const stageId = staging ? claim.requestId : claim?.rollbackOf;
    if (claim?.phase !== 'armed' || !requestId(claim.requestId) || !requestId(stageId) ||
        (staging ? claim.rollbackOf != null : claim.action !== 'restore-baseline' || stageId === claim.requestId)) {
      throw new Error('Expected an armed Photo stage or restore claim');
    }
    const approval = await readJson(pinnedApproval, approvalSha256);
    checkPhotoRehearsalApproval(claim, approval);
    const store = join(root, stageId);
    const intentPath = join(store, staging ? 'stage-intent.json' : 'rollback-intent.json');
    const creating = staging && !verifying;
    if (creating) {
      if (await entry(store)) throw new Error('Photo stage store already exists. Reconcile the original claim.');
    } else {
      if (verifying && !await entry(store)) return uncertain;
      await requireStore(store, stageId);
      await requireApproval(store, approval);
    }
    const previous = staging ? {} : await readStage(store, claim, approval);
    const intent = await entry(intentPath);
    if (verifying && !intent) return uncertain;
    if (!verifying && intent) throw new Error('Photo rehearsal was already armed. Reconcile the original claim.');
    if (verifying) await readJson(intentPath);

    const action = staging
      ? (verifying ? 'verify-stage' : 'stage')
      : (verifying ? 'verify-rollback' : 'rollback');
    let report;
    try {
      report = await runReviewedRehearsal({
        action, store, ...(creating ? { approvalPath: pinnedApproval } : {}),
      });
    } catch {
      if (verifying) return uncertain;
      throw new Error('Photo rehearsal execution did not confirm the provider result');
    }

    await requireStore(store, stageId);
    await requireApproval(store, approval);
    const outcome = photoRehearsalOutcome({
      claim, approval, intent: await readJson(intentPath), report, ...previous, now,
    });
    if (staging && !isDeepStrictEqual(await readJson(join(store, 'stage-verified.json')), {
      preview: report.preview, verifiedCommit: report.verifiedCommit, version: report.version, zipSha256: approval.zipSha256,
    })) {
      throw new Error('The Photo stage report differs from the protected stage receipt');
    }
    return outcome;
  }

  return Object.freeze({
    applyPreview(claim) { return execute(claim, false); },
    reconcile(claim) { return execute(claim, true); },
    async readProtectedStage(claim) {
      if (claim?.action !== 'restore-baseline' || !requestId(claim.rollbackOf)) {
        throw new Error('Photo restore requires an exact historical stage');
      }
      const approval = await readJson(pinnedApproval, approvalSha256);
      checkPhotoRehearsalApproval(claim, approval);
      const store = join(root, claim.rollbackOf);
      await requireStore(store, claim.rollbackOf);
      await requireApproval(store, approval);
      return readStage(store, claim, approval);
    },
  });
}
