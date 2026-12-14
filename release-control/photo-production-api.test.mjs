import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPhotoProductionApi } from './photo-production-api.mjs';
import { openPhotoProductionApprovals } from './photo-production-approvals.mjs';
import { createPhotoProductionExecutor } from './photo-production-executor.mjs';

const reviewPath = '/release-control/api/production/review';
const approvalPath = '/release-control/api/production/approvals';
const executionPath = '/release-control/api/production/executions';
const scope = { repositoryId: 3, targetId: 'photo-preview' };
const start = Date.parse('2026-12-14T01:00:00.000Z');
const csrfToken = 'fixture-csrf-token-0123456789abcdef';
const admin = { id: 8, name: 'ca-12345678-9abc-4def-8123-456789abcdef', repositoryAdmin: true };
const release = id => `sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/${id}`;
const version = character => `sites/photoeditor-cheaply/versions/${character.repeat(16)}`;
const liveBaseline = { name: 'sites/photoeditor-cheaply/channels/live/releases/90', version: version('1'), message: '' };
const liveCommit = 'a'.repeat(40);
const source = {
  repositoryId: 3, runId: 31, artifactId: 23, commit: 'b'.repeat(40), version: '0.3.20',
  zipSha256: 'c'.repeat(64), inputsManifestSha256: 'd'.repeat(64),
};
const staged = { name: release(102), version: version('3'), message: `Cheaply Photo release ${'e'.repeat(32)}` };
const restored = { name: release(103), version: version('2'), message: `Cheaply Photo rollback ${'f'.repeat(32)}` };
const stageRequestId = `photo-${'4'.repeat(64)}`;
// The protected host's verified observation. observedAt follows the fixture clock.
const evidence = {
  publisherIdle: true,
  approval: {
    ...source, liveRelease: liveBaseline.name, liveVersion: liveBaseline.version,
    previewBaseline: { ...restored, name: release(101), message: 'prior release' },
  },
  source: { ...source, protectedHead: true, attempt: 1, allRequiredJobsPassed: true },
  rehearsal: {
    ...source, stageRequestId, rollbackRequestId: `photo-${'5'.repeat(64)}`, rollbackOf: stageRequestId,
    staged, restored, currentPreview: restored, verified: true,
  },
  live: { originsVerified: true, receipt: liveBaseline, commit: liveCommit, version: '0.2.2064' },
  authority: {
    fresh: true, active: 'cheaply-git', phase: null, pending: null,
    hostHostingGrant: true, githubHostingGrant: false, exclusiveIam: true,
    liveRevision: liveCommit, liveRelease: liveBaseline.name, intentVersion: 4,
  },
};
const candidate = { targetId: 'photo-preview', runId: source.runId, artifactId: source.artifactId, sha256: source.zipSha256 };
const unknownReview = { targetId: 'photo-preview', reviewId: '0b6f8a2e-4c1d-4e5f-8a9b-0c1d2e3f4a5b', digest: 'a'.repeat(64) };
const approvalOf = review => ({ targetId: 'photo-preview', reviewId: review.id, digest: review.digest });

async function apiFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'photo-production-api-'));
  const databasePath = join(directory, 'production-approvals.sqlite');
  const calls = [];
  const world = {
    time: start, evidence, snapshotError: null,
    actors: {
      admin, viewer: { ...admin, repositoryAdmin: false },
      other: { id: 9, name: 'ca-87654321-9abc-4def-8123-456789abcdef', repositoryAdmin: true },
    },
  };
  const open = () => openPhotoProductionApprovals({ databasePath, now: () => world.time });
  let storage = open();
  const dependencies = {
    readSession(incoming) {
      calls.push('session');
      const name = /^session=([a-z]+)$/.exec(incoming.headers.cookie ?? '')?.[1];
      return name ? { name, csrfToken } : null;
    },
    async resolveActor({ session, repositoryId }) {
      calls.push(['actor', session.name, repositoryId]);
      return world.actors[session.name] ?? null;
    },
    async readSnapshot(requested) {
      calls.push(['snapshot', requested]);
      if (world.snapshotError) throw world.snapshotError;
      return { ...world.evidence, observedAt: world.time };
    },
    approvals: {
      issue(options) {
        calls.push('issue');
        return storage.issue(options);
      },
      approve(options) {
        calls.push('approve');
        return storage.approve(options);
      },
    },
  };
  let handle = createPhotoProductionApi(dependencies);
  const server = createServer(async (incoming, response) => {
    if (!await handle(incoming, response)) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    storage.close();
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  });
  return {
    calls, world, dependencies, directory,
    get storage() { return storage; },
    use(handler) { handle = handler; },
    // A restarted controller reopens durable storage and builds a new handler.
    restart() {
      storage.close();
      storage = open();
      handle = createPhotoProductionApi(dependencies);
    },
    async send(path, { method = 'POST', body = candidate, headers = {} } = {}) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      const outgoing = request({
        host: '127.0.0.1', port: server.address().port, path, method, agent: false,
        headers: Object.fromEntries(Object.entries({
          origin: 'https://git.cheaply.fr', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload), cookie: 'session=admin', 'x-csrf-token': csrfToken,
          ...headers,
        }).filter(([, value]) => value !== undefined)),
      });
      outgoing.end(payload);
      const [response] = await once(outgoing, 'response');
      let text = '';
      for await (const chunk of response) text += chunk;
      return { status: response.statusCode, headers: response.headers, text, json: text ? JSON.parse(text) : undefined };
    },
  };
}

test('stays disabled unless every trusted callback is supplied', async t => {
  const fixture = await apiFixture(t);
  const { dependencies } = fixture;
  for (const missing of [
    { readSession: undefined }, { resolveActor: undefined }, { readSnapshot: undefined }, { approvals: undefined },
    { approvals: { issue: dependencies.approvals.issue } }, { approvals: { approve: dependencies.approvals.approve } },
  ]) {
    fixture.use(createPhotoProductionApi({ ...dependencies, ...missing }));
    assert.equal((await fixture.send(reviewPath)).status, 404);
    assert.equal((await fixture.send(approvalPath, { body: unknownReview })).status, 404);
  }
  fixture.use(createPhotoProductionApi());
  assert.equal((await fixture.send(reviewPath)).status, 404);
  fixture.use(createPhotoProductionApi(dependencies));
  for (const path of ['/release-control/api/state', `${reviewPath}?targetId=photo-preview`, `${approvalPath}/`]) {
    assert.equal((await fixture.send(path)).status, 404);
  }
  assert.deepEqual(fixture.calls, []);
});

test('rejects method, origin, CSRF, length, and body shape before identity or evidence lookups', async t => {
  const fixture = await apiFixture(t);
  const refused = async (path, options, status, error) => {
    const response = await fixture.send(path, options);
    assert.deepEqual([response.status, response.text], [status, JSON.stringify({ error })]);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response;
  };
  for (const path of [reviewPath, approvalPath]) {
    for (const method of ['GET', 'PUT']) {
      assert.equal((await refused(path, { method }, 405, 'method-not-allowed')).headers.allow, 'POST');
    }
  }
  for (const headers of [
    { origin: undefined }, { origin: 'null' }, { origin: 'https://evil.example' }, { origin: 'http://git.cheaply.fr' },
    { origin: 'https://git.cheaply.fr:8443' }, { origin: 'https://git.cheaply.fr.evil.example' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' },
  ]) {
    await refused(reviewPath, { headers }, 403, 'origin-rejected');
  }
  for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
    await refused(reviewPath, { headers: { 'content-type': type } }, 415, 'json-required');
  }
  await refused(reviewPath, { headers: { 'content-length': undefined, 'transfer-encoding': 'chunked' } },
    411, 'length-required');
  await refused(reviewPath, { body: { ...candidate, padding: 'x'.repeat(1024) } }, 413, 'body-too-large');
  assert.deepEqual(fixture.calls, []);

  await refused(reviewPath, { headers: { cookie: undefined } }, 401, 'sign-in-required');
  for (const token of [undefined, '', csrfToken.toUpperCase(), `${csrfToken}0`]) {
    await refused(approvalPath, { body: unknownReview, headers: { 'x-csrf-token': token } }, 403, 'csrf-rejected');
  }
  for (const body of [
    '{', '[]', 'null', { ...candidate, repositoryAdmin: true }, { ...candidate, targetId: 'photo-production' },
    { ...candidate, runId: '31' }, { ...candidate, artifactId: 0 }, { ...candidate, sha256: 'C'.repeat(64) },
    { targetId: 'photo-preview', runId: 31, artifactId: 23 },
  ]) {
    await refused(reviewPath, { body }, 400, 'invalid-request');
  }
  for (const change of [
    { reviewId: 'review-1' }, { reviewId: unknownReview.reviewId.toUpperCase() }, { digest: undefined },
  ]) {
    await refused(approvalPath, { body: { ...unknownReview, ...change } }, 400, 'invalid-request');
  }
  assert.ok(fixture.calls.length > 0 && fixture.calls.every(call => call === 'session'));
});

test('authorizes the current repository administrator on both calls, independently of browser JSON', async t => {
  const fixture = await apiFixture(t);
  const as = name => ({ headers: { cookie: `session=${name}` } });
  let response = await fixture.send(reviewPath, as('viewer'));
  assert.deepEqual([response.status, response.json], [403, { error: 'admin-required' }]);
  response = await fixture.send(reviewPath, as('stranger'));
  assert.deepEqual([response.status, response.json], [401, { error: 'sign-in-required' }]);
  const review = (await fixture.send(reviewPath)).json;
  response = await fixture.send(approvalPath, { ...as('viewer'), body: approvalOf(review) });
  assert.deepEqual([response.status, response.json], [403, { error: 'admin-required' }]);
  response = await fixture.send(approvalPath, { ...as('other'), body: approvalOf(review) });
  assert.deepEqual([response.status, response.json], [409, { error: 'approval-rejected' }]);
  fixture.world.actors.admin = { ...admin, repositoryAdmin: false };
  response = await fixture.send(approvalPath, { body: approvalOf(review) });
  assert.deepEqual([response.status, response.json], [403, { error: 'admin-required' }]);
  assert.equal(fixture.storage.readOpen(), null);
  assert.deepEqual(fixture.calls.filter(call => call === 'issue' || call === 'approve'), ['issue', 'approve']);
  assert.deepEqual(fixture.calls.filter(call => call[0] === 'actor'), [
    ['actor', 'viewer', 3], ['actor', 'stranger', 3], ['actor', 'admin', 3],
    ['actor', 'viewer', 3], ['actor', 'other', 3], ['actor', 'admin', 3],
  ]);
});

test('declines a candidate that differs from the current host snapshot without issuing a review', async t => {
  const fixture = await apiFixture(t);
  for (const change of [{ runId: 32 }, { artifactId: 24 }, { sha256: 'e'.repeat(64) }]) {
    const response = await fixture.send(reviewPath, { body: { ...candidate, ...change } });
    assert.deepEqual([response.status, response.json], [409, { error: 'candidate-changed' }]);
  }
  fixture.world.evidence = { ...evidence, approval: { ...evidence.approval, runId: 32 } };
  const response = await fixture.send(reviewPath);
  assert.deepEqual([response.status, response.json], [409, { error: 'candidate-changed' }]);
  assert.equal(fixture.calls.includes('issue'), false);
  assert.deepEqual(fixture.calls.filter(call => call[0] === 'snapshot'), Array(4).fill(['snapshot', scope]));
});

test('returns only the review projection and approval receipt for simulated authorized state', async t => {
  const fixture = await apiFixture(t);
  const issued = await fixture.send(reviewPath);
  assert.equal(issued.status, 200);
  assert.equal(issued.headers['cache-control'], 'no-store');
  const { id, digest, ...facts } = issued.json;
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(facts, {
    target: 'photo-production', expiresAt: start + 5 * 60_000, version: source.version, commit: source.commit,
    runId: source.runId, artifactId: source.artifactId, sha256: source.zipSha256,
    liveCommit, liveVersion: evidence.live.version, previewRestoredRelease: restored.name,
  });
  fixture.world.time += 3000;
  const approved = await fixture.send(approvalPath, { body: approvalOf(issued.json) });
  assert.deepEqual([approved.status, approved.json],
    [200, { reviewId: id, status: 'approved', approvedAt: start + 3000 }]);
  const open = fixture.storage.readOpen();
  assert.deepEqual([open.record.id, open.digest, open.claimedAt], [id, digest, null]);
  assert.equal(open.authorization.inputsManifestSha256, source.inputsManifestSha256);
  assert.deepEqual(fixture.calls, [
    'session', ['actor', 'admin', 3], ['snapshot', scope], 'issue',
    'session', ['actor', 'admin', 3], ['snapshot', scope], 'approve',
  ]);
});

test('explicit publish queues the exact approval and survives a lost provider response without replay', async t => {
  const fixture = await apiFixture(t);
  const setExecutionRoute = () => fixture.use(createPhotoProductionApi({
    ...fixture.dependencies,
    executions: { enqueue: intent => fixture.storage.enqueueExecution(intent) },
  }));
  const review = (await fixture.send(reviewPath)).json;
  const body = approvalOf(review);
  assert.equal((await fixture.send(executionPath, { body })).status, 404);
  setExecutionRoute();
  assert.equal((await fixture.send(executionPath, { body })).status, 409);
  assert.equal((await fixture.send(approvalPath, { body })).status, 200);
  assert.equal(fixture.storage.readQueuedExecution(), null);
  assert.deepEqual(fixture.storage.readExecutionCandidate({ actor: admin }), {
    reviewId: review.id, digest: review.digest, version: source.version, commit: source.commit,
    runId: source.runId, artifactId: source.artifactId, sha256: source.zipSha256,
  });
  assert.equal(fixture.storage.readExecutionCandidate({ actor: fixture.world.actors.other }), null);
  assert.equal((await fixture.send(executionPath, { body, headers: { cookie: 'session=other' } })).status, 409);
  assert.equal((await fixture.send(executionPath, { body, headers: { 'x-csrf-token': 'wrong' } })).status, 403);
  assert.equal((await fixture.send(executionPath, { body: { ...body, runId: source.runId } })).status, 400);
  assert.equal((await fixture.send(executionPath, { body: { ...body, digest: 'f'.repeat(64) } })).status, 409);
  assert.equal(fixture.storage.readQueuedExecution(), null);

  const queued = { reviewId: review.id, status: 'queued' };
  const admitted = await fixture.send(executionPath, { body });
  assert.deepEqual([admitted.status, admitted.json], [202, queued]);
  fixture.restart();
  setExecutionRoute();
  assert.deepEqual((await fixture.send(executionPath, { body })).json, queued);
  assert.equal(fixture.storage.readExecutionCandidate({ actor: admin }), null);
  assert.deepEqual(fixture.storage.readLatestExecution({ actor: admin }), queued);
  assert.equal(fixture.storage.readLatestExecution({ actor: fixture.world.actors.other }), null);

  let published = null;
  let writes = 0;
  const executor = () => createPhotoProductionExecutor({
    approvals: fixture.storage, lockDirectory: fixture.directory, now: () => fixture.world.time,
    readSnapshot: fixture.dependencies.readSnapshot,
    verifyOperator: () => fixture.world.actors.admin,
    applyPromotion({ reviewId, stageRequestId: stageId, rollbackRequestId, authorization }) {
      assert.deepEqual([reviewId, stageId, rollbackRequestId, authorization.commit],
        [review.id, stageRequestId, evidence.rehearsal.rollbackRequestId, source.commit]);
      writes += 1;
      published = {
        commit: source.commit, version: source.version,
        origins: ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'],
        live: { name: 'sites/photoeditor-cheaply/channels/live/releases/91', version: version('4') },
      };
      throw new Error('simulated lost provider response');
    },
    verifyPromotion: () => published,
  });
  const uncertain = { reviewId: review.id, status: 'uncertain' };
  assert.deepEqual(await executor().tick(), uncertain);
  assert.deepEqual(fixture.storage.readLatestExecution({ actor: admin }), uncertain);
  fixture.restart();
  setExecutionRoute();
  const verified = await executor().tick();
  assert.deepEqual(verified, {
    reviewId: review.id, status: 'verified', commit: source.commit, version: source.version, live: published.live,
  });
  assert.deepEqual(fixture.storage.readLatestExecution({ actor: admin }), verified);
  assert.deepEqual((await fixture.send(executionPath, { body })).json, queued);
  assert.equal(await executor().tick(), null);
  assert.equal(writes, 1);
});

const playwrightEntry = process.env.RELEASE_CONTROL_PLAYWRIGHT;
test('Chromium confirms the exact review through the API and leaves the approval unclaimed', {
  skip: !playwrightEntry, timeout: 25_000,
}, async t => {
  const fixture = await apiFixture(t);
  const { chromium } = await import(pathToFileURL(playwrightEntry).href);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(time => { Date.now = () => time; }, fixture.world.time);

  // Chromium uses the real origin for security checks. Every URL is intercepted;
  // only the two approval POSTs reach the isolated loopback API fixture.
  const origin = 'https://git.cheaply.fr';
  const pagePath = '/release-control/cheaply-fr/pixelforge-photo-editor';
  const publicAssets = new URL('../branding/public/', import.meta.url);
  const assets = new Map([
    [pagePath, ['assets/deployments/index.html', 'text/html']],
    ['/release-control/assets/deployments/releases.css', ['assets/deployments/releases.css', 'text/css']],
    ['/release-control/assets/deployments/releases.js', ['assets/deployments/releases.js', 'text/javascript']],
    ['/assets/img/favicon.svg', ['assets/img/favicon.svg', 'image/svg+xml']],
    ['/assets/img/cheaply-git-mark.svg', ['assets/img/cheaply-git-mark.svg', 'image/svg+xml']],
  ]);
  const posts = [];
  const unexpected = [];
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && request.method() === 'GET') {
      const asset = assets.get(url.pathname);
      if (asset) {
        const [file, contentType] = asset;
        return route.fulfill({ contentType, body: await readFile(new URL(file, publicAssets)) });
      }
      if (url.pathname === '/release-control/api/state') {
        const reviewable = fixture.storage.reviewableCandidate({
          actor: admin, snapshot: { ...fixture.world.evidence, observedAt: fixture.world.time },
        });
        return route.fulfill({ json: {
          csrfToken, operator: { name: admin.name }, targets: [{
            id: scope.targetId, repository: 'cheaply-fr/pixelforge-photo-editor', project: 'photoeditor-cheaply',
            previewChannel: 'r730-photo-rehearsal', credentialStatus: 'fixture', previewStatus: 'restored',
            productionStatus: 'fixture', candidate: reviewable, allowedActions: reviewable ? ['approve-production'] : [],
          }],
        } });
      }
    }
    if (url.origin === origin && request.method() === 'POST' && [reviewPath, approvalPath].includes(url.pathname)) {
      const headers = await request.allHeaders();
      const result = await fixture.send(url.pathname, {
        body: request.postData(), headers: {
          origin: headers.origin, 'sec-fetch-site': headers['sec-fetch-site'],
          'content-type': headers['content-type'], 'x-csrf-token': headers['x-csrf-token'],
        },
      });
      posts.push({ path: url.pathname, body: request.postDataJSON(), origin: headers.origin,
        csrf: headers['x-csrf-token'], status: result.status, response: result.json });
      return route.fulfill({ status: result.status, contentType: result.headers['content-type'], body: result.text });
    }
    unexpected.push(`${request.method()} ${request.url()}`);
    return route.abort();
  });

  await page.goto(origin + pagePath);
  assert.equal(await page.evaluate(() => Date.now()), fixture.world.time);
  const approve = page.getByRole('button', { name: 'Approve production', exact: true });
  await approve.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(source.commit, { exact: true }).waitFor();
  await dialog.getByText(source.zipSha256, { exact: true }).waitFor();
  await dialog.getByText(restored.name, { exact: true }).waitFor();
  assert.equal(posts.length, 1);
  const [{ response: review }] = posts;
  assert.equal(fixture.storage.readOpen(), null);
  await dialog.getByRole('button', { name: 'Confirm approval', exact: true }).click();
  await page.locator('#notice').getByText('Production approval recorded.', { exact: true }).waitFor();
  assert.deepEqual(posts.map(({ response, ...post }) => post), [
    { path: reviewPath, body: candidate, origin, csrf: csrfToken, status: 200 },
    { path: approvalPath, body: approvalOf(review), origin, csrf: csrfToken, status: 200 },
  ]);
  assert.deepEqual(posts[1].response, { reviewId: review.id, status: 'approved', approvedAt: start });
  const open = fixture.storage.readOpen();
  assert.deepEqual([open.record.id, open.digest, open.claimedAt], [review.id, review.digest, null]);
  assert.equal(open.authorization.commit, source.commit);
  assert.equal(open.authorization.zipSha256, source.zipSha256);
  assert.equal(await approve.count(), 0);
  assert.deepEqual(unexpected, []);
});

test('an exact approval retry after reopen returns the committed receipt even without current evidence', async t => {
  const fixture = await apiFixture(t);
  const review = (await fixture.send(reviewPath)).json;
  const receipt = (await fixture.send(approvalPath, { body: approvalOf(review) })).json;
  assert.deepEqual(receipt, { reviewId: review.id, status: 'approved', approvedAt: start });
  fixture.restart();
  fixture.world.time += 10 * 60_000;
  fixture.world.snapshotError = new Error('publisher busy');
  let response = await fixture.send(approvalPath, { body: approvalOf(review) });
  assert.deepEqual([response.status, response.json], [200, receipt]);
  fixture.world.snapshotError = null;
  fixture.world.evidence = { ...evidence, publisherIdle: false };
  response = await fixture.send(approvalPath, { body: approvalOf(review) });
  assert.deepEqual([response.status, response.json], [200, receipt]);
  response = await fixture.send(approvalPath, { body: { ...approvalOf(review), digest: 'e'.repeat(64) } });
  assert.deepEqual([response.status, response.json], [409, { error: 'approval-rejected' }]);
  fixture.world.evidence = evidence;
  response = await fixture.send(reviewPath);
  assert.deepEqual([response.status, response.json], [409, { error: 'review-unavailable' }]);
  const open = fixture.storage.readOpen();
  assert.deepEqual([open.record.id, open.approvedAt, open.claimedAt], [review.id, receipt.approvedAt, null]);
});

test('fresh changed evidence or a missing observation records no approval until a fresh review', async t => {
  const fixture = await apiFixture(t);
  const stale = (await fixture.send(reviewPath)).json;
  fixture.world.time += 1000;
  fixture.world.snapshotError = new Error('host observation unavailable');
  let response = await fixture.send(approvalPath, { body: approvalOf(stale) });
  assert.deepEqual([response.status, response.json], [503, { error: 'evidence-unavailable' }]);
  fixture.world.snapshotError = null;
  fixture.world.evidence = { ...evidence, authority: { ...evidence.authority, intentVersion: 5 } };
  response = await fixture.send(approvalPath, { body: approvalOf(stale) });
  assert.deepEqual([response.status, response.json], [409, { error: 'approval-rejected' }]);
  assert.equal(fixture.storage.readOpen(), null);
  const fresh = (await fixture.send(reviewPath)).json;
  assert.notEqual(fresh.digest, stale.digest);
  response = await fixture.send(approvalPath, { body: approvalOf(fresh) });
  assert.deepEqual([response.status, response.json],
    [200, { reviewId: fresh.id, status: 'approved', approvedAt: start + 1000 }]);
  assert.equal(fixture.storage.readOpen().record.bound.authorityVersion, 5);
});

test('normalizes callback failures and never forwards adapter extras to the browser', async t => {
  const fixture = await apiFixture(t);
  const secret = 'fixture-secret-token /srv/cheaply/private/production-approvals.sqlite';
  const fail = () => { throw new Error(secret); };
  for (const [override, path, body, status, error] of [
    [{ readSession: fail }, reviewPath, candidate, 503, 'unavailable'],
    [{ resolveActor: fail }, approvalPath, unknownReview, 503, 'unavailable'],
    [{ readSnapshot: fail }, reviewPath, candidate, 503, 'evidence-unavailable'],
    [{ approvals: { issue: fail, approve: fail } }, reviewPath, candidate, 409, 'review-unavailable'],
    [{ approvals: { issue: fail, approve: fail } }, approvalPath, unknownReview, 409, 'approval-rejected'],
  ]) {
    fixture.use(createPhotoProductionApi({ ...fixture.dependencies, ...override }));
    const response = await fixture.send(path, { body });
    assert.deepEqual([response.status, response.text], [status, JSON.stringify({ error })]);
  }
  const { approvals } = fixture.dependencies;
  fixture.use(createPhotoProductionApi({
    ...fixture.dependencies,
    approvals: {
      issue: options => ({ ...approvals.issue(options), record: secret, authorization: secret }),
      approve: ({ reviewId }) => ({ reviewId, status: 'approved', approvedAt: start, authorization: secret }),
    },
  }));
  const review = await fixture.send(reviewPath);
  assert.equal(review.status, 200);
  assert.deepEqual(Object.keys(review.json), ['id', 'target', 'digest', 'expiresAt', 'version', 'commit', 'runId',
    'artifactId', 'sha256', 'liveCommit', 'liveVersion', 'previewRestoredRelease']);
  const approval = await fixture.send(approvalPath, { body: unknownReview });
  assert.deepEqual([approval.status, approval.json],
    [200, { reviewId: unknownReview.reviewId, status: 'approved', approvedAt: start }]);
  assert.equal(`${review.text}${approval.text}`.includes('fixture-secret-token'), false);
});

test('typed command transport receives only validated inputs and controller-derived actor identity', async t => {
  const fixture = await apiFixture(t);
  const { readSession, resolveActor, approvals, readSnapshot } = fixture.dependencies;
  const hostIssue = approvals.issue({ snapshot: await readSnapshot(scope), actor: admin });
  const secret = 'fixture-private-host-context';
  fixture.world.actors.admin = { ...admin, accessToken: secret, serviceAdministrator: true };
  const calls = [];
  fixture.use(createPhotoProductionApi({ readSession, resolveActor, commands: {
    review(input) {
      calls.push(['review', input]);
      return { ...hostIssue, authorization: secret };
    },
    approve(input) {
      calls.push(['approve', input]);
      return { reviewId: input.body.reviewId, status: 'approved', approvedAt: start, authorization: secret };
    },
    enqueue(input) {
      calls.push(['enqueue', input]);
      return { reviewId: input.body.reviewId, status: 'queued', created: true, authorization: secret };
    },
  } }));

  const approvalBody = approvalOf(hostIssue);
  for (const [path, options, status, error] of [
    [reviewPath, { body: { ...candidate, actor: admin } }, 400, 'invalid-request'],
    [approvalPath, { body: approvalBody, headers: { cookie: 'session=viewer' } }, 403, 'admin-required'],
    [executionPath, { body: approvalBody, headers: { 'x-csrf-token': 'invalid' } }, 403, 'csrf-rejected'],
  ]) {
    const response = await fixture.send(path, options);
    assert.deepEqual([response.status, response.json], [status, { error }]);
  }
  assert.deepEqual(calls, []);

  const review = await fixture.send(reviewPath);
  const approval = await fixture.send(approvalPath, { body: approvalBody });
  const execution = await fixture.send(executionPath, { body: approvalBody });
  assert.deepEqual([review.status, review.json], [200, hostIssue]);
  assert.deepEqual([approval.status, approval.json], [200, { reviewId: hostIssue.id, status: 'approved', approvedAt: start }]);
  assert.deepEqual([execution.status, execution.json], [202, { reviewId: hostIssue.id, status: 'queued' }]);
  assert.deepEqual(calls, [
    ['review', { body: candidate, actor: admin }],
    ['approve', { body: approvalBody, actor: admin }],
    ['enqueue', { body: approvalBody, actor: admin }],
  ]);
});

test('typed command transport forwards only explicit refusal codes for the current route', async t => {
  const fixture = await apiFixture(t);
  const { readSession, resolveActor } = fixture.dependencies;
  const secret = 'fixture-private-host-context';
  let code;
  const refuse = () => { throw Object.assign(new Error(secret), { code }); };
  fixture.use(createPhotoProductionApi({ readSession, resolveActor, commands: {
    review: refuse, approve: refuse, enqueue: refuse,
  } }));

  for (const [path, body, hostCode, status, error] of [
    [reviewPath, candidate, 'candidate-changed', 409, 'candidate-changed'],
    [approvalPath, unknownReview, 'evidence-unavailable', 503, 'evidence-unavailable'],
    [executionPath, unknownReview, 'execution-rejected', 409, 'execution-rejected'],
    [executionPath, unknownReview, 'approval-rejected', 503, 'unavailable'],
    [reviewPath, candidate, 'sign-in-required', 503, 'unavailable'],
    [reviewPath, candidate, secret, 503, 'unavailable'],
  ]) {
    code = hostCode;
    const response = await fixture.send(path, { body });
    assert.deepEqual([response.status, response.text], [status, JSON.stringify({ error })]);
  }
});
