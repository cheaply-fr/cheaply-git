const API = '/release-control/api';
const targets = document.querySelector('#targets');
const notice = document.querySelector('#notice');
const operator = document.querySelector('#operator');
const refresh = document.querySelector('#refresh');
const review = document.querySelector('#review');
const reviewTitle = document.querySelector('#review-title');
const reviewNotice = document.querySelector('#review-notice');
const reviewFacts = document.querySelector('#review-facts');
const confirm = document.querySelector('#confirm');
const actions = new Map([
  ['stage-preview', 'Stage preview'],
  ['restore-baseline', 'Restore preview baseline'],
  ['approve-production', 'Approve production'],
  ['promote-production', 'Promote to production'],
  ['rollback-production', 'Roll back production'],
]);
const reviewableActions = new Set(['stage-preview', 'restore-baseline', 'approve-production', 'promote-production']);
const reviewIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const previewReleasePattern = /^sites\/photoeditor-cheaply\/channels\/r730-photo-rehearsal\/releases\/[1-9][0-9]{0,20}$/;
const liveReleasePattern = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const liveVersionPattern = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;
const receiptStatuses = new Map([
  ['queued', 'Queued'],
  ['claimed', 'Publisher running'],
  ['uncertain', 'Checking hosting outcome'],
  ['verified', 'Verified on hosting'],
  ['failed-before-write', 'Failed before publishing'],
]);
const terminalStatuses = new Set(['verified', 'failed-before-write']);
const productionStatuses = new Map([
  ['queued', 'Queued'],
  ['uncertain', 'Checking Hosting outcome'],
  ['verified', 'Verified on Hosting'],
  ['closed-before-publish', 'Closed before publishing'],
]);
const pendingProductionStatuses = new Set(['queued', 'uncertain']);
const pollInterval = 5000;

let state;
let reviewedRequest;
let busy = false;
let pollTimer;
const requestKeys = new Map();
const submittedRequests = new Map();
const submittedExecutions = new Map();

function node(tag, value = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function setNotice(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

function fact(list, label, value, code = false) {
  list.append(node('dt', label));
  const detail = node('dd');
  if (code && value) detail.append(node('code', value));
  else detail.textContent = value || 'Unavailable';
  list.append(detail);
}

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function validCandidate(candidate) {
  return candidate &&
    typeof candidate.version === 'string' && candidate.version.length > 0 &&
    matches(commitPattern, candidate.commit) &&
    Number.isSafeInteger(candidate.runId) && candidate.runId > 0 &&
    Number.isSafeInteger(candidate.artifactId) && candidate.artifactId > 0 &&
    matches(digestPattern, candidate.sha256);
}

function candidateFor(target, action) {
  if (action === 'restore-baseline') return target.rollbackCandidate;
  if (action === 'promote-production') {
    const execution = target.productionExecution;
    return matches(reviewIdPattern, execution?.reviewId) && matches(digestPattern, execution?.digest) &&
      target.productionReceipt?.reviewId !== execution.reviewId
      ? execution : null;
  }
  return target.candidate;
}

function evidenceFacts(candidate) {
  const facts = node('dl', '', 'facts');
  fact(facts, 'Version', candidate.version, true);
  fact(facts, 'Commit', candidate.commit, true);
  fact(facts, 'CI run', candidate.runId, true);
  fact(facts, 'Artifact', candidate.artifactId, true);
  fact(facts, 'SHA-256', candidate.sha256, true);
  return facts;
}

function targetSettings(path) {
  if (typeof path !== 'string' || !path.startsWith('/release-control/')) return null;
  const url = new URL(path, location.origin);
  return url.origin === location.origin && url.pathname.startsWith('/release-control/') ? url.href : null;
}

function reportReceipt(target) {
  const submitted = submittedRequests.get(target.id);
  const receipt = target.latestReceipt;
  if (!submitted || receipt?.requestId === submitted.requestId) return receipt;
  return submitted;
}

function currentProductionReceipt(target) {
  const receipt = target.productionReceipt;
  if (!matches(reviewIdPattern, receipt?.reviewId) || !productionStatuses.has(receipt.status)) return null;
  const submitted = submittedExecutions.get(target.id);
  if (submitted && submitted.reviewId !== receipt.reviewId) return null;
  if (receipt.status === 'verified' && (
    !matches(commitPattern, receipt.commit) || typeof receipt.version !== 'string' || !receipt.version ||
    !matches(liveReleasePattern, receipt.live?.name) || !matches(liveVersionPattern, receipt.live?.version) ||
    (submitted && (receipt.commit !== submitted.commit || receipt.version !== submitted.version))
  )) return null;
  return receipt;
}

function reportProductionReceipt(target) {
  return currentProductionReceipt(target) ?? submittedExecutions.get(target.id);
}

function awaitingPublisher(target) {
  const receipt = reportReceipt(target);
  return (receiptStatuses.has(receipt?.status) && !terminalStatuses.has(receipt.status)) ||
    pendingProductionStatuses.has(reportProductionReceipt(target)?.status);
}

function targetPanel(target) {
  const article = node('article', '', 'panel');
  const header = node('header', '', 'panel-header');
  header.append(node('h2', target.repository || 'Deployment target'));
  const settings = targetSettings(target.settingsUrl);
  if (settings) {
    const link = node('a', 'Target settings', 'control secondary');
    link.href = settings;
    header.append(link);
  }
  article.append(header);

  const body = node('div', '', 'panel-body');
  const environment = node('section');
  const details = node('dl', '', 'facts');
  environment.append(node('h3', 'Deployment target'), details);
  fact(details, 'Project', target.project, true);
  fact(details, 'Preview channel', target.previewChannel, true);
  fact(details, 'Publisher connection', target.credentialStatus);
  fact(details, 'Preview', target.previewStatus);
  fact(details, 'Production', target.productionStatus);

  const evidence = node('section');
  evidence.append(node('h3', 'Build evidence'));
  const candidate = target.candidate;
  if (validCandidate(candidate)) {
    evidence.append(evidenceFacts(candidate));
  } else {
    evidence.append(node('p', 'No verified release candidate is available.', 'muted'));
  }
  body.append(environment, evidence);
  article.append(body);

  const latestReceipt = reportReceipt(target);
  if (latestReceipt) {
    const receipt = node('section', '', 'receipt');
    const facts = node('dl', '', 'facts');
    receipt.append(node('h3', 'Latest receipt'), facts);
    fact(facts, 'Request', latestReceipt.requestId, true);
    fact(facts, 'Action', actions.get(latestReceipt.action));
    const statusLabel = target.latestReceipt === latestReceipt ? 'Status' : 'Last reported status';
    fact(facts, statusLabel, receiptStatuses.get(latestReceipt.status));
    fact(facts, 'Revision', latestReceipt.commit, true);
    fact(facts, 'Requested by', latestReceipt.actor);
    if (latestReceipt.verifiedAt) fact(facts, 'Verified at', latestReceipt.verifiedAt);
    article.append(receipt);
  }

  const productionReceipt = reportProductionReceipt(target);
  if (productionReceipt) {
    const receipt = node('section', '', 'receipt');
    const facts = node('dl', '', 'facts');
    receipt.append(node('h3', 'Production receipt'), facts);
    fact(facts, 'Review', productionReceipt.reviewId, true);
    fact(facts, 'Status', productionStatuses.get(productionReceipt.status));
    if (productionReceipt.reason === 'github-failed-before-stage') {
      fact(facts, 'Result', 'The GitHub workflow stopped before the preview release.');
      if (Number.isSafeInteger(productionReceipt.githubRunId) && productionReceipt.githubRunId > 0) {
        fact(facts, 'GitHub run', String(productionReceipt.githubRunId), true);
      }
    }
    if (productionReceipt.commit) fact(facts, 'Revision', productionReceipt.commit, true);
    if (productionReceipt.version) fact(facts, 'Version', productionReceipt.version, true);
    if (productionReceipt.status === 'verified') fact(facts, 'Live release', productionReceipt.live.name, true);
    article.append(receipt);
  }

  const footer = node('div', '', 'panel-footer');
  const available = state.csrfToken && typeof target.id === 'string' && Array.isArray(target.allowedActions) && !awaitingPublisher(target)
    ? [...new Set(target.allowedActions)].filter(action => reviewableActions.has(action) && validCandidate(candidateFor(target, action)))
    : [];
  if (available.includes('restore-baseline')) {
    const rollback = node('section', '', 'receipt');
    rollback.append(node('h3', 'Preview release to undo'), evidenceFacts(target.rollbackCandidate));
    article.append(rollback);
  }
  if (awaitingPublisher(target)) {
    footer.append(node('p', 'Waiting for the publisher. This page updates automatically.', 'muted'));
  } else if (!available.length) {
    footer.append(node('p', 'No release actions are available for this target.', 'muted'));
  }
  for (const action of available) {
    const button = node('button', actions.get(action), action === 'stage-preview' ? '' : 'secondary');
    button.type = 'button';
    button.disabled = busy;
    button.addEventListener('click', () => openReview(target, action));
    footer.append(button);
  }
  article.append(footer);
  return article;
}

async function openReview(target, action) {
  const candidate = candidateFor(target, action);
  if (busy || review.open || !state?.csrfToken || awaitingPublisher(target) ||
      !target.allowedActions.includes(action) || !validCandidate(candidate)) return;
  const { runId, artifactId, sha256 } = candidate;
  const selection = { targetId: target.id, runId, artifactId, sha256 };
  const production = action === 'approve-production'
    ? await fetchProductionReview(selection, candidate)
    : undefined;
  if (action === 'approve-production' && !production) return;

  reviewedRequest = { ...selection, action };
  reviewTitle.textContent = actions.get(action);
  confirm.textContent = 'Submit request';
  reviewNotice.hidden = true;
  reviewFacts.replaceChildren();
  fact(reviewFacts, 'Repository', target.repository);
  reviewFacts.append(...evidenceFacts(candidate).children);
  if (action === 'promote-production') {
    reviewedRequest = { action, targetId: target.id, execution: candidate };
    confirm.textContent = 'Confirm publish';
    fact(reviewFacts, 'Approval review', candidate.reviewId, true);
  }
  if (production) {
    reviewedRequest = {
      action, targetId: target.id, reviewId: production.id, digest: production.digest, expiresAt: production.expiresAt,
    };
    confirm.textContent = 'Confirm approval';
    fact(reviewFacts, 'Live version', production.liveVersion, true);
    fact(reviewFacts, 'Live commit', production.liveCommit, true);
    if (production.publisher === 'github-hybrid') {
      fact(reviewFacts, 'Preview baseline', production.previewBaselineRelease, true);
      fact(reviewFacts, 'Workflow', 'GitHub will stage the candidate and restore the preview baseline before publishing.');
    } else {
      fact(reviewFacts, 'Restored preview release', production.previewRestoredRelease, true);
    }
    fact(reviewFacts, 'Approval expires', new Date(production.expiresAt).toLocaleTimeString());
  }
  review.showModal();
}

function setActionBusy(value) {
  busy = value;
  refresh.disabled = value;
  targets.querySelectorAll('button').forEach(button => { button.disabled = value; });
  if (value) clearTimeout(pollTimer);
}

function post(path, body, headers = {}) {
  return fetch(`${API}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-CSRF-Token': state.csrfToken,
      ...headers,
    },
    body,
  });
}

function validPreviewReview({ publisher, previewBaselineRelease, previewRestoredRelease }) {
  if (publisher === 'github-hybrid') {
    return matches(previewReleasePattern, previewBaselineRelease) && previewRestoredRelease === undefined;
  }
  return (publisher === undefined || publisher === 'cheaply-git') && previewBaselineRelease === undefined &&
    matches(previewReleasePattern, previewRestoredRelease);
}

async function fetchProductionReview(selection, candidate) {
  setActionBusy(true);
  setNotice('Checking production approval evidence…');
  try {
    const response = await post('/production/review', JSON.stringify(selection));
    if (!response.ok) throw new Error('Review unavailable');
    const value = await response.json();
    if (value?.target !== 'photo-production' || !reviewIdPattern.test(value.id) ||
        !/^[a-f0-9]{64}$/.test(value.digest) ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now() ||
        !['version', 'commit', 'runId', 'artifactId', 'sha256'].every(key => value[key] === candidate[key]) ||
        typeof value.liveVersion !== 'string' || !value.liveVersion ||
        !/^[a-f0-9]{40}$/.test(value.liveCommit) || !validPreviewReview(value)) {
      throw new Error('Review evidence did not match');
    }
    setNotice('');
    return value;
  } catch {
    setNotice('Could not verify the production review. Refresh the release evidence and try again.', true);
  } finally {
    setActionBusy(false);
    schedulePoll();
  }
}

async function submitProductionApproval({ targetId, reviewId, digest, expiresAt, retry }) {
  if (!retry && expiresAt <= Date.now()) {
    setNotice('The production review expired. Open a fresh review.', true);
    return;
  }
  setActionBusy(true);
  try {
    const response = await post('/production/approvals', JSON.stringify({ targetId, reviewId, digest }));
    if (response.status >= 500) throw new Error('Approval outcome unavailable');
    if (!response.ok) {
      setNotice('Cheaply Git did not accept the approval. Refresh the release evidence and open a fresh review.', true);
      return;
    }
    const approval = await response.json();
    if (approval?.reviewId !== reviewId || approval.status !== 'approved' ||
        !Number.isSafeInteger(approval.approvedAt) || approval.approvedAt <= 0) {
      throw new Error('Approval receipt did not match');
    }
    setActionBusy(false);
    await loadState('Production approval recorded.');
  } catch {
    reviewedRequest = { action: 'approve-production', targetId, reviewId, digest, expiresAt, retry: true };
    reviewNotice.textContent = 'The approval outcome is unknown. Confirm again to retry this same approval.';
    reviewNotice.hidden = false;
    review.showModal();
  } finally {
    setActionBusy(false);
    schedulePoll();
  }
}

async function submitProductionExecution({ targetId, execution }) {
  const { reviewId, digest, commit, version } = execution;
  setActionBusy(true);
  let message;
  let status;
  try {
    const response = await post('/production/executions', JSON.stringify({ targetId, reviewId, digest }));
    if (response.status >= 500) throw new Error('Publish request outcome unavailable');
    if (response.ok) {
      const receipt = await response.json();
      if (receipt?.reviewId !== reviewId || receipt.status !== 'queued') throw new Error('Publish receipt did not match');
      status = 'queued';
      message = 'Production publish request queued. Waiting for the Hosting receipt.';
    } else {
      message = 'Cheaply Git did not accept the publish request. Review the refreshed release evidence.';
    }
  } catch {
    status = 'uncertain';
    message = 'The publish request outcome is unknown. Checking the host receipt.';
  }
  if (status) submittedExecutions.set(targetId, { reviewId, status, commit, version });
  setActionBusy(false);
  await loadState(message);
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!submittedRequests.size && !submittedExecutions.size && !state?.targets.some(awaitingPublisher)) return;
  pollTimer = setTimeout(() => {
    if (busy || document.hidden || review.open) schedulePoll();
    else void loadState('', true);
  }, pollInterval);
}

function settleExecutions(targets) {
  let outcome;
  for (const target of targets) {
    const submitted = submittedExecutions.get(target.id);
    if (!submitted) continue;
    const receipt = currentProductionReceipt(target);
    if (!receipt) continue;
    if (pendingProductionStatuses.has(receipt.status)) {
      submittedExecutions.set(target.id, { ...submitted, status: receipt.status });
      continue;
    }
    submittedExecutions.delete(target.id);
    outcome = receipt.status === 'verified'
      ? { message: 'Production release verified on Hosting.', failed: false }
      : { message: 'The production request closed before publishing.', failed: true };
  }
  return outcome;
}

function settleRequests(targets) {
  let message = '';
  let failed = false;
  for (const target of targets) {
    const submitted = submittedRequests.get(target.id);
    const receipt = target.latestReceipt;
    if (!submitted || receipt?.requestId !== submitted.requestId || !receiptStatuses.has(receipt.status)) continue;
    if (!terminalStatuses.has(receipt.status)) {
      submittedRequests.set(target.id, { ...submitted, status: receipt.status });
      continue;
    }
    submittedRequests.delete(target.id);
    requestKeys.delete(submitted.requestBody);
    failed = receipt.status === 'failed-before-write';
    const outcome = failed ? 'failed before publishing' : 'was verified on hosting';
    message = `Request ${receipt.requestId} ${outcome}.`;
  }
  return { message, failed };
}

async function loadState(message = '', background = false) {
  if (busy) return;
  clearTimeout(pollTimer);
  busy = true;
  refresh.disabled = true;
  targets.setAttribute('aria-busy', 'true');
  if (!background) setNotice('Checking release control availability…');
  let canPoll = true;
  try {
    const response = await fetch(`${API}/state`, { headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin' });
    if (response.status === 401) {
      state = undefined;
      canPoll = false;
      targets.replaceChildren();
      operator.hidden = true;
      const { loginUrl } = await response.json().catch(() => ({}));
      setNotice('Connect your Cheaply Git account to open release control.');
      if (loginUrl === '/release-control/auth/start') {
        const link = node('a', 'Connect Cheaply Git', 'control');
        link.href = loginUrl;
        targets.append(link);
      }
      return;
    }
    if (response.status === 403) {
      state = undefined;
      canPoll = false;
      targets.replaceChildren();
      operator.hidden = true;
      setNotice('Repository administrator access is required for release control.', true);
      return;
    }
    if (!response.ok) throw new Error('Unavailable');
    const value = await response.json();
    if (!Array.isArray(value.targets) || !value.operator?.name) throw new Error('Invalid response');
    state = value;
    const previewOutcome = settleRequests(value.targets);
    const settled = settleExecutions(value.targets) ?? previewOutcome;
    operator.textContent = value.operator.name;
    operator.hidden = false;
    busy = false;
    targets.replaceChildren(...value.targets.map(targetPanel));
    setNotice(settled.message || message || (value.targets.length ? '' : 'No deployment targets are configured.'),
      settled.failed);
  } catch {
    if (!background) {
      state = undefined;
      targets.replaceChildren();
      operator.hidden = true;
    }
    setNotice(message
      ? `${message} The release control service is currently unavailable.`
      : 'The release control service is currently unavailable.', true);
  } finally {
    busy = false;
    refresh.disabled = false;
    targets.setAttribute('aria-busy', 'false');
    if (canPoll) schedulePoll();
  }
}

async function submitRequest(request) {
  if (busy || !request || !state?.csrfToken) return;
  const target = state.targets.find(value => value.id === request.targetId);
  if (!target || awaitingPublisher(target) || !target.allowedActions?.includes(request.action)) return;
  if (request.action === 'approve-production') return submitProductionApproval(request);
  if (request.action === 'promote-production') {
    const execution = candidateFor(target, request.action);
    if (!execution || !['reviewId', 'digest', 'version', 'commit', 'runId', 'artifactId', 'sha256']
      .every(key => execution[key] === request.execution[key])) {
      setNotice('The production approval changed. Review the refreshed release evidence.', true);
      return;
    }
    return submitProductionExecution(request);
  }
  if (!reviewableActions.has(request.action)) return;
  setActionBusy(true);
  const requestBody = JSON.stringify(request);
  let message;
  try {
    if (!requestKeys.has(requestBody)) requestKeys.set(requestBody, crypto.randomUUID());
    const response = await post('/requests', requestBody, { 'Idempotency-Key': requestKeys.get(requestBody) });
    if (response.ok) {
      const receipt = await response.json();
      if (receipt?.status !== 'queued' || receipt.action !== request.action ||
          typeof receipt.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(receipt.requestId)) {
        throw new Error('Receipt missing');
      }
      submittedRequests.set(request.targetId, {
        requestId: receipt.requestId, action: request.action, status: 'queued',
        commit: candidateFor(target, request.action).commit, actor: state.operator.name, requestBody,
      });
      message = `Request ${receipt.requestId} recorded. Check the latest receipt for the outcome.`;
    } else {
      message = 'Cheaply Git did not accept the request. Review the refreshed target before trying again.';
    }
  } catch {
    message = 'The request outcome is unknown. Review the latest receipt before submitting again.';
  }
  busy = false;
  await loadState(message);
}

review.addEventListener('close', () => {
  const request = reviewedRequest;
  reviewedRequest = undefined;
  if (review.returnValue === 'confirm') void submitRequest(request);
  review.returnValue = '';
});
refresh.addEventListener('click', () => { void loadState(); });
void loadState();
