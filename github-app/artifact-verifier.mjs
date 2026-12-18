import { createHash } from 'node:crypto';

const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;
const COMPONENT = /^[A-Za-z0-9_.-]{1,120}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/i;
const MAX_ZIP_COMMENT = 65_535;

export class CheaplyArtifactVerificationError extends Error {
  constructor(code) {
    super('Cheaply Git artifact evidence was not accepted.');
    this.name = 'CheaplyArtifactVerificationError';
    this.code = code;
  }
}

function fail(code) { throw new CheaplyArtifactVerificationError(code); }

function zipCentralDirectoryEnvelope(archive) {
  if (!Buffer.isBuffer(archive) || archive.length < 22 || archive.readUInt32LE(0) !== 0x04034b50) {
    fail('artifact_not_zip');
  }
  const firstPossible = Math.max(0, archive.length - 22 - MAX_ZIP_COMMENT);
  let endOffset = -1;
  for (let cursor = archive.length - 22; cursor >= firstPossible; cursor -= 1) {
    if (archive.readUInt32LE(cursor) !== 0x06054b50) continue;
    const commentLength = archive.readUInt16LE(cursor + 20);
    if (cursor + 22 + commentLength === archive.length) {
      endOffset = cursor;
      break;
    }
  }
  if (endOffset < 0) fail('artifact_zip_trailer_invalid');
  const disk = archive.readUInt16LE(endOffset + 4);
  const centralDisk = archive.readUInt16LE(endOffset + 6);
  const entriesOnDisk = archive.readUInt16LE(endOffset + 8);
  const entries = archive.readUInt16LE(endOffset + 10);
  const centralSize = archive.readUInt32LE(endOffset + 12);
  const centralOffset = archive.readUInt32LE(endOffset + 16);
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entries || entries < 1 || entries > 10_000 ||
      entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff ||
      centralOffset + centralSize !== endOffset || centralOffset > archive.length - 4 ||
      archive.readUInt32LE(centralOffset) !== 0x02014b50) {
    fail('artifact_zip_directory_invalid');
  }
  return true;
}

/**
 * Creates a default exact-run artifact verifier for the private CI worker.
 * It proves the named artifact came from the already identity-checked successful
 * native run, and records a SHA-256 of the bytes actually downloaded from the
 * private artifact store. Project-specific tests remain responsible for the
 * semantic quality of the artifact contents.
 */
export function createCheaplyGitArtifactVerifier({
  artifactName = 'cheaply-ci-evidence',
  maxArtifactBytes = 512 * 1024 * 1024,
} = {}) {
  if (!COMPONENT.test(artifactName ?? '') || !Number.isSafeInteger(maxArtifactBytes) ||
      maxArtifactBytes < 1024 || maxArtifactBytes > 1024 * 1024 * 1024) {
    throw new TypeError('Artifact verification configuration is invalid.');
  }

  return async function verifyArtifact({ record, binding, run, actions }) {
    if (!record || !Number.isSafeInteger(record.repositoryId) || record.repositoryId <= 0 ||
        !SHA.test(record.commitSha ?? '') || !REF.test(record.ref ?? '') ||
        typeof record.deliveryId !== 'string' || !/^[0-9a-f-]{16,80}$/i.test(record.deliveryId) ||
        !binding || binding.enabled !== true || binding.private !== true ||
        binding.sourceDirection !== 'github-to-cheaply-git' ||
        !Number.isSafeInteger(binding.cheaplyGitRepositoryId) || binding.cheaplyGitRepositoryId <= 0 ||
        !COMPONENT.test(binding.workflowId ?? '') ||
        !run || run.repositoryId !== binding.cheaplyGitRepositoryId || run.workflowId !== binding.workflowId ||
        run.commitSha?.toLowerCase() !== record.commitSha.toLowerCase() || !REF.test(run.ref ?? '') ||
        !Number.isSafeInteger(run.runId) || run.runId <= 0 ||
        !Number.isSafeInteger(run.attempt) || run.attempt <= 0 || run.status !== 'success' ||
        run.conclusion !== 'success' || typeof actions?.readRunArtifacts !== 'function' ||
        typeof actions?.downloadRunArtifact !== 'function') {
      fail('artifact_run_identity_invalid');
    }

    const expected = Object.freeze({
      repositoryId: binding.cheaplyGitRepositoryId,
      workflowId: binding.workflowId,
      ref: run.ref,
      expectedCommitSha: record.commitSha.toLowerCase(),
      runId: run.runId,
    });
    const artifacts = await actions.readRunArtifacts(expected);
    if (!Array.isArray(artifacts) || artifacts.length > 200) fail('artifact_list_invalid');
    const matches = artifacts.filter((artifact) => artifact?.name === artifactName);
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id) || matches[0].id <= 0 ||
        !Number.isSafeInteger(matches[0].sizeInBytes) || matches[0].sizeInBytes < 1 ||
        matches[0].sizeInBytes > maxArtifactBytes) {
      fail('artifact_name_or_metadata_mismatch');
    }

    const downloaded = await actions.downloadRunArtifact({
      ...expected,
      artifactId: matches[0].id,
      artifactName,
    });
    if (!downloaded || downloaded.repositoryId !== expected.repositoryId || downloaded.runId !== expected.runId ||
        downloaded.artifactId !== matches[0].id || downloaded.artifactName !== artifactName ||
        downloaded.sizeInBytes !== matches[0].sizeInBytes ||
        !Buffer.isBuffer(downloaded.archive) || downloaded.archive.length !== matches[0].sizeInBytes ||
        downloaded.archive.length > maxArtifactBytes || !DIGEST.test(downloaded.artifactDigest ?? '')) {
      fail('artifact_download_identity_invalid');
    }
    zipCentralDirectoryEnvelope(downloaded.archive);
    const actualDigest = `sha256:${createHash('sha256').update(downloaded.archive).digest('hex')}`;
    if (actualDigest !== downloaded.artifactDigest.toLowerCase()) fail('artifact_digest_mismatch');

    return Object.freeze({
      verified: true,
      artifactId: matches[0].id,
      artifactDigest: actualDigest,
      repositoryId: expected.repositoryId,
      commitSha: expected.expectedCommitSha,
      runId: expected.runId,
      runAttempt: run.attempt,
      summary: `Cheaply Git artifact ${matches[0].id} from run ${run.runId} attempt ${run.attempt} verified (${actualDigest}).`,
    });
  };
}
