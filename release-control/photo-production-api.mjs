import { timingSafeEqual } from 'node:crypto';
import { photoProductionReviewer } from './photo-production-review.mjs';

const origin = 'https://git.cheaply.fr';
const scope = Object.freeze({ repositoryId: 3, targetId: 'photo-preview' });
const maxBody = 1024;
const digest = /^[a-f0-9]{64}$/;
const reviewId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const csrfSecret = /^[\x21-\x7e]{16,512}$/;
const jsonType = /^application\/json(?:;\s*charset=utf-8)?$/i;
const reviewFields = ['id', 'target', 'digest', 'expiresAt', 'version', 'commit', 'runId', 'artifactId', 'sha256',
  'liveCommit', 'liveVersion', 'previewRestoredRelease', 'publisher', 'previewBaselineRelease'];
const statuses = new Map([
  ['method-not-allowed', 405], ['origin-rejected', 403], ['json-required', 415], ['length-required', 411],
  ['body-too-large', 413], ['sign-in-required', 401], ['csrf-rejected', 403], ['invalid-request', 400],
  ['admin-required', 403], ['candidate-changed', 409], ['review-unavailable', 409], ['approval-rejected', 409],
  ['execution-rejected', 409],
  ['evidence-unavailable', 503], ['unavailable', 503],
]);

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const isTarget = value => value === scope.targetId;
const isDigest = value => matches(digest, value);
const reviewRequest = { targetId: isTarget, runId: positiveInt, artifactId: positiveInt, sha256: isDigest };
const approvalRequest = { targetId: isTarget, reviewId: value => matches(reviewId, value), digest: isDigest };

class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const refuse = code => { throw new Refusal(code); };

function sameSecret(expected, submitted) {
  if (!matches(csrfSecret, expected) || typeof submitted !== 'string') return false;
  const known = Buffer.from(expected);
  const offered = Buffer.from(submitted);
  return known.length === offered.length && timingSafeEqual(known, offered);
}

async function readJson(request, fields) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBody) refuse('body-too-large');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { refuse('invalid-request'); }
  const expected = Object.entries(fields);
  if (body === null || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== expected.length ||
      !expected.every(([key, valid]) => Object.hasOwn(body, key) && valid(body[key]))) {
    refuse('invalid-request');
  }
  return body;
}

function send(response, status, text) {
  response.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text), 'X-Content-Type-Options': 'nosniff',
    ...(status === 405 ? { Allow: 'POST' } : {}),
  });
  response.end(text);
}

// Optional transport for the authenticated release-control controller. Browser
// JSON only selects a candidate or a recorded review. The session, current
// repository administration, host observation, and durable decision come from
// trusted callbacks, and no route is handled unless all of them are supplied.
export function createPhotoProductionApi({ readSession, resolveActor, readSnapshot, approvals, executions } = {}) {
  if ([readSession, resolveActor, readSnapshot, approvals?.issue, approvals?.approve]
    .some(dependency => typeof dependency !== 'function')) {
    return async () => false;
  }

  async function admit(request, fields) {
    const { headers } = request;
    if (request.method !== 'POST') refuse('method-not-allowed');
    if (headers.origin !== origin || (headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin') {
      refuse('origin-rejected');
    }
    if (!matches(jsonType, headers['content-type'])) refuse('json-required');
    if (headers['content-length'] === undefined) refuse('length-required');
    if (!/^[0-9]{1,4}$/.test(headers['content-length']) || Number(headers['content-length']) > maxBody) {
      refuse('body-too-large');
    }
    let session;
    try { session = await readSession(request); } catch { refuse('unavailable'); }
    if (!session) refuse('sign-in-required');
    if (!sameSecret(session.csrfToken, headers['x-csrf-token'])) refuse('csrf-rejected');
    const body = await readJson(request, fields);
    let actor;
    try { actor = await resolveActor({ session, repositoryId: scope.repositoryId }); } catch { refuse('unavailable'); }
    if (!actor) refuse('sign-in-required');
    try { actor = { ...photoProductionReviewer(actor), repositoryAdmin: true }; } catch { refuse('admin-required'); }
    return { body, actor };
  }

  async function observe() {
    try { return await readSnapshot(scope); } catch { return undefined; }
  }

  async function review({ body, actor }) {
    // The host has already verified this observation. The browser selection
    // must still name the same candidate before a review is issued.
    const snapshot = await observe();
    if (!snapshot) refuse('evidence-unavailable');
    const candidate = snapshot.approval;
    if (candidate?.runId !== body.runId || candidate.artifactId !== body.artifactId ||
        candidate.zipSha256 !== body.sha256) {
      refuse('candidate-changed');
    }
    let issued;
    try { issued = await approvals.issue({ snapshot, actor }); } catch { refuse('review-unavailable'); }
    return Object.fromEntries(reviewFields.map(key => [key, issued[key]]));
  }

  async function approve({ body, actor }) {
    // Storage returns a committed receipt before it checks evidence, so a lost
    // response is recoverable even when the host has no current observation.
    const snapshot = await observe();
    let receipt;
    try {
      receipt = await approvals.approve({ reviewId: body.reviewId, digest: body.digest, actor, snapshot });
    } catch { refuse(snapshot ? 'approval-rejected' : 'evidence-unavailable'); }
    if (receipt?.reviewId !== body.reviewId || receipt.status !== 'approved' ||
        !Number.isSafeInteger(receipt.approvedAt)) {
      refuse('unavailable');
    }
    return { reviewId: receipt.reviewId, status: 'approved', approvedAt: receipt.approvedAt };
  }

  async function enqueue({ body, actor }) {
    let receipt;
    try { receipt = await executions.enqueue({ reviewId: body.reviewId, digest: body.digest, actor }); }
    catch { refuse('execution-rejected'); }
    if (receipt?.reviewId !== body.reviewId || receipt.status !== 'queued') refuse('unavailable');
    return { reviewId: receipt.reviewId, status: 'queued' };
  }

  const routes = new Map([
    ['/release-control/api/production/review', [reviewRequest, review, 200]],
    ['/release-control/api/production/approvals', [approvalRequest, approve, 200]],
  ]);
  if (typeof executions?.enqueue === 'function') {
    routes.set('/release-control/api/production/executions', [approvalRequest, enqueue, 202]);
  }

  // Resolves false for any other route so the controller can continue routing.
  return async function handlePhotoProductionRequest(request, response) {
    const route = routes.get(request.url);
    if (!route) return false;
    const [fields, act, successStatus] = route;
    let status = successStatus;
    let text;
    try {
      text = JSON.stringify(await act(await admit(request, fields)));
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 'unavailable';
      status = statuses.get(code);
      text = JSON.stringify({ error: code });
    }
    send(response, status, text);
    return true;
  };
}
