const API = '/release-control/api';
const targets = document.querySelector('#targets');
const notice = document.querySelector('#notice');
const operator = document.querySelector('#operator');
const refresh = document.querySelector('#refresh');
const review = document.querySelector('#review');
const reviewTitle = document.querySelector('#review-title');
const reviewFacts = document.querySelector('#review-facts');
const confirm = document.querySelector('#confirm');
const actions = new Map([
  ['stage-preview', 'Stage preview'],
  ['restore-baseline', 'Restore preview baseline'],
  ['approve-production', 'Approve production'],
  ['promote-production', 'Promote to production'],
  ['rollback-production', 'Roll back production'],
]);
const receiptStatuses = new Map([
  ['queued', 'Queued'],
  ['claimed', 'Publisher running'],
  ['uncertain', 'Checking hosting outcome'],
  ['verified', 'Verified on hosting'],
  ['failed-before-write', 'Failed before publishing'],
]);
const terminalStatuses = new Set(['verified', 'failed-before-write']);
const pollInterval = 5000;

let state;
let reviewedRequest;
let busy = false;
let pollTimer;
const requestKeys = new Map();
const submittedRequests = new Map();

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

function validCandidate(candidate) {
  return candidate &&
    typeof candidate.version === 'string' && candidate.version.length > 0 &&
    /^[a-f0-9]{40}$/.test(candidate.commit) &&
    Number.isSafeInteger(candidate.runId) && candidate.runId > 0 &&
    Number.isSafeInteger(candidate.artifactId) && candidate.artifactId > 0 &&
    /^[a-f0-9]{64}$/.test(candidate.sha256);
}

function candidateFor(target, action) {
  if (action === 'restore-baseline') return target.rollbackCandidate;
  if (action === 'rollback-production') return target.productionRollbackCandidate;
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

function awaitingPublisher(target) {
  const receipt = reportReceipt(target);
  return receiptStatuses.has(receipt?.status) && !terminalStatuses.has(receipt.status);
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

  const footer = node('div', '', 'panel-footer');
  const available = state.csrfToken && typeof target.id === 'string' && Array.isArray(target.allowedActions) && !awaitingPublisher(target)
    ? [...new Set(target.allowedActions)].filter(action => actions.has(action) && validCandidate(candidateFor(target, action)))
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

function openReview(target, action) {
  const candidate = candidateFor(target, action);
  if (busy || !state?.csrfToken || awaitingPublisher(target) ||
      !target.allowedActions.includes(action) || !validCandidate(candidate)) return;
  const { runId, artifactId, sha256, version, commit } = candidate;
  reviewedRequest = { targetId: target.id, action, runId, artifactId, sha256 };
  reviewTitle.textContent = actions.get(action);
  confirm.textContent = 'Submit request';
  reviewFacts.replaceChildren();
  fact(reviewFacts, 'Repository', target.repository);
  fact(reviewFacts, 'Version', version, true);
  fact(reviewFacts, 'Commit', commit, true);
  fact(reviewFacts, 'CI run', runId, true);
  fact(reviewFacts, 'Artifact', artifactId, true);
  fact(reviewFacts, 'SHA-256', sha256, true);
  review.showModal();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!submittedRequests.size && !state?.targets.some(awaitingPublisher)) return;
  pollTimer = setTimeout(() => {
    if (busy || document.hidden || review.open) schedulePoll();
    else void loadState('', true);
  }, pollInterval);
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
    const settled = settleRequests(value.targets);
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
  if (!target || awaitingPublisher(target)) return;
  busy = true;
  clearTimeout(pollTimer);
  refresh.disabled = true;
  targets.querySelectorAll('button').forEach(button => { button.disabled = true; });
  const requestBody = JSON.stringify(request);
  let message;
  try {
    if (!requestKeys.has(requestBody)) requestKeys.set(requestBody, crypto.randomUUID());
    const response = await fetch(`${API}/requests`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-CSRF-Token': state.csrfToken,
        'Idempotency-Key': requestKeys.get(requestBody),
      },
      body: requestBody,
    });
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
