import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPdfPreviewRollbackReader } from './pdf-preview-acceptance.mjs';

const channel = 'sites/cheaply-pdf-preview/channels/r730-signed';
const origin = 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app';
const projectNumber = '335982786296';
const receipt = (id, digit, rollback = false) => ({
  scope: 'preview', channel, origin, projectNumber,
  runId: rollback ? 'rollback:ce685147-c580-42af-bf04-4ac471b24ac6' : `cheaply-git:${id}:1`,
  revision: digit.repeat(40), archiveSha256: digit.repeat(64),
  release: { name: `${channel}/releases/${id}`, version: `sites/cheaply-pdf-preview/versions/${digit.repeat(16)}`,
    message: `Cheaply PDF ${rollback ? 'rollback' : 'release'} ${digit.repeat(32)}` },
});

test('only two verified stages and a current restore of the exact baseline unlock Photo', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'photo-pdf-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baseline = receipt(30, 'a');
  const candidate = receipt(31, 'b');
  const restored = receipt(32, 'a', true);
  let live = null;
  let hostingReads = 0;
  const check = createPdfPreviewRollbackReader({ directory, async readHosting(target) {
    assert.deepEqual(target, { channel, origin, projectNumber });
    hostingReads++;
    return live;
  } });
  const add = async record => {
    const path = join(directory, record.runId.replaceAll(':', '-'));
    await mkdir(path);
    await writeFile(join(path, 'receipt.json'), JSON.stringify(record));
  };
  assert.equal(await check(), null);
  await add(baseline);
  await add(candidate);
  assert.equal(await check(), null);
  assert.equal(hostingReads, 0);
  await add(restored);
  live = candidate.release;
  assert.equal(await check(), null);
  live = restored.release;
  assert.deepEqual(await check(), { stageRelease: candidate.release.name, restoredRelease: restored.release.name,
    baselineVersion: baseline.release.version, restoredVersion: restored.release.version });
});
