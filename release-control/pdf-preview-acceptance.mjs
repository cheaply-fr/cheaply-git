import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const channel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const origin = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const projectNumber = '335982786296';
const releaseName = /^sites\/cheaply-pdf-preview(?:\/channels\/r730-signed)?\/releases\/([1-9][0-9]{0,20})$/;
const version = /^sites\/cheaply-pdf-preview\/versions\/[a-f0-9]{16}$/;
const stage = /^cheaply-git-[1-9][0-9]{0,15}-1$/;
const restore = /^rollback-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const stageMessage = /^Cheaply PDF release [a-f0-9]{32}$/;
const restoreMessage = /^Cheaply PDF rollback [a-f0-9]{32}$/;
const target = Object.freeze({ projectNumber, channel, origin });
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const exact = (object, keys) => object !== null && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

function identity(name) {
  return matches(releaseName, name) ? `${channel}/releases/${releaseName.exec(name)[1]}` : null;
}

function sameVersion(left, right) {
  const name = identity(left?.name);
  return name !== null && name === identity(right?.name) && left.version === right.version;
}

function sameRelease(left, right) {
  return sameVersion(left, right) && left.message === right.message;
}

export function pdfPreviewRollbackProof(proof) {
  const stageRelease = identity(proof?.stageRelease);
  const restoredRelease = identity(proof?.restoredRelease);
  if (!exact(proof, ['stageRelease', 'restoredRelease', 'baselineVersion', 'restoredVersion']) ||
      !stageRelease || !restoredRelease || stageRelease === restoredRelease ||
      proof.stageRelease !== stageRelease || proof.restoredRelease !== restoredRelease ||
      !matches(version, proof.baselineVersion) || proof.restoredVersion !== proof.baselineVersion) {
    throw new Error('PixelForge requires the verified PDF preview rollback');
  }
  return { stageRelease, restoredRelease, baselineVersion: proof.baselineVersion, restoredVersion: proof.restoredVersion };
}

async function loadReceipt(parent, name) {
  const dir = join(parent, name);
  if (!(await lstat(dir)).isDirectory() || relative(parent, await realpath(dir)) !== name) return null;
  const path = join(dir, 'receipt.json');
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 8192) return null;
  const file = await open(path, 'r');
  let receipt;
  try {
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) return null;
    receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
  } finally { await file.close(); }
  const restoring = restore.test(name);
  const runId = restoring ? `rollback:${name.slice('rollback-'.length)}` : `cheaply-git:${name.slice('cheaply-git-'.length, -2)}:1`;
  const release = receipt?.release;
  const canonical = identity(release?.name);
  if (receipt?.scope !== 'preview' || String(receipt.projectNumber) !== projectNumber || receipt.channel !== channel ||
      receipt.origin !== origin || receipt.runId !== runId || !matches(commit, receipt.revision) ||
      !matches(digest, receipt.archiveSha256) || !canonical || !matches(version, release.version) ||
      !matches(restoring ? restoreMessage : stageMessage, release.message)) return null;
  return { runId, restoring, revision: receipt.revision, archiveSha256: receipt.archiveSha256,
    release: { name: canonical, version: release.version, message: release.message } };
}

function confirmed(receipt, confirmation) {
  if (!exact(confirmation, ['runId', 'confirmedAt', 'revision', 'archiveSha256', 'release', 'previous']) ||
      confirmation.runId !== receipt.runId || !Number.isSafeInteger(confirmation.confirmedAt) || confirmation.confirmedAt <= 0 ||
      confirmation.revision !== receipt.revision || confirmation.archiveSha256 !== receipt.archiveSha256 ||
      !exact(confirmation.release, ['name', 'version', 'message']) || !sameRelease(confirmation.release, receipt.release)) return null;
  const { previous, confirmedAt } = confirmation;
  if (previous !== null && (!exact(previous, ['name', 'version']) || !identity(previous.name) ||
      !matches(version, previous.version))) return null;
  return { previous, confirmedAt };
}

// V4 persists a verified Hosting receipt before terminal confirmation. The
// signed PDF-side read must prove that confirmation and its exact predecessor.
export function createPdfPreviewRollbackReader({ directory, readHosting, readConfirmation } = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || typeof readHosting !== 'function' ||
      typeof readConfirmation !== 'function') {
    throw new TypeError('PDF rollback verification requires protected receipts, Hosting and signed PDF confirmation');
  }
  return async function readPdfRollbackProof() {
    if (!(await lstat(directory)).isDirectory()) return null;
    const root = await realpath(directory);
    const names = (await readdir(root)).filter(name => stage.test(name) || restore.test(name));
    if (names.length > 1000) throw new Error('PDF rollback receipt inventory exceeds its limit');
    const receipts = new Map();
    for (const name of names) {
      const receipt = await loadReceipt(root, name);
      if (!receipt) continue;
      if (receipts.has(receipt.release.name)) return null;
      receipts.set(receipt.release.name, receipt);
    }
    if (receipts.size < 3 || ![...receipts.values()].some(receipt => receipt.restoring)) return null;
    const current = await readHosting(target);
    const restored = receipts.get(identity(current?.name));
    if (!restored?.restoring || !sameRelease(current, restored.release)) return null;
    const confirmation = async receipt => confirmed(receipt, await readConfirmation({ ...target, runId: receipt.runId }));
    const confirmedRestore = await confirmation(restored);
    const staged = receipts.get(identity(confirmedRestore?.previous?.name));
    if (!staged || staged.restoring || staged.release.version === restored.release.version ||
        !sameVersion(staged.release, confirmedRestore.previous)) return null;
    const confirmedStage = await confirmation(staged);
    const baseline = receipts.get(identity(confirmedStage?.previous?.name));
    if (!baseline || baseline.restoring || !sameVersion(baseline.release, confirmedStage.previous) ||
        baseline.release.version !== restored.release.version || baseline.revision !== restored.revision ||
        baseline.archiveSha256 !== restored.archiveSha256) return null;
    const confirmedBaseline = await confirmation(baseline);
    if (!confirmedBaseline || confirmedBaseline.confirmedAt > confirmedStage.confirmedAt ||
        confirmedStage.confirmedAt > confirmedRestore.confirmedAt || !sameRelease(await readHosting(target), restored.release)) return null;
    return { stageRelease: staged.release.name, restoredRelease: restored.release.name,
      baselineVersion: baseline.release.version, restoredVersion: restored.release.version };
  };
}
