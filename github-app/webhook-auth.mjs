import { createHmac, timingSafeEqual } from 'node:crypto';

const SIGNATURE_PATTERN = /^sha256=([a-f0-9]{64})$/i;
const DELIVERY_PATTERN = /^[0-9a-f-]{16,80}$/i;
const EVENT_PATTERN = /^[a-z_]{1,64}$/;

export class WebhookAuthenticationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebhookAuthenticationError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new WebhookAuthenticationError(code, message);
}

export function verifyGitHubWebhookSignature(rawBody, signature, secret) {
  if (!Buffer.isBuffer(rawBody)) reject('invalid_raw_body', 'Webhook verification requires the untouched raw request body.');
  if (typeof secret !== 'string' || secret.length < 32) reject('invalid_secret', 'Webhook secret is missing or too short.');
  if (typeof signature !== 'string') reject('missing_signature', 'GitHub webhook signature is missing.');

  const match = SIGNATURE_PATTERN.exec(signature);
  if (!match) reject('invalid_signature_format', 'GitHub webhook signature format is invalid.');
  const supplied = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    reject('signature_mismatch', 'GitHub webhook signature does not match the request body.');
  }
  return true;
}

/** Verify the HMAC before parsing JSON; returned delivery contents remain untrusted. */
export function parseVerifiedGitHubDelivery({ rawBody, signature, event, deliveryId, secret }) {
  verifyGitHubWebhookSignature(rawBody, signature, secret);
  if (typeof event !== 'string' || !EVENT_PATTERN.test(event)) {
    reject('invalid_event_header', 'GitHub webhook event header is invalid.');
  }
  if (typeof deliveryId !== 'string' || !DELIVERY_PATTERN.test(deliveryId)) {
    reject('invalid_delivery_id', 'GitHub webhook delivery ID is invalid.');
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    reject('invalid_json', 'Signed GitHub webhook body is not valid JSON.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    reject('invalid_payload', 'Signed GitHub webhook body must be a JSON object.');
  }

  return Object.freeze({ deliveryId, event, payload });
}
