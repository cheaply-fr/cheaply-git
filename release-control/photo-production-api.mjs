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
const commandRefusals = {
  review: new Set(['invalid-request', 'admin-required', 'candidate-changed', 'review-unavailable', 'evidence-unavailable']),
  approve: new Set(['invalid-request', 'admin-required', 'approval-rejected', 'evidence-unavailable']),
  enqueue: new Set(['invalid-request', 'admin-required', 'execution-rejected']),
};

class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const refuse = code => { throw new Refusal(code); };

function requireBody(body, fields) {
  const expected = Object.entries(fields);
  if (body === null || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== expected.length ||
      !expected.every(([key, valid]) => Object.hasOwn(body, key) && valid(body[key]))) {
    refuse('invalid-request');
  }
  return body;
}

function requireReviewer(value) {
  try { return { ...photoProductionReviewer(value), repositoryAdmin: true }; }
  catch { return refuse('admin-required'); }
}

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
  return requireBody(body, fields);
}

function send(response, status, text) {
  response.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text), 'X-Content-Type-Options': 'nosniff',
    ...(status === 405 ? { Allow: 'POST' } : {}),
  });
  response.end(text);
}

function publicReview(issued) {
  return Object.fromEntries(reviewFields.map(key => [key, issued[key]]));
}

function publicApproval(receipt, requestedReviewId) {
  if (receipt?.reviewId !== requestedReviewId || receipt.status !== 'approved' ||
      !Number.isSafeInteger(receipt.approvedAt)) refuse('unavailable');
  return { reviewId: receipt.reviewId, status: 'approved', approvedAt: receipt.approvedAt };
}

function publicExecution(receipt, requestedReviewId) {
  if (receipt?.reviewId !== requestedReviewId || receipt.status !== 'queued') refuse('unavailable');
  return { reviewId: receipt.reviewId, status: 'queued' };
}

// Host commands receive a controller-verified actor and load their own evidence.
export function createPhotoProductionCommands({ readSnapshot, approvals, executions } = {}) {
  if ([readSnapshot, approvals?.issue, approvals?.approve].some(dependency => typeof dependency !== 'function')) return null;

  async function observe() {
    try { return await readSnapshot(scope); } catch { return undefined; }
  }

  async function review({ body, actor } = {}) {
    const { runId, artifactId, sha256 } = requireBody(body, reviewRequest);
    const reviewer = requireReviewer(actor);
    // The host has already verified this observation. The browser selection
    // must still name the same candidate before a review is issued.
    const snapshot = await observe();
    if (!snapshot) refuse('evidence-unavailable');
    const candidate = snapshot.approval;
    if (candidate?.runId !== runId || candidate.artifactId !== artifactId || candidate.zipSha256 !== sha256) {
      refuse('candidate-changed');
    }
    let issued;
    try { issued = await approvals.issue({ snapshot, actor: reviewer }); } catch { refuse('review-unavailable'); }
    return publicReview(issued);
  }

  async function approve({ body, actor } = {}) {
    const { reviewId: requestedReviewId, digest: reviewDigest } = requireBody(body, approvalRequest);
    const reviewer = requireReviewer(actor);
    // Storage returns a committed receipt before it checks evidence, so a lost
    // response is recoverable even when the host has no current observation.
    const snapshot = await observe();
    let receipt;
    try {
      receipt = await approvals.approve({ reviewId: requestedReviewId, digest: reviewDigest, actor: reviewer, snapshot });
    } catch { refuse(snapshot ? 'approval-rejected' : 'evidence-unavailable'); }
    return publicApproval(receipt, requestedReviewId);
  }

  async function enqueue({ body, actor } = {}) {
    const { reviewId: requestedReviewId, digest: reviewDigest } = requireBody(body, approvalRequest);
    const reviewer = requireReviewer(actor);
    let receipt;
    try { receipt = await executions.enqueue({ reviewId: requestedReviewId, digest: reviewDigest, actor: reviewer }); }
    catch { refuse('execution-rejected'); }
    return { ...publicExecution(receipt, requestedReviewId),
      ...(typeof receipt.created === 'boolean' ? { created: receipt.created } : {}) };
  }

  return Object.freeze({ review, approve, ...(typeof executions?.enqueue === 'function' ? { enqueue } : {}) });
}

// Browser JSON selects a candidate or a recorded review. Only the authenticated
// controller can provide the actor, and production decisions stay on the host.
export function createPhotoProductionApi({ readSession, resolveActor, readSnapshot, approvals, executions,
  commands = createPhotoProductionCommands({ readSnapshot, approvals, executions }) } = {}) {
  if ([readSession, resolveActor, commands?.review, commands?.approve].some(value => typeof value !== 'function')) {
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
    return { body, actor: requireReviewer(actor) };
  }

  async function callHost(action, input) {
    try { return await commands[action](input); }
    catch (error) { return refuse(commandRefusals[action].has(error?.code) ? error.code : 'unavailable'); }
  }

  const routes = new Map([
    ['/release-control/api/production/review', [reviewRequest, 'review', publicReview, 200]],
    ['/release-control/api/production/approvals', [approvalRequest, 'approve', publicApproval, 200]],
  ]);
  if (typeof commands.enqueue === 'function') {
    routes.set('/release-control/api/production/executions', [approvalRequest, 'enqueue', publicExecution, 202]);
  }

  // Resolves false for any other route so the controller can continue routing.
  return async function handlePhotoProductionRequest(request, response) {
    const route = routes.get(request.url);
    if (!route) return false;
    const [fields, action, project, successStatus] = route;
    let status = successStatus;
    let text;
    try {
      const input = await admit(request, fields);
      const requestedReviewId = input.body.reviewId;
      text = JSON.stringify(project(await callHost(action, input), requestedReviewId));
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 'unavailable';
      status = statuses.get(code);
      text = JSON.stringify({ error: code });
    }
    send(response, status, text);
    return true;
  };
}
