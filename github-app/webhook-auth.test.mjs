import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  parseVerifiedGitHubDelivery,
  verifyGitHubWebhookSignature,
  WebhookAuthenticationError,
} from './webhook-auth.mjs';

const secret = 'fixture-webhook-secret-with-sufficient-length-123456';
const body = Buffer.from('{"action":"opened","repository":{"id":17,"private":true}}');
const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function rejectsCode(fn, code) {
  assert.throws(fn, (error) => error instanceof WebhookAuthenticationError && error.code === code);
}

test('verifies HMAC-SHA256 against the exact raw body', () => {
  assert.equal(verifyGitHubWebhookSignature(body, signature, secret), true);
});

test('rejects changed body, wrong secret and malformed/missing signatures', () => {
  rejectsCode(() => verifyGitHubWebhookSignature(Buffer.from(`${body} `), signature, secret), 'signature_mismatch');
  rejectsCode(() => verifyGitHubWebhookSignature(body, signature, `${secret}wrong`), 'signature_mismatch');
  rejectsCode(() => verifyGitHubWebhookSignature(body, 'sha1=deadbeef', secret), 'invalid_signature_format');
  rejectsCode(() => verifyGitHubWebhookSignature(body, undefined, secret), 'missing_signature');
  rejectsCode(() => verifyGitHubWebhookSignature(body, signature, 'short'), 'invalid_secret');
  rejectsCode(() => verifyGitHubWebhookSignature(body.toString(), signature, secret), 'invalid_raw_body');
});

test('verifies before parsing and returns delivery identity with payload', () => {
  const result = parseVerifiedGitHubDelivery({
    rawBody: body, signature, event: 'pull_request', deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', secret,
  });
  assert.equal(result.event, 'pull_request');
  assert.equal(result.deliveryId, '4c4a4b95-52d3-4f4f-9f35-5ddffceca600');
  assert.equal(result.payload.repository.private, true);
});

test('rejects invalid headers and signed invalid JSON', () => {
  const validSignature = (bytes) => `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`;
  rejectsCode(() => parseVerifiedGitHubDelivery({
    rawBody: body, signature, event: 'push\n', deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', secret,
  }), 'invalid_event_header');
  rejectsCode(() => parseVerifiedGitHubDelivery({
    rawBody: body, signature, event: 'push', deliveryId: 'not-a-guid!', secret,
  }), 'invalid_delivery_id');
  const malformed = Buffer.from('{broken');
  rejectsCode(() => parseVerifiedGitHubDelivery({
    rawBody: malformed, signature: validSignature(malformed), event: 'push',
    deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', secret,
  }), 'invalid_json');
  const array = Buffer.from('[]');
  rejectsCode(() => parseVerifiedGitHubDelivery({
    rawBody: array, signature: validSignature(array), event: 'push',
    deliveryId: '4c4a4b95-52d3-4f4f-9f35-5ddffceca600', secret,
  }), 'invalid_payload');
});
