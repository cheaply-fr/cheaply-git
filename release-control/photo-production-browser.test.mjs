import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const playwrightEntry = process.env.RELEASE_CONTROL_PLAYWRIGHT;
const origin = 'https://release-control.test';
const pagePath = '/release-control/cheaply-fr/pixelforge-photo-editor';
const api = '/release-control/api';
const csrfToken = 'browser-approval-csrf-fixture';
const targetId = 'photo-preview';
const candidate = {
  version: '0.3.20', commit: 'a'.repeat(40), runId: 31, artifactId: 23, sha256: 'b'.repeat(64),
};
const review = {
  ...candidate,
  id: '327eaf10-e04d-48e8-ac22-915b59919b88',
  target: 'photo-production',
  digest: 'c'.repeat(64),
  liveCommit: 'd'.repeat(40),
  liveVersion: '0.2.2064',
  previewRestoredRelease: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/123',
};
const reviewRequest = { targetId, runId: candidate.runId, artifactId: candidate.artifactId, sha256: candidate.sha256 };
const approvalRequest = { targetId, reviewId: review.id, digest: review.digest };

const publicAssets = new URL('../branding/public/', import.meta.url);
const assetRoutes = new Map([
  [pagePath, ['assets/deployments/index.html', 'text/html']],
  ['/release-control/assets/deployments/releases.css', ['assets/deployments/releases.css', 'text/css']],
  ['/release-control/assets/deployments/releases.js', ['assets/deployments/releases.js', 'text/javascript']],
  ['/assets/img/favicon.svg', ['assets/img/favicon.svg', 'image/svg+xml']],
  ['/assets/img/cheaply-git-mark.svg', ['assets/img/cheaply-git-mark.svg', 'image/svg+xml']],
]);

async function openFixture(t, browser, { productionReview = review, firstApprovalUnknown = false } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const posts = [];
  const unexpected = [];
  let approvedAt;
  let approvalAttempts = 0;
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    if (url.origin === origin && request.method() === 'GET') {
      const asset = assetRoutes.get(pathname);
      if (asset) {
        const [file, contentType] = asset;
        return route.fulfill({ contentType, body: await readFile(new URL(file, publicAssets)) });
      }
      if (pathname === `${api}/state`) {
        return route.fulfill({ json: {
          csrfToken,
          operator: { name: 'ca-21abb08f-8674-4c33-a516-ce8674dd7aa0' },
          targets: [{
            id: targetId, repository: 'cheaply-fr/pixelforge-photo-editor', project: 'photoeditor-cheaply',
            previewChannel: 'r730-photo-rehearsal', credentialStatus: 'fixture', previewStatus: 'restored',
            productionStatus: 'fixture', candidate,
            allowedActions: approvedAt ? ['promote-production'] : ['approve-production', 'promote-production'],
          }],
        } });
      }
    }
    if (url.origin === origin && request.method() === 'POST' && pathname.startsWith(`${api}/`)) {
      posts.push({ path: pathname, csrf: request.headers()['x-csrf-token'], body: request.postDataJSON() });
      if (pathname === `${api}/production/review`) {
        return route.fulfill({ json: { ...productionReview, expiresAt: Date.now() + 60_000 } });
      }
      if (pathname === `${api}/production/approvals`) {
        approvedAt ??= Date.now();
        approvalAttempts += 1;
        if (firstApprovalUnknown && approvalAttempts === 1) return route.fulfill({ status: 502 });
        return route.fulfill({ json: { reviewId: review.id, status: 'approved', approvedAt } });
      }
    }
    unexpected.push(`${request.method()} ${request.url()}`);
    return route.abort();
  });
  await page.goto(origin + pagePath);
  return { page, posts, unexpected };
}

test('Photo production approval uses the reviewed artifact and never queues a deployment', {
  skip: !playwrightEntry, timeout: 35_000,
}, async t => {
  const { chromium } = await import(pathToFileURL(playwrightEntry).href);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  await t.test('a matching review requires confirmation and only records approval', async t => {
    const { page, posts, unexpected } = await openFixture(t, browser);
    const approve = page.getByRole('button', { name: 'Approve production', exact: true });
    const promote = page.getByRole('button', { name: 'Promote to production', exact: true });
    await approve.waitFor();
    assert.equal(await promote.count(), 0);
    await approve.click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Confirm approval', exact: true });
    await confirm.waitFor();
    await dialog.getByText(candidate.commit, { exact: true }).waitFor();
    await dialog.getByText(candidate.sha256, { exact: true }).waitFor();
    await dialog.getByText(review.liveCommit, { exact: true }).waitFor();
    await dialog.getByText(review.previewRestoredRelease, { exact: true }).waitFor();
    assert.deepEqual(posts, [{ path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest }]);

    await confirm.click();
    const notice = page.locator('#notice').filter({ hasText: /approval.*recorded/i });
    await notice.waitFor();
    assert.doesNotMatch(await notice.innerText(), /queued|verified on hosting/i);
    assert.equal(await promote.count(), 0);
    assert.deepEqual(posts, [
      { path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest },
      { path: `${api}/production/approvals`, csrf: csrfToken, body: approvalRequest },
    ]);
    assert.deepEqual(unexpected, []);
  });

  await t.test('a review for a different artifact cannot be confirmed', async t => {
    const { page, posts, unexpected } = await openFixture(t, browser, {
      productionReview: { ...review, artifactId: candidate.artifactId + 1 },
    });
    await page.getByRole('button', { name: 'Approve production', exact: true }).click();
    await page.locator('#notice').filter({ hasText: /could not verify the production review/i }).waitFor();
    assert.equal(await page.getByRole('dialog').isVisible(), false);
    assert.deepEqual(posts, [{ path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest }]);
    assert.deepEqual(unexpected, []);
  });

  await t.test('an unknown approval outcome retries the same review without queuing a release', async t => {
    const { page, posts, unexpected } = await openFixture(t, browser, { firstApprovalUnknown: true });
    await page.getByRole('button', { name: 'Approve production', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Confirm approval', exact: true });
    await confirm.click();
    await dialog.getByText('The approval outcome is unknown. Confirm again to retry this same approval.', { exact: true }).waitFor();
    const approvalPost = { path: `${api}/production/approvals`, csrf: csrfToken, body: approvalRequest };
    assert.deepEqual(posts, [{ path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest }, approvalPost]);

    await confirm.click();
    await page.locator('#notice').getByText('Production approval recorded.', { exact: true }).waitFor();
    assert.equal(await dialog.isVisible(), false);
    assert.deepEqual(posts, [
      { path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest }, approvalPost, approvalPost,
    ]);
    assert.deepEqual(unexpected, []);
  });
});
