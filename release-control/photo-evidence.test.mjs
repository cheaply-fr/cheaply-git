import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPhotoEvidenceAdapter } from './photo-evidence.mjs';

const request = {
  target: {
    id: 'photo-preview',
    repository: 'cheaply-fr/pixelforge-photo-editor',
    repositoryId: 3,
    workflowPath: '.gitea/workflows/ci.yml',
  },
  action: 'stage-preview',
  commit: 'a'.repeat(40),
  runId: 17,
  artifactId: 9,
  archiveSha256: 'b'.repeat(64),
};
const evidenceToken = 'fixture-only-evidence-token';
const receipt = {
  repositoryId: 3,
  commit: request.commit,
  runId: request.runId,
  artifactId: request.artifactId,
  zipSha256: request.archiveSha256,
  inputsManifestSha256: 'c'.repeat(64),
};
const evidence = {
  repository: request.target.repository,
  repositoryId: 3,
  commit: request.commit,
  runId: request.runId,
  attempt: 1,
  artifactId: request.artifactId,
  artifactName: `site-${request.commit}-1`,
  zipSha256: request.archiveSha256,
  shardJobIds: [1, 2, 3, 4, 5, 6],
};
const scratch = join(tmpdir(), 'photo-read-only-fixture');

function fixture({ approval = receipt, result = evidence, token = evidenceToken, credentialError,
  verificationError, cleanupError } = {}) {
  const calls = [];
  const adapter = createPhotoEvidenceAdapter({
    async readApprovedReceipt(key) {
      calls.push(['approval', key]);
      return approval;
    },
    async readEvidenceCredential() {
      calls.push(['credential']);
      if (credentialError) throw credentialError;
      return token;
    },
    async createScratchDirectory() {
      calls.push(['allocate']);
      return scratch;
    },
    async cleanupScratchDirectory(directory) {
      calls.push(['cleanup', directory]);
      if (cleanupError) throw cleanupError;
    },
    async verifyPhotoPublisherEvidence(options) {
      calls.push(['verify', options]);
      if (verificationError) throw verificationError;
      return result;
    },
  });
  return { adapter, calls };
}

test('maps independently approved, download-verified evidence to preview proof', async () => {
  const { adapter, calls } = fixture();
  const requestWithUnusedOperatorToken = { ...request, accessToken: 'fixture-operator-session-token' };
  assert.deepEqual(await adapter.verify(requestWithUnusedOperatorToken), {
    repositoryId: 3, commit: request.commit, runId: request.runId, artifactId: request.artifactId,
    archiveSha256: request.archiveSha256, inputsManifestSha256: receipt.inputsManifestSha256,
    branch: 'main', workflowPath: request.target.workflowPath, attempt: 1, allRequiredJobsPassed: true,
    protectedHead: true, terminalSuccess: true,
  });
  assert.deepEqual(calls, [
    ['approval', { repositoryId: 3, runId: request.runId, artifactId: request.artifactId }],
    ['credential'],
    ['allocate'],
    ['verify', {
      repositoryId: 3, commit: request.commit, runId: request.runId,
      token: evidenceToken, outputPath: join(scratch, 'site.zip'),
      approvedArtifact: { id: request.artifactId, zipSha256: request.archiveSha256 },
    }],
    ['cleanup', scratch],
  ]);
  assert.equal(adapter.ready, undefined);
});

test('declines rollback and changed repository, branch, or workflow before reading approval', async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(adapter.verify({ ...request, action: 'restore-baseline' }), /exact Photo preview/);
  for (const change of [{ repositoryId: 4 }, { protectedBranch: 'test' }, { workflowPath: 'another.yml' }]) {
    await assert.rejects(adapter.verify({ ...request, target: { ...request.target, ...change } }), /exact Photo preview/);
  }
  assert.deepEqual(calls, []);
});

test('rejects a missing or mismatched approval before allocating scratch', async () => {
  for (const approval of [
    null,
    { ...receipt, runId: 18 },
    { ...receipt, artifactId: 10 },
    { ...receipt, commit: 'd'.repeat(40) },
    { ...receipt, zipSha256: 'd'.repeat(64) },
    { ...receipt, inputsManifestSha256: 'invalid' },
  ]) {
    const { adapter, calls } = fixture({ approval });
    await assert.rejects(adapter.verify(request), /approved release receipt/);
    assert.deepEqual(calls.map(([type]) => type), ['approval']);
  }
});

test('rejects mismatched verifier evidence and discards scratch', async () => {
  for (const change of [
    { repositoryId: 4 }, { runId: 18 }, { artifactId: 10 }, { commit: 'd'.repeat(40) },
    { zipSha256: 'd'.repeat(64) }, { attempt: 2 }, { shardJobIds: [1, 2, 3, 4, 5, 5] },
  ]) {
    const { adapter, calls } = fixture({ result: { ...evidence, ...change } });
    await assert.rejects(adapter.verify(request), /differs from the approved release/);
    assert.deepEqual(calls.at(-1), ['cleanup', scratch]);
  }
});

test('requires a valid worker credential before allocating scratch', async () => {
  for (const options of [{ token: null }, { token: 'malformed' }, { credentialError: new Error(evidenceToken) }]) {
    const { adapter, calls } = fixture(options);
    await assert.rejects(adapter.verify(request), { message: 'Photo evidence credential is unavailable' });
    assert.deepEqual(calls.map(([type]) => type), ['approval', 'credential']);
  }
});

test('discards scratch after verifier errors and keeps provider details out of the error', async () => {
  const { adapter, calls } = fixture({ verificationError: new Error(evidenceToken) });
  await assert.rejects(adapter.verify(request), { message: 'Photo CI and archive verification failed' });
  assert.deepEqual(calls.at(-1), ['cleanup', scratch]);
});

test('does not return proof if scratch cleanup fails', async () => {
  const { adapter } = fixture({ cleanupError: new Error('scratch cleanup failed') });
  await assert.rejects(adapter.verify(request), /scratch cleanup failed/);
});
