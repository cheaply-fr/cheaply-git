import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { createPhotoHostingReader } from './photo-hosting-reader.mjs';

const token = 'ya29.fixture-hosting-token-value';
const channelApi = 'https://firebasehosting.googleapis.com/v1beta1/sites/photoeditor-cheaply/channels';
const liveUrl = `${channelApi}/live`;
const previewUrl = `${channelApi}/r730-photo-rehearsal`;
const requestHeaders = {
  Accept: 'application/json', Authorization: `Bearer ${token}`, 'x-goog-user-project': 'photoeditor-cheaply',
};
const start = Date.parse('2026-12-14T01:00:00.000Z');
const elsewhere = 'https://collector.example/photo';
const providerText = 'PERMISSION_DENIED for projects/123456789 ya29.provider-detail';
const unavailable = 'Photo Hosting readback is unavailable';
const unexpected = 'Photo Hosting returned an unexpected channel';
const expired = 'Photo Hosting preview channel does not have a future expiry';
const noCredential = 'Photo Hosting credentials are unavailable';
const version = character => `sites/photoeditor-cheaply/versions/${character.repeat(16)}`;
const live = { name: 'sites/photoeditor-cheaply/channels/live/releases/90', version: version('1'), message: '' };
const preview = {
  name: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/103', version: version('2'),
  message: `Cheaply Photo rollback ${'f'.repeat(32)}`,
};
const previewExpiresAt = '2026-12-20T01:00:00.123Z';
const observed = { live, preview, previewExpiresAt };
const publisher = { email: 'publisher@photoeditor-cheaply.iam.gserviceaccount.com' };
// Provider channels carry fields the reader must neither return nor follow.
const provider = {
  live: {
    name: 'sites/photoeditor-cheaply/channels/live', url: 'https://photoeditor-cheaply.web.app',
    createTime: '2025-01-01T00:00:00Z', updateTime: '2026-12-01T09:00:00.000000Z', retainedReleaseCount: 10,
    release: {
      name: live.name, type: 'DEPLOY', releaseTime: '2026-12-01T09:00:00.000000Z', releaseUser: publisher,
      version: {
        name: live.version, status: 'FINALIZED', labels: { 'deployment-tool': 'fixture-label-value' },
        config: { headers: [{ glob: '**', headers: { 'Cache-Control': 'no-cache' } }] },
        createUser: publisher, fileCount: '42', versionBytes: '1048576',
      },
    },
  },
  preview: {
    name: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal',
    url: 'https://photoeditor-cheaply--r730-photo-rehearsal-k4x2b9qz.web.app',
    expireTime: '2026-12-20T01:00:00.123456789Z', labels: { purpose: 'fixture-label-value' }, retainedReleaseCount: 1,
    release: {
      name: preview.name, type: 'DEPLOY', message: preview.message, releaseUser: publisher,
      version: { name: preview.version, status: 'FINALIZED', createUser: publisher, fileCount: '40' },
    },
  },
};
const jsonHeaders = { 'content-type': 'application/json; charset=UTF-8' };
const json = (body, init) => new Response(JSON.stringify(body), { headers: jsonHeaders, ...init });
const flush = () => new Promise(resolve => setImmediate(resolve));
// Like fetch, a request that never answers rejects once its signal aborts.
const unanswered = init => new Promise((resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
});

function fixture(t) {
  const calls = [];
  const world = {};
  const reset = () => {
    calls.length = 0;
    Object.assign(world, { token, tokenReads: 0, time: start, channels: structuredClone(provider), respond: {} });
  };
  reset();
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network access'); });
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const config = {
    async readHostingToken() {
      world.tokenReads += 1;
      return world.token;
    },
    async fetchImpl(url, init) {
      calls.push({ url, init });
      if (world.respond[url]) return world.respond[url](init);
      if (url === liveUrl) return json(world.channels.live);
      if (url === previewUrl) return json(world.channels.preview);
      throw new Error('unexpected destination');
    },
    now: () => world.time,
  };
  return { calls, world, config, reset, read: createPhotoHostingReader(config) };
}

async function refused(pending, message, ...secrets) {
  const error = await pending.then(() => assert.fail('Photo Hosting readback did not fail closed'), failure => failure);
  assert.equal(Object.getPrototypeOf(error), Error.prototype);
  assert.equal(error.message, message);
  assert.equal(Object.hasOwn(error, 'cause'), false);
  assert.deepEqual(Object.keys(error), []);
  const text = `${error.stack}\n${inspect(error)}`;
  for (const secret of [token, providerText, ...secrets]) assert.equal(text.includes(secret), false, secret);
}

test('reads both pinned channels with one bounded token and returns only their receipts', async t => {
  const { read, calls, world } = fixture(t);
  const first = await read();
  assert.deepEqual(first, observed);
  assert.equal(world.tokenReads, 1);
  assert.deepEqual(calls.map(call => call.url), [liveUrl, previewUrl]);
  for (const { init } of calls) {
    assert.deepEqual(Object.keys(init).sort(), ['cache', 'headers', 'method', 'redirect', 'signal']);
    assert.deepEqual([init.method, init.redirect, init.cache, init.signal instanceof AbortSignal], ['GET', 'error', 'no-store', true]);
    assert.deepEqual(init.headers, requestHeaders);
  }
  const text = JSON.stringify(first);
  for (const detail of [token, publisher.email, 'web.app', 'fixture-label-value', 'FINALIZED', 'DEPLOY', '456789Z']) {
    assert.equal(text.includes(detail), false, detail);
  }

  // Every baseline read obtains a fresh token, and provider messages are kept verbatim.
  const rotated = 'ya29.fixture-rotated-hosting-token';
  const message = 'Déploiement « 0.2.2064 » '.padEnd(1024, 'x');
  world.token = rotated;
  Object.assign(world.channels.live.release, { type: 'ROLLBACK', message });
  delete world.channels.preview.release.message;
  assert.deepEqual(await read(), { live: { ...live, message }, preview: { ...preview, message: '' }, previewExpiresAt });
  assert.equal(world.tokenReads, 2);
  assert.deepEqual(calls.slice(2).map(call => [call.url, call.init.headers.Authorization]),
    [[liveUrl, `Bearer ${rotated}`], [previewUrl, `Bearer ${rotated}`]]);
});

test('ignores caller scope and never fetches a destination named by the provider', async t => {
  const { read, calls, world, reset } = fixture(t);
  world.channels.live.url = elsewhere;
  world.channels.preview.nextPageToken = elsewhere;
  world.channels.preview.release.version.config = { redirects: [{ glob: '/**', location: elsewhere, type: 302 }] };
  world.respond[previewUrl] = () => json(world.channels.preview, { headers: { ...jsonHeaders, location: elsewhere } });
  const scope = { repositoryId: 3, targetId: 'photo-production', site: 'other-site', channel: 'live', url: elsewhere };
  assert.deepEqual(await read(scope, elsewhere), observed);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.headers]),
    [[liveUrl, requestHeaders], [previewUrl, requestHeaders]]);

  // Fetch refuses redirects itself. A followed or returned redirect is refused as well.
  for (const respond of [
    () => Promise.reject(new TypeError('fetch failed', { cause: new Error(`redirect to ${elsewhere}`) })),
    () => new Response(null, { status: 302, headers: { location: elsewhere } }),
    () => Object.defineProperty(json(provider.preview), 'redirected', { value: true }),
  ]) {
    reset();
    world.respond[previewUrl] = respond;
    await refused(read(), unavailable, elsewhere);
    assert.deepEqual(calls.map(call => call.url), [liveUrl, previewUrl]);
  }
});

test('fails closed on channel, release, version, or message drift in either channel', async t => {
  const { read, calls, world, reset } = fixture(t);
  const otherSite = 'sites/other-site/channels/r730-photo-rehearsal';
  for (const change of [
    channels => { channels.live.name = channels.preview.name; },
    channels => { channels.preview.name = channels.live.name; },
    channels => { channels.preview.name = otherSite; },
    channels => { channels.live.name = `${providerText} ${token}`; },
    channels => { delete channels.live.name; },
    channels => { delete channels.preview.release; },
    channels => { channels.live.release = null; },
    channels => { channels.preview.release = [channels.preview.release]; },
    channels => { channels.live.release.name = 'sites/photoeditor-cheaply/releases/90'; },
    channels => { channels.live.release.name = preview.name; },
    channels => { channels.preview.release.name = live.name; },
    channels => { channels.preview.release.name = `${otherSite}/releases/103`; },
    channels => { channels.preview.release.name = `${preview.name.slice(0, -3)}0103`; },
    channels => { channels.live.release.type = 'SITE_DISABLE'; delete channels.live.release.version; },
    channels => { channels.live.release.type = 'SITE_DISABLE'; },
    channels => { channels.preview.release.type = 'deploy'; },
    channels => { delete channels.preview.release.type; },
    channels => { delete channels.live.release.version; },
    channels => { channels.live.release.version = live.version; },
    channels => { channels.preview.release.version.name = `sites/other-site/versions/${'2'.repeat(16)}`; },
    channels => { channels.preview.release.version.name = version('A'); },
    channels => { channels.preview.release.version.name = preview.version.slice(0, -1); },
    channels => { channels.live.release.version.status = 'CREATED'; },
    channels => { channels.live.release.version.status = 'EXPIRED'; },
    channels => { delete channels.preview.release.version.status; },
    channels => { channels.preview.release.message = null; },
    channels => { channels.preview.release.message = 7; },
    channels => { channels.live.release.message = 'x'.repeat(1025); },
    channels => { channels.live = [channels.live]; },
    channels => { channels.preview = null; },
    channels => { channels.preview = channels.preview.name; },
  ]) {
    reset();
    change(world.channels);
    await refused(read(), unexpected);
    assert.deepEqual(calls.map(call => call.url), [liveUrl, previewUrl]);
  }
});

test('requires a finite future preview expiry in Google timestamp form', async t => {
  const { read, world, reset } = fixture(t);
  for (const [expireTime, expected] of [
    ['2026-12-20T01:00:00Z', '2026-12-20T01:00:00.000Z'],
    ['2026-12-14T01:00:00.5Z', '2026-12-14T01:00:00.500Z'],
    ['2026-12-14T01:00:00.001999Z', '2026-12-14T01:00:00.001Z'],
    ['2026-12-31T23:59:59.999999999Z', '2026-12-31T23:59:59.999Z'],
    ['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z'],
  ]) {
    reset();
    world.channels.preview.expireTime = expireTime;
    assert.deepEqual(await read(), { ...observed, previewExpiresAt: new Date(expected).toISOString() });
  }
  for (const expireTime of [
    undefined, null, '', 1797800000000, 'Infinity', '2026-12-20', '2026-12-20T01:00:00', '2026-12-20T01:00:00+00:00',
    '2026-12-20T02:00:00.000+01:00', '2026-12-20t01:00:00z', '2026-12-20 01:00:00Z', '2026-12-20T01:00:00.Z',
    '2026-12-20T01:00:00.1234567890Z', '+002026-12-20T01:00:00Z', '2026-12-20T01:00:00Z ', '2027-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z', '2026-12-00T00:00:00Z', '2026-12-20T24:00:00Z', '2026-12-20T01:60:00Z',
    '2026-12-20T01:00:60Z',
    // Now, earlier, or sub-millisecond precision that truncates to now.
    '2026-12-14T01:00:00Z', '2026-12-14T00:59:59.999Z', '2026-12-14T01:00:00.000999Z', '2020-01-01T00:00:00Z',
  ]) {
    reset();
    world.channels.preview.expireTime = expireTime;
    await refused(read(), expired);
  }

  // The expiry is compared with the clock after both reads complete.
  reset();
  world.channels.preview.expireTime = '2026-12-14T01:00:05Z';
  world.respond[previewUrl] = () => {
    world.time += 5000;
    return json(world.channels.preview);
  };
  await refused(read(), expired);
});

test('fails closed unless both reads return a successful JSON channel', async t => {
  const { read, calls, world, reset } = fixture(t);
  const providerError = status => json({
    error: { code: status, message: `${providerText} ${token}`, status: 'PERMISSION_DENIED' },
  }, { status });
  for (const url of [liveUrl, previewUrl]) {
    const channel = url === liveUrl ? provider.live : provider.preview;
    for (const respond of [
      ...[400, 401, 403, 404, 429, 500, 503].map(status => () => providerError(status)),
      () => json(channel, { status: 203 }),
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error(providerText) })),
      () => Promise.reject(new Error(`socket closed after Authorization: Bearer ${token}`)),
      () => null,
      () => json(channel, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      () => new Response(new TextEncoder().encode(JSON.stringify(channel))),
      () => new Response('{', { headers: jsonHeaders }),
      () => new Response('', { headers: jsonHeaders }),
      () => new Response(null, { headers: jsonHeaders }),
      () => new Response(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), { headers: jsonHeaders }),
      () => ({ status: 200, redirected: false, headers: new Headers(jsonHeaders), body: [JSON.stringify(channel)] }),
    ]) {
      reset();
      world.respond[url] = respond;
      await refused(read(), unavailable);
      assert.deepEqual(calls.map(call => call.url), [liveUrl, previewUrl]);
    }
  }

  // A failed channel aborts its sibling instead of waiting for it.
  reset();
  world.respond[liveUrl] = unanswered;
  world.respond[previewUrl] = () => providerError(503);
  await refused(read(), unavailable);
  assert.ok(calls.every(call => call.init.signal.aborted));
});

test('bounds each channel body to 128 KiB and both reads to a shared 15 second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { read, calls, world, reset } = fixture(t);
  const padded = bytes => {
    const channel = { ...provider.preview, labels: { padding: '' } };
    channel.labels.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(channel)));
    return JSON.stringify(channel);
  };
  world.respond[previewUrl] = () => new Response(padded(128 * 1024), { headers: jsonHeaders });
  assert.deepEqual(await read(), observed);
  reset();
  world.respond[previewUrl] = () => new Response(padded(128 * 1024 + 1), { headers: jsonHeaders });
  await refused(read(), unavailable);

  reset();
  let pulls = 0;
  let cancelled = false;
  world.respond[liveUrl] = () => new Response(new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
    },
    cancel() { cancelled = true; },
  }), { headers: jsonHeaders });
  await refused(read(), unavailable);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 12, `read ${pulls} chunks`);

  // Headers that never arrive, or a body that stops, end at the deadline and abort both requests.
  const stalledBody = init => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"name":'));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: jsonHeaders });
  for (const [url, respond] of [[previewUrl, unanswered], [liveUrl, stalledBody]]) {
    reset();
    world.respond[url] = respond;
    let settled = false;
    const pending = read().finally(() => { settled = true; });
    await flush();
    assert.equal(calls.length, 2);
    t.mock.timers.tick(14_999);
    await flush();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await refused(pending, unavailable);
    assert.ok(calls.every(call => call.init.signal.aborted));
  }
});

test('sends no request without a usable token and never echoes the token reader failure', async t => {
  const { read, calls, world, config } = fixture(t);
  for (const value of [
    undefined, null, 42, { token }, '', 'a'.repeat(19), 'a'.repeat(8193), `${token}\n`, ` ${token}`,
    `Bearer ${token}`, `${token}\r\nx-goog-user-project: other-project`,
  ]) {
    world.token = value;
    await refused(read(), noCredential);
  }
  const failing = createPhotoHostingReader({
    ...config, readHostingToken: async () => { throw new Error(`metadata server rejected ${token}`); },
  });
  await refused(failing(), noCredential);
  assert.deepEqual(calls, []);

  for (const value of ['a'.repeat(20), 'a'.repeat(8192)]) {
    world.token = value;
    assert.deepEqual(await read(), observed);
  }
  assert.deepEqual(calls.map(call => call.init.headers.Authorization),
    ['a'.repeat(20), 'a'.repeat(20), 'a'.repeat(8192), 'a'.repeat(8192)].map(value => `Bearer ${value}`));
});

test('requires trusted callbacks and otherwise uses the host fetch and clock', async t => {
  const readHostingToken = async () => token;
  for (const override of [
    { readHostingToken: undefined }, { readHostingToken: token }, { fetchImpl: null }, { fetchImpl: liveUrl },
    { now: null }, { now: start },
  ]) {
    assert.throws(() => createPhotoHostingReader({ readHostingToken, ...override }), {
      name: 'TypeError', message: 'Photo Hosting readback requires a protected token reader, fetch, and clock',
    });
  }
  assert.throws(() => createPhotoHostingReader(), TypeError);

  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return json(url === liveUrl ? provider.live : provider.preview);
  });
  t.mock.method(Date, 'now', () => start);
  const read = createPhotoHostingReader({ readHostingToken });
  assert.deepEqual(await read(), observed);
  assert.deepEqual(urls, [liveUrl, previewUrl]);
});
