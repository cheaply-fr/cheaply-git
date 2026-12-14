import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createPdfPreviewRollbackReader, pdfPreviewRollbackProof } from './pdf-preview-acceptance.mjs';

const channel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const origin = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const projectNumber = '335982786296';
const target = { channel, origin, projectNumber };
const receipt = (id, digit, rollback = false) => ({
  scope: 'preview', channel, origin, projectNumber,
  runId: rollback ? 'rollback:ce685147-c580-42af-bf04-4ac471b24ac6' : `cheaply-git:${id}:1`,
  revision: digit.repeat(40), archiveSha256: digit.repeat(64),
  release: { name: `${channel}/releases/${id}`, version: `sites/cheaply-pdf-preview/versions/${digit.repeat(16)}`,
    message: `Cheaply PDF ${rollback ? 'rollback' : 'release'} ${digit.repeat(32)}` },
});
const alias = name => name.replace('/channels/r730-signed', '');
const pointer = (release, otherAlias = false) => ({ name: otherAlias ? alias(release.name) : release.name, version: release.version });
const confirmation = (value, confirmedAt, previous = null) => ({
  runId: value.runId, confirmedAt, revision: value.revision, archiveSha256: value.archiveSha256, release: value.release, previous,
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'photo-pdf-rollback-'));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Provider release IDs are identifiers, so these deliberately do not sort
  // into baseline, candidate and rollback chronology.
  const baseline = receipt(53, 'a');
  const candidate = receipt(31, 'b');
  const restored = receipt(22, 'a', true);
  const confirmed = new Map();
  const confirmationReads = [];
  const hostingReads = [];
  let live = null;
  const check = createPdfPreviewRollbackReader({ directory,
    async readHosting(scope) {
      assert.deepEqual(scope, target);
      hostingReads.push(scope);
      return typeof live === 'function' ? live() : live;
    },
    async readConfirmation({ runId, ...scope }) {
      assert.deepEqual(scope, target);
      confirmationReads.push(runId);
      return confirmed.get(runId);
    },
  });
  const add = async record => {
    const path = join(directory, record.runId.replaceAll(':', '-'));
    await mkdir(path);
    await writeFile(join(path, 'receipt.json'), JSON.stringify(record));
  };
  function confirmAll() {
    confirmed.set(baseline.runId, confirmation(baseline, 100));
    confirmed.set(candidate.runId, confirmation(candidate, 101, pointer(baseline.release, true)));
    confirmed.set(restored.runId, confirmation(restored, 101, pointer(candidate.release, true)));
  }
  const expected = { stageRelease: candidate.release.name, restoredRelease: restored.release.name,
    baselineVersion: baseline.release.version, restoredVersion: restored.release.version };
  return { directory, baseline, candidate, restored, confirmed, confirmationReads, hostingReads, check, add, confirmAll, expected,
    setLive: value => { live = value; } };
}

test('local PDF Hosting receipts require terminal confirmation of the exact active rollback', async t => {
  const f = await fixture(t);
  assert.throws(() => createPdfPreviewRollbackReader({ directory: f.directory, readHosting() {} }), /signed PDF confirmation/);
  assert.equal(await f.check(), null);
  await f.add(f.baseline);
  await f.add(f.candidate);
  assert.equal(await f.check(), null);
  assert.deepEqual(f.hostingReads, []);
  await f.add(f.restored);
  f.setLive(f.candidate.release);
  assert.equal(await f.check(), null);
  assert.deepEqual(f.confirmationReads, []);
  f.setLive(f.restored.release);
  assert.equal(await f.check(), null);
  assert.deepEqual(f.confirmationReads, [f.restored.runId]);
  f.confirmAll();
  f.confirmed.delete(f.candidate.runId);
  assert.equal(await f.check(), null);
  f.confirmAll();
  f.confirmed.delete(f.baseline.runId);
  assert.equal(await f.check(), null);
  f.confirmAll();
  assert.deepEqual(await f.check(), f.expected);
});

test('pending state cannot substitute release predecessors, exact terminal data, or chronology', async t => {
  const f = await fixture(t);
  for (const value of [f.baseline, f.candidate, f.restored]) await f.add(value);
  f.setLive(f.restored.release);
  for (const [runId, changed] of [
    [f.restored.runId, { previous: pointer(f.baseline.release) }],
    [f.restored.runId, { confirmedAt: 99 }],
    [f.restored.runId, { previous: { ...pointer(f.candidate.release), name: f.candidate.release.name.replace('r730-signed', 'live') } }],
    [f.candidate.runId, { previous: { ...pointer(f.baseline.release), version: f.candidate.release.version } }],
    [f.candidate.runId, { release: { ...f.candidate.release, message: f.baseline.release.message } }],
    [f.baseline.runId, { archiveSha256: f.candidate.archiveSha256 }],
    [f.baseline.runId, { confirmedAt: 102 }],
    [f.baseline.runId, { confirmedAt: 0 }],
    [f.baseline.runId, { unexpected: true }],
  ]) {
    f.confirmAll();
    f.confirmed.set(runId, { ...f.confirmed.get(runId), ...changed });
    assert.equal(await f.check(), null);
  }
  f.confirmAll();
  assert.deepEqual(await f.check(), f.expected);
});

test('equivalent Firebase aliases are canonicalized only for the pinned site and channel', async t => {
  const f = await fixture(t);
  const candidate = { ...f.candidate, release: { ...f.candidate.release, name: alias(f.candidate.release.name) } };
  for (const value of [f.baseline, candidate, f.restored]) await f.add(value);
  f.setLive({ ...f.restored.release, name: alias(f.restored.release.name) });
  f.confirmAll();
  f.confirmed.set(f.restored.runId, confirmation({ ...f.restored, release: { ...f.restored.release,
    name: alias(f.restored.release.name) } }, 101, pointer(f.candidate.release)));
  assert.deepEqual(await f.check(), f.expected);
  assert.deepEqual(f.confirmationReads, [f.restored.runId, f.candidate.runId, f.baseline.runId]);
  assert.deepEqual(pdfPreviewRollbackProof(f.expected), f.expected);
  assert.throws(() => pdfPreviewRollbackProof({ ...f.expected, stageRelease: alias(f.expected.stageRelease) }), /verified PDF/);
  assert.throws(() => pdfPreviewRollbackProof({ ...f.expected, stageRelease: f.expected.restoredRelease }), /verified PDF/);
  f.setLive({ ...f.restored.release, name: f.restored.release.name.replace('r730-signed', 'other') });
  assert.equal(await f.check(), null);
  f.setLive({ ...f.restored.release, name: f.restored.release.name.replace('cheaply-pdf-preview', 'other-site') });
  assert.equal(await f.check(), null);
});

test('a provider release change during confirmation blocks proof', async t => {
  const f = await fixture(t);
  for (const value of [f.baseline, f.candidate, f.restored]) await f.add(value);
  f.confirmAll();
  f.setLive(() => f.hostingReads.length === 1 ? f.restored.release : f.candidate.release);
  assert.equal(await f.check(), null);
  assert.equal(f.hostingReads.length, 2);
});
