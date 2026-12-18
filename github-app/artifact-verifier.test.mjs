import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCheaplyGitArtifactVerifier } from './artifact-verifier.mjs';

const archive = makeZip('result.txt', 'ok');
const digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
const record = {
  repositoryId: 17, commitSha: 'a'.repeat(40), ref: 'refs/heads/main',
  deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600',
};
const binding = {
  enabled: true, private: true, sourceDirection: 'github-to-cheaply-git',
  cheaplyGitRepositoryId: 31, workflowId: 'ci.yml',
};
const run = {
  repositoryId: 31, workflowId: 'ci.yml', commitSha: record.commitSha,
  ref: 'refs/heads/ci/github/17/4c4a4b95-52d3-4f4f-9f35-5ddffceca600',
  runId: 42, attempt: 2, status: 'success', conclusion: 'success',
};

function makeZip(filename, contents) {
  const name = Buffer.from(filename);
  const data = Buffer.from(contents);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);

  const directoryOffset = local.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(directoryOffset, 16);
  return Buffer.concat([local, data, central, end]);
}

function makeActions(changes = {}) {
  const calls = [];
  return {
    calls,
    async readRunArtifacts(input) {
      calls.push({ method: 'list', input });
      return [{ id: 77, name: 'cheaply-ci-evidence', sizeInBytes: archive.length }];
    },
    async downloadRunArtifact(input) {
      calls.push({ method: 'download', input });
      return {
        repositoryId: 31, runId: 42, artifactId: 77,
        artifactName: 'cheaply-ci-evidence', sizeInBytes: archive.length,
        artifactDigest: digest, archive,
        ...changes,
      };
    },
  };
}

test('verifies one named ZIP artifact from the exact successful run and binds its digest', async () => {
  const actions = makeActions();
  const verify = createCheaplyGitArtifactVerifier();
  const result = await verify({ record, binding, run, actions });
  assert.deepEqual(result, {
    verified: true, artifactId: 77, artifactDigest: digest,
    repositoryId: 31, commitSha: record.commitSha, runId: 42, runAttempt: 2,
    summary: `Cheaply Git artifact 77 from run 42 attempt 2 verified (${digest}).`,
  });
  assert.equal(actions.calls.length, 2);
  assert.deepEqual(actions.calls[0].input, {
    repositoryId: 31, workflowId: 'ci.yml', ref: run.ref,
    expectedCommitSha: record.commitSha, runId: 42,
  });
  assert.equal(actions.calls[1].input.artifactId, 77);
});

test('does not download when the configured artifact is missing or ambiguous', async () => {
  for (const artifacts of [[], [
    { id: 77, name: 'cheaply-ci-evidence', sizeInBytes: archive.length },
    { id: 78, name: 'cheaply-ci-evidence', sizeInBytes: archive.length },
  ]]) {
    let downloads = 0;
    const verify = createCheaplyGitArtifactVerifier();
    await assert.rejects(verify({
      record, binding, run,
      actions: {
        readRunArtifacts: async () => artifacts,
        downloadRunArtifact: async () => { downloads += 1; return {}; },
      },
    }), (error) => error.code === 'artifact_name_or_metadata_mismatch');
    assert.equal(downloads, 0);
  }
});

test('rejects identity drift, invalid attempts, wrong download metadata, digest mismatch, and malformed ZIP', async () => {
  const verify = createCheaplyGitArtifactVerifier();
  const invalidCases = [
    { run: { ...run, attempt: null }, code: 'artifact_run_identity_invalid' },
    { run: { ...run, commitSha: 'b'.repeat(40) }, code: 'artifact_run_identity_invalid' },
    { binding: { ...binding, private: false }, code: 'artifact_run_identity_invalid' },
    { download: { artifactId: 78 }, code: 'artifact_download_identity_invalid' },
    { download: { sizeInBytes: archive.length + 1 }, code: 'artifact_download_identity_invalid' },
    { download: { artifactDigest: `sha256:${'0'.repeat(64)}` }, code: 'artifact_digest_mismatch' },
    { download: {
      archive: Buffer.alloc(archive.length),
      artifactDigest: `sha256:${createHash('sha256').update(Buffer.alloc(archive.length)).digest('hex')}`,
    }, code: 'artifact_not_zip' },
  ];
  for (const item of invalidCases) {
    const actions = makeActions(item.download);
    await assert.rejects(verify({
      record, binding, run,
      ...(item.run ? { run: item.run } : {}),
      ...(item.binding ? { binding: item.binding } : {}),
      actions,
    }), (error) => error.code === item.code);
  }
});

test('rejects zip directory corruption and overly permissive artifact configuration', async () => {
  const corrupt = Buffer.from(archive);
  corrupt[corrupt.length - 22] = 0;
  const verify = createCheaplyGitArtifactVerifier();
  await assert.rejects(verify({ record, binding, run, actions: makeActions({ archive: corrupt, sizeInBytes: corrupt.length, artifactDigest: `sha256:${createHash('sha256').update(corrupt).digest('hex')}` }) }),
    (error) => error.code === 'artifact_zip_trailer_invalid');
  assert.throws(() => createCheaplyGitArtifactVerifier({ artifactName: '../evidence' }), TypeError);
});
