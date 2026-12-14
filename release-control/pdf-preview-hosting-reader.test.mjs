import test from 'node:test';
import assert from 'node:assert/strict';
import { createPdfPreviewHostingReader } from './pdf-preview-hosting-reader.mjs';

const scope = {
  projectNumber: '335982786296',
  channel: 'sites/cheaply-pdf-preview/channels/r730-signed',
  origin: 'https://cheaply-pdf-preview--r730-signed-1341tztf.web.app',
};
const now = () => Date.parse('2026-12-14T11:38:00Z');
const readToken = async () => 'host-read-only-fixture-token';
const version = 'sites/cheaply-pdf-preview/versions/0123456789abcdef';
const message = `Cheaply PDF rollback ${'a'.repeat(32)}`;
const receipt = { name: `${scope.channel}/releases/1797248280000`, version, message };
const reply = {
  name: scope.channel, url: `${scope.origin}/`, expireTime: '2026-12-15T11:38:00.123456Z',
  release: { name: receipt.name, type: 'DEPLOY', version: { name: version, status: 'FINALIZED' }, message },
};

test('reads the exact isolated PDF channel with a bounded read credential', async () => {
  let calls = 0;
  const reader = createPdfPreviewHostingReader({ readToken, now,
    readChannel: async (token, signal) => {
      assert.equal(token, await readToken());
      assert.ok(signal instanceof AbortSignal);
      calls++;
      return reply;
    },
  });
  assert.deepEqual(await reader(scope), receipt);
  for (const other of [{ ...scope, channel: 'sites/cheaply-pdf-preview/channels/live' },
    { ...scope, projectNumber: '111111111111' }, { ...scope, origin: 'https://example.com' }]) {
    await assert.rejects(reader(other), /readback is unavailable/);
  }
  assert.equal(calls, 1);
});

test('an expired or foreign channel, unfinalized version, or ordinary publish does not satisfy the rollback gate', async () => {
  for (const response of [
    { ...reply, expireTime: '2026-12-13T23:59:59Z' },
    { ...reply, url: 'https://pdf-editor-cheaply.web.app' },
    { ...reply, release: { ...reply.release, name: 'sites/cheaply-pdf-preview/channels/live/releases/1797248280000' } },
    { ...reply, release: { ...reply.release, message: `Cheaply PDF release ${'a'.repeat(32)}` } },
    { ...reply, release: { ...reply.release, version: { name: version, status: 'CREATED' } } },
  ]) {
    const reader = createPdfPreviewHostingReader({ readToken, now, readChannel: async () => response });
    await assert.rejects(reader(scope), /readback is unavailable/);
  }
});

test('accepts a site-scoped alias returned from the pinned preview channel', async () => {
  const name = 'sites/cheaply-pdf-preview/releases/1797248280000';
  const reader = createPdfPreviewHostingReader({ readToken, now,
    readChannel: async () => ({ ...reply, release: { ...reply.release, name } }),
  });
  assert.deepEqual(await reader(scope), { ...receipt, name });
});

test('malformed provider credentials and exception details stay private', async () => {
  const rejected = createPdfPreviewHostingReader({ now, readToken: async () => 'short',
    readChannel: async () => assert.fail('invalid credential must stop before an HTTP request'),
  });
  await assert.rejects(rejected(scope), /readback is unavailable/);
  const reader = createPdfPreviewHostingReader({ readToken, now,
    readChannel: async () => { throw new Error(await readToken()); },
  });
  await assert.rejects(reader(scope), error => error.message === 'Verified PDF Hosting rollback readback is unavailable');
});
