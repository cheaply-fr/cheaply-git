import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const channel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const origin = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const projectNumber = '335982786296';
const releaseName = /^sites\/cheaply-pdf-preview\/channels\/r730-signed\/releases\/([1-9][0-9]{0,20})$/;
const version = /^sites\/cheaply-pdf-preview\/versions\/[a-f0-9]{16}$/;
const stage = /^cheaply-git-[1-9][0-9]{0,15}-1$/;
const restore = /^rollback-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const stageMessage = /^Cheaply PDF release [a-f0-9]{32}$/;
const restoreMessage = /^Cheaply PDF rollback [a-f0-9]{32}$/;
const same = (left, right) => left?.name === right?.name && left?.version === right?.version && left?.message === right?.message;

export function pdfPreviewRollbackProof(proof) {
  if (!proof || Object.keys(proof).length !== 4 || !releaseName.test(proof.stageRelease ?? '') ||
      !releaseName.test(proof.restoredRelease ?? '') || proof.stageRelease === proof.restoredRelease ||
      !version.test(proof.baselineVersion ?? '') || proof.restoredVersion !== proof.baselineVersion) {
    throw new Error('PixelForge requires the verified PDF preview rollback');
  }
  return { stageRelease: proof.stageRelease, restoredRelease: proof.restoredRelease,
    baselineVersion: proof.baselineVersion, restoredVersion: proof.restoredVersion };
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
  const match = releaseName.exec(receipt?.release?.name ?? '');
  const restoring = restore.test(name);
  const runId = restoring ? `rollback:${name.slice('rollback-'.length)}` : `cheaply-git:${name.slice('cheaply-git-'.length, -2)}:1`;
  if (receipt?.scope !== 'preview' || String(receipt.projectNumber) !== projectNumber || receipt.channel !== channel ||
      receipt.origin !== origin || receipt.runId !== runId || !commit.test(receipt.revision) ||
      !digest.test(receipt.archiveSha256) || !match || !version.test(receipt.release.version) ||
      !(restoring ? restoreMessage : stageMessage).test(receipt.release.message)) return null;
  return { ...receipt, restoring, sequence: BigInt(match[1]) };
}

// Read the v4 PDF publisher's protected receipts and compare them to fresh
// Hosting state independently of the browser and the Photo publisher.
export function createPdfPreviewRollbackReader({ directory, readHosting } = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || typeof readHosting !== 'function') {
    throw new TypeError('PDF rollback verification requires its protected receipts and a Hosting reader');
  }
  return async function readPdfRollbackProof() {
    if (!(await lstat(directory)).isDirectory()) return null;
    const root = await realpath(directory);
    const names = (await readdir(root)).filter(name => stage.test(name) || restore.test(name));
    if (names.length > 1000) throw new Error('PDF rollback receipt inventory exceeds its limit');
    const receipts = [];
    for (const name of names) {
      const receipt = await loadReceipt(root, name);
      if (receipt) receipts.push(receipt);
    }
    const unique = new Set(receipts.map(receipt => receipt.release.name));
    if (unique.size !== receipts.length) return null;
    receipts.sort((a, b) => a.sequence < b.sequence ? -1 : 1);
    const [previous, restored] = receipts.slice(-2);
    if (!restored?.restoring || !previous || previous.restoring || previous.release.version === restored.release.version) return null;
    const baseline = receipts.slice(0, -2).findLast(receipt => !receipt.restoring &&
      receipt.release.version === restored.release.version && receipt.revision === restored.revision &&
      receipt.archiveSha256 === restored.archiveSha256);
    if (!baseline || !same(await readHosting({ projectNumber, channel, origin }), restored.release)) return null;
    return { stageRelease: previous.release.name, restoredRelease: restored.release.name,
      baselineVersion: baseline.release.version, restoredVersion: restored.release.version };
  };
}
