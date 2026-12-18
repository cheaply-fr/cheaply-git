import { createServer } from 'node:http';
import { WebhookAuthenticationError } from './webhook-auth.mjs';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const ROUTE = '/github/webhook';

function sendJson(response, statusCode, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

async function readBoundedBody(request, maximum) {
  const rawLength = request.headers['content-length'];
  if (rawLength !== undefined) {
    if (!/^\d+$/.test(rawLength) || Number(rawLength) > maximum) {
      request.resume();
      return null;
    }
  }
  const chunks = [];
  let length = 0;
  let exceeded = false;
  for await (const chunk of request) {
    if (exceeded) continue;
    length += chunk.length;
    if (length > maximum) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  return exceeded ? null : Buffer.concat(chunks, length);
}

function isAuthenticationFailure(error) {
  return error instanceof WebhookAuthenticationError;
}

export function createGitHubWebhookServer({ webhookSecret, processDelivery, maxBodyBytes = DEFAULT_MAX_BODY_BYTES }) {
  if (typeof webhookSecret !== 'string' || webhookSecret.length < 32) {
    throw new TypeError('A sufficiently strong webhook secret must be injected by the protected secret reader.');
  }
  if (typeof processDelivery !== 'function') {
    throw new TypeError('A trusted delivery processor is required.');
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 10 * 1024 * 1024) {
    throw new TypeError('Webhook body limit must be between 1 KiB and 10 MiB.');
  }

  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      sendJson(response, 200, { status: 'ok' });
      return;
    }
    if (request.method !== 'POST' || request.url !== ROUTE) {
      sendJson(response, request.method === 'POST' ? 404 : 405, { error: 'not_found' });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      sendJson(response, 415, { error: 'unsupported_media_type' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBoundedBody(request, maxBodyBytes);
    } catch {
      sendJson(response, 400, { error: 'invalid_request_body' });
      return;
    }
    if (!rawBody) {
      sendJson(response, 413, { error: 'request_too_large' });
      return;
    }

    try {
      const result = await processDelivery({
        rawBody,
        signature: request.headers['x-hub-signature-256'],
        event: request.headers['x-github-event'],
        deliveryId: request.headers['x-github-delivery'],
        webhookSecret,
      });
      if (!result || !['queued', 'duplicate', 'ignored', 'revoked'].includes(result.status)) {
        sendJson(response, 503, { error: 'delivery_not_durably_recorded' });
        return;
      }
      sendJson(response, result.status === 'queued' ? 202 : 200, {
        status: result.status,
        deliveryId: result.deliveryId ?? request.headers['x-github-delivery'],
      });
    } catch (error) {
      if (isAuthenticationFailure(error)) {
        sendJson(response, 401, { error: 'webhook_authentication_failed' });
        return;
      }
      if (error && typeof error.code === 'string' &&
          ['repository_not_private', 'repository_not_installed', 'repository_not_approved',
            'selection_not_private', 'repository_ineligible', 'binding_mismatch', 'fork_not_supported',
            'event_not_scheduled', 'invalid_commit', 'missing_identity', 'installation_suspended'].includes(error.code)) {
        sendJson(response, 403, { error: 'source_not_authorized' });
        return;
      }
      sendJson(response, 503, { error: 'delivery_processing_unavailable' });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
