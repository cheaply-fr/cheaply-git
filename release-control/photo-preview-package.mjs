import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createPhotoPreviewRuntime } from './photo-preview-runtime.mjs';
import { checkPhotoRehearsalApproval } from './photo-rehearsal-evidence.mjs';

const sha256 = /^[a-f0-9]{64}$/;
const commitSha = /^[a-f0-9]{40}$/;
const appVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const packageFile = /^[a-z0-9-]+\.(mjs|json)$/;
const publisherFile = /^(?:infra\/photo-publisher\/(?:README\.md|[a-z0-9_-]+(?:\.test)?\.(?:mjs|py))|scripts\/fetch-models\.mjs)$/;
const requiredPublisherFiles = [
  'infra/photo-publisher/rehearse.py', 'infra/photo-publisher/photo_bundle.py',
  'infra/photo-publisher/model-files.mjs', 'infra/photo-publisher/verify-photo-pilot-evidence.mjs',
  'scripts/fetch-models.mjs',
];

function badPackage() { return new Error('Photo preview package differs from the reviewed local sources or release data'); }

async function local(path, directory) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw badPackage();
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) throw badPackage();
  return realpath(path);
}

async function readPinned(path, digest, maxBytes) {
  if (typeof digest !== 'string' || !sha256.test(digest)) throw badPackage();
  const file = await open(await local(path, false), 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxBytes) throw badPackage();
    const reader = file.createReadStream({ autoClose: false, end: maxBytes });
    const buffers = [];
    let length = 0;
    for await (const chunk of reader) { length += chunk.length; buffers.push(chunk); }
    if (length !== info.size) throw badPackage();
    const bytes = Buffer.concat(buffers, length);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw badPackage();
    return bytes;
  } finally { await file.close(); }
}

async function pinnedJson(path, digest, maxBytes) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readPinned(path, digest, maxBytes)));
}

async function checkFiles(root, files, pattern, required = []) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 64 ||
      files.some(file => typeof file?.path !== 'string' || !pattern.test(file.path))) throw badPackage();
  const unique = new Set(files.map(({ path }) => path));
  if (unique.size !== files.length || required.some(path => !unique.has(path))) throw badPackage();
  for (const { path, sha256: digest } of files) {
    const full = await local(join(root, path), false);
    if (relative(root, full).split(sep).join('/') !== path) throw badPackage();
    await readPinned(full, digest, 2 * 1024 * 1024);
  }
}

// Read the inactive R730 package without starting a worker or using credentials.
// The manifest digest comes from the approved deployment metadata. A verified
// directory is not a provider enrollment or a permission to publish.
export async function readPreparedPhotoPreviewRelease({ manifestPath, manifestSha256, retainedArchivePath,
  storeRoot, verifiedInputs, liveIdentity } = {}) {
  try {
    const manifestFile = await local(manifestPath, false);
    const manifest = await pinnedJson(manifestFile, manifestSha256, 64 * 1024);
    const { checkout, approval: signed, offlineReceipt, repositoryId, commit, version, runId, artifactId } = manifest;
    if (manifest.schema !== 1 || manifest.state !== 'staged' || repositoryId !== 3 || checkout.commit !== commit ||
        !commitSha.test(liveIdentity?.commit ?? '') || !appVersion.test(liveIdentity?.version ?? '')) throw badPackage();

    const [approved, offline, checkoutRoot, releaseRoot, archive, inputs] = await Promise.all([
      pinnedJson(signed.path, signed.sha256, 64 * 1024),
      pinnedJson(offlineReceipt.path, offlineReceipt.sha256, 2 * 1024 * 1024),
      local(checkout.path, true), local(storeRoot, true), local(retainedArchivePath, false), local(verifiedInputs, true),
    ]);
    checkPhotoRehearsalApproval({ targetId: 'photo-preview', action: 'stage-preview', evidence: {
      repositoryId, commit, runId, artifactId, archiveSha256: approved.zipSha256,
      inputsManifestSha256: approved.inputsManifestSha256,
    }, baseline: { preview: approved.previewBaseline, commit: approved.baselineCommit, version: approved.baselineVersion } }, approved);
    if (approved.version !== version || offline.commit !== commit || offline.version !== version ||
        offline.archiveSha256 !== approved.zipSha256 || offline.inputsManifestSha256 !== approved.inputsManifestSha256 ||
        !sha256.test(offline.files?.['release.json'] ?? '') || !sha256.test(offline.files?.['api/readyz.json'] ?? '') ||
        Object.keys(offline.files).filter(name => /^models\/[^/]+$/.test(name)).length !== 21) throw badPackage();
    await Promise.all([
      checkFiles(dirname(manifestFile), manifest.packageFiles, packageFile, ['photo-publisher-host.mjs', 'publisher-journal.mjs']),
      checkFiles(checkoutRoot, checkout.files, publisherFile, requiredPublisherFiles),
    ]);
    return {
      checkout: checkoutRoot,
      approval: approved, storeRoot: releaseRoot, approvalPath: signed.path, approvalSha256: signed.sha256,
      receiptPath: offlineReceipt.path, receiptSha256: offlineReceipt.sha256, verifiedArchivePath: archive, verifiedInputs: inputs,
      liveIdentity: { commit: liveIdentity.commit, version: liveIdentity.version },
    };
  } catch { throw badPackage(); }
}

// The trusted host supplies the separately reviewed runtime components and
// protected credential readers. The package and the retained build supply the
// proposed deployment identity. This function does not schedule any work.
export async function openPreparedPhotoPreviewRuntime({ prepared, toolchain, ...runtimeOptions } = {}) {
  const { checkout, ...release } = await readPreparedPhotoPreviewRelease(prepared);
  return createPhotoPreviewRuntime({ ...runtimeOptions, release, toolchain: { ...toolchain, checkout } });
}
