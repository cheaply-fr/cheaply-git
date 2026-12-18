import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createGitHubWebhookServer } from './webhook-server.mjs';
import { parseVerifiedGitHubDelivery } from './webhook-auth.mjs';

const secret = 'fixture-webhook-secret-with-sufficient-length-123456';
const deliveryId = '4c4a4b95-52d3-4f4f-9f35-5ddffceca600';
const payload = Buffer.from('{"action":"opened","repository":{"id":17,"private":true}}');

async function fixture(t, processDelivery, maxBodyBytes = 1024 * 1024) {
  const server = createGitHubWebhookServer({ webhookSecret: secret, processDelivery, maxBodyBytes });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}/github/webhook`;
}

function headers(rawBody = payload, signatureOverride) {
  return {
    'content-type': 'application/json',
    'x-github-delivery': deliveryId,
    'x-github-event': 'pull_request',
    'x-hub-signature-256': signatureOverride ??
      `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`,
  };
}

function processor(status = 'queued') {
  return async (request) => {
    parseVerifiedGitHubDelivery({ ...request, secret: request.webhookSecret });
    return { status, deliveryId: request.deliveryId };
  };
}

test('accepts a signed JSON event and returns a no-store receipt', async (t) => {
  let calls = 0;
  const url = await fixture(t, async (request) => { calls++; return processor()(request); });
  const response = await fetch(url, { method: 'POST', headers: headers(), body: payload });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { status: 'queued', deliveryId });
  assert.equal(calls, 1);
});

test('duplicate receipts return 200 and never claim a new enqueue in the server', async (t) => {
  const url = await fixture(t, processor('duplicate'));
  const response = await fetch(url, { method: 'POST', headers: headers(), body: payload });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'duplicate', deliveryId });
});

test('rejects forged signatures before durable processing and hides error detail', async (t) => {
  let called = false;
  const url = await fixture(t, async (request) => {
    parseVerifiedGitHubDelivery({ ...request, secret: request.webhookSecret });
    called = true;
    return { status: 'queued', deliveryId: request.deliveryId };
  });
  const response = await fetch(url, {
    method: 'POST', headers: headers(payload, `sha256=${'0'.repeat(64)}`), body: payload,
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'webhook_authentication_failed' });
  assert.equal(called, false);
});

test('rejects wrong path, method, media type, and oversized declared body', async (t) => {
  const url = await fixture(t, processor(), 1024);
  const wrongPath = await fetch(url.replace('/github/webhook', '/other'), { method: 'POST', headers: headers(), body: payload });
  assert.equal(wrongPath.status, 404);
  const wrongMethod = await fetch(url, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  const wrongType = await fetch(url, { method: 'POST', headers: { ...headers(), 'content-type': 'text/plain' }, body: payload });
  assert.equal(wrongType.status, 415);
  const largeBody = Buffer.alloc(1025, 65);
  const tooLarge = await fetch(url, { method: 'POST', headers: headers(largeBody), body: largeBody });
  assert.equal(tooLarge.status, 413);
});

test('returns a generic retryable response when durable processing cannot confirm outcome', async (t) => {
  const url = await fixture(t, async () => { throw new Error('private database details'); });
  const response = await fetch(url, { method: 'POST', headers: headers(), body: payload });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'delivery_processing_unavailable' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('fails closed at startup for missing secrets or unbounded body configuration', () => {
  assert.throws(() => createGitHubWebhookServer({ webhookSecret: 'short', processDelivery: processor() }));
  assert.throws(() => createGitHubWebhookServer({ webhookSecret: secret }));
  assert.throws(() => createGitHubWebhookServer({ webhookSecret: secret, processDelivery: processor(), maxBodyBytes: 100_000_000 }));
});
