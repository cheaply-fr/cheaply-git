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
const hybridReview = {
  ...review,
  previewRestoredRelease: undefined,
  publisher: 'github-hybrid',
  previewBaselineRelease: 'sites/photoeditor-cheaply/channels/r730-photo-rehearsal/releases/122',
};
const reviewRequest = { targetId, runId: candidate.runId, artifactId: candidate.artifactId, sha256: candidate.sha256 };
const approvalRequest = { targetId, reviewId: review.id, digest: review.digest };
const execution = { ...candidate, reviewId: review.id, digest: review.digest };
const verified = {
  reviewId: review.id, status: 'verified', commit: candidate.commit, version: candidate.version,
  live: { name: 'sites/photoeditor-cheaply/channels/live/releases/124', version: `sites/photoeditor-cheaply/versions/${'2'.repeat(16)}` },
};

const publicAssets = new URL('../branding/public/', import.meta.url);
const assetRoutes = new Map([
  [pagePath, ['assets/deployments/index.html', 'text/html']],
  ['/release-control/assets/deployments/releases.css', ['assets/deployments/releases.css', 'text/css']],
  ['/release-control/assets/deployments/releases.js', ['assets/deployments/releases.js', 'text/javascript']],
  ['/assets/img/favicon.svg', ['assets/img/favicon.svg', 'image/svg+xml']],
  ['/assets/img/cheaply-git-mark.svg', ['assets/img/cheaply-git-mark.svg', 'image/svg+xml']],
]);

async function openFixture(t, browser, {
  productionReview = review, firstApprovalUnknown = false, productionExecution, executionResponseLost = false,
} = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const posts = [];
  const unexpected = [];
  let approvedAt;
  let approvalAttempts = 0;
  let productionReceipt;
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
            productionExecution: approvedAt ? productionExecution : undefined,
            productionReceipt,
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
      if (pathname === `${api}/production/executions` && productionExecution) {
        if (executionResponseLost) return route.fulfill({ status: 502 });
        productionReceipt = { reviewId: review.id, status: 'queued' };
        return route.fulfill({ status: 202, json: productionReceipt });
      }
    }
    unexpected.push(`${request.method()} ${request.url()}`);
    return route.abort();
  });
  await page.goto(origin + pagePath);
  return { page, posts, unexpected, report: receipt => { productionReceipt = receipt; } };
}

async function recordApproval(page) {
  await page.getByRole('button', { name: 'Approve production', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm approval', exact: true }).click();
  await page.locator('#notice').getByText('Production approval recorded.', { exact: true }).waitFor();
}

async function pollState(page) {
  const updated = page.waitForResponse(response => response.url() === `${origin}${api}/state`);
  await page.clock.runFor(5001);
  await updated;
  await page.locator('#targets[aria-busy="false"]').waitFor();
}

test('Photo production approval and publishing have separate confirmations', {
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

  await t.test('a hybrid review shows the approved preview baseline and separate approval', async t => {
    const { page, posts, unexpected } = await openFixture(t, browser, { productionReview: hybridReview });
    await page.getByRole('button', { name: 'Approve production', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Preview baseline', { exact: true }).waitFor();
    await dialog.getByText(hybridReview.previewBaselineRelease, { exact: true }).waitFor();
    await dialog.getByText('GitHub will stage the candidate and restore the preview baseline before publishing.',
      { exact: true }).waitFor();
    assert.equal(await dialog.getByText('Restored preview release', { exact: true }).count(), 0);
    await dialog.getByRole('button', { name: 'Confirm approval', exact: true }).click();
    await page.locator('#notice').getByText('Production approval recorded.', { exact: true }).waitFor();
    assert.deepEqual(posts, [
      { path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest },
      { path: `${api}/production/approvals`, csrf: csrfToken, body: approvalRequest },
    ]);
    assert.deepEqual(unexpected, []);
  });

  await t.test('a hybrid review cannot substitute a live release for its preview baseline', async t => {
    const { page, posts, unexpected } = await openFixture(t, browser, {
      productionReview: { ...hybridReview, previewBaselineRelease: verified.live.name },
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

  await t.test('publishing sends the exact approval and waits for verified Hosting readback', async t => {
    const { page, posts, unexpected, report } = await openFixture(t, browser, { productionExecution: execution });
    await page.clock.install();
    const promote = page.getByRole('button', { name: 'Promote to production', exact: true });
    const dialog = page.getByRole('dialog');
    assert.equal(await promote.count(), 0);
    await recordApproval(page);
    await promote.click();
    await dialog.getByText(candidate.commit, { exact: true }).waitFor();
    await dialog.getByText(candidate.sha256, { exact: true }).waitFor();
    await dialog.getByText(review.id, { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(posts.length, 2);

    await promote.click();
    await dialog.getByRole('button', { name: 'Confirm publish', exact: true }).click();
    const notice = page.locator('#notice');
    await notice.getByText(/Production publish request queued/).waitFor();
    await page.getByText('Queued', { exact: true }).waitFor();
    assert.equal(await page.getByText('Verified on Hosting', { exact: true }).count(), 0);
    assert.equal(await promote.count(), 0);
    assert.deepEqual(posts, [
      { path: `${api}/production/review`, csrf: csrfToken, body: reviewRequest },
      { path: `${api}/production/approvals`, csrf: csrfToken, body: approvalRequest },
      { path: `${api}/production/executions`, csrf: csrfToken, body: approvalRequest },
    ]);

    report(verified);
    await pollState(page);
    await notice.getByText('Production release verified on Hosting.', { exact: true }).waitFor();
    await page.getByText(verified.live.name, { exact: true }).waitFor();
    assert.equal(posts.length, 3);
    assert.equal(await promote.count(), 0);
    assert.deepEqual(unexpected, []);
  });

  await t.test('an unknown publish response waits for the exact review receipt without submitting again', async t => {
    const { page, posts, unexpected, report } = await openFixture(t, browser, {
      productionExecution: execution, executionResponseLost: true,
    });
    await page.clock.install();
    await recordApproval(page);
    const promote = page.getByRole('button', { name: 'Promote to production', exact: true });
    await promote.click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm publish', exact: true }).click();
    await page.locator('#notice').getByText(/The publish request outcome is unknown/).waitFor();
    assert.equal(await promote.count(), 0);
    assert.equal(posts.length, 3);

    report({ ...verified, reviewId: '51c7a972-f2c8-4c80-a5ba-1a52838d9bc9' });
    await pollState(page);
    await page.getByText('Checking Hosting outcome', { exact: true }).waitFor();
    assert.equal(await promote.count(), 0);
    assert.equal(await page.getByText('Verified on Hosting', { exact: true }).count(), 0);
    assert.equal(posts.length, 3);

    report({ ...verified, commit: 'e'.repeat(40) });
    await pollState(page);
    await page.getByText('Checking Hosting outcome', { exact: true }).waitFor();
    assert.equal(await page.getByText('Verified on Hosting', { exact: true }).count(), 0);

    report({ reviewId: review.id, status: 'closed-before-publish' });
    await pollState(page);
    await page.locator('#notice').getByText('The production request closed before publishing.', { exact: true }).waitFor();
    assert.equal(posts.length, 3);
    assert.equal(await promote.count(), 0);
    assert.deepEqual(unexpected, []);
  });
});
