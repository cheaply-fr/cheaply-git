const repository = 'cheaply-fr/pixelforge-photo-editor';
const workflow = 'ci-cd.yml';
const workflowPath = `.github/workflows/${workflow}`;
const workflowUrl = `https://api.github.com/repos/${repository}/actions/workflows/${workflow}`;
const runsUrl = `https://api.github.com/repos/${repository}/actions/runs`;
const runPage = id => `https://github.com/${repository}/actions/runs/${id}`;
const jobName = 'Publish Photo from Cheaply Git';
const jobLabel = 'photo-github-publish';
const publishSteps = [
  'Validate hybrid dispatch inputs',
  'Checkout protected GitHub revision',
  'Verify the approved Cheaply Git handoff',
  'Authenticate to Google Cloud',
  'Complete the approved Photo release',
];
const interrupted = new Set(['failure', 'cancelled', 'timed_out']);
const reviewPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const tokenPattern = /^[A-Za-z0-9._~-]{20,8192}$/;
const jsonType = /^application\/json(?:;.*)?$/i;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const stepTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const recentMilliseconds = 7 * 24 * 60 * 60 * 1000;
const responseBytes = 1024 * 1024;
const pageSize = 100;
const timeoutMilliseconds = 15_000;
const unavailable = 'The PixelForge GitHub release connection is unavailable';

const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const utcSecond = milliseconds => new Date(Math.floor(milliseconds / 1000) * 1000)
  .toISOString().replace('.000Z', 'Z');

async function boundedJson(response, bytes = responseBytes) {
  if (!matches(jsonType, response.headers.get('content-type')) || !response.body) throw new Error(unavailable);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > bytes) throw new Error(unavailable);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function completePage(value, property) {
  const rows = value?.[property];
  // Refuse to infer uniqueness from an incomplete search result. The host
  // narrows the run lookup to the time window recorded in its handoff.
  if (!Array.isArray(rows) || value.total_count !== rows.length || rows.length > pageSize || !rows.every(isRecord)) {
    throw new Error(unavailable);
  }
  return rows;
}

function searchWindow(notBefore, notAfter, now) {
  if (notBefore === undefined && notAfter === undefined) {
    notAfter = now();
    notBefore = notAfter - recentMilliseconds;
  }
  if (!positiveInt(notBefore) || !positiveInt(notAfter) || notAfter < notBefore ||
      notAfter - notBefore > recentMilliseconds || notAfter > 253402300799999) {
    throw new TypeError('An exact PixelForge GitHub release lookup window is required');
  }
  return { first: utcSecond(notBefore), last: utcSecond(notAfter), notAfter };
}

function terminalPublish(run, title, { first, notAfter }, allowInterrupted) {
  return positiveInt(run?.id) && run.display_title === title &&
    [workflowPath, `${workflowPath}@main`, `${workflowPath}@refs/heads/main`].includes(run.path) &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.event === 'workflow_dispatch' && run.head_branch === 'main' && matches(commitPattern, run.head_sha) &&
    run.run_attempt === 1 && run.status === 'completed' &&
    (run.conclusion === 'success' || (allowInterrupted && interrupted.has(run.conclusion))) &&
    matches(utcTimestamp, run.created_at) && run.created_at >= first && Date.parse(run.created_at) < notAfter &&
    run.html_url === runPage(run.id);
}

function reachedPublisher(job, run) {
  if (!Array.isArray(job.steps) || job.steps.length > pageSize) return false;
  let lastNumber = 0;
  for (const name of publishSteps) {
    const steps = job.steps.filter(step => step?.name === name);
    const [step] = steps;
    if (steps.length !== 1 || !positiveInt(step.number) || step.number <= lastNumber ||
        step.status !== 'completed' || !matches(stepTimestamp, step.started_at) ||
        !(Date.parse(step.started_at) >= Date.parse(run.created_at)) ||
        (step.conclusion !== 'success' && (name !== publishSteps.at(-1) || !interrupted.has(step.conclusion)))) {
      return false;
    }
    lastNumber = step.number;
  }
  return true;
}

// Store the GitHub App installation credential in the trusted host only. This
// transport can dispatch the PixelForge release job and read its run evidence.
export function createPhotoGithubHybridApi({ readToken, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if ([readToken, fetchImpl, now].some(dependency => typeof dependency !== 'function')) {
    throw new TypeError('The PixelForge GitHub release connection requires a protected token reader');
  }

  async function request(url, decode, body) {
    try {
      const token = await readToken();
      if (!matches(tokenPattern, token)) throw new Error(unavailable);
      const response = await fetchImpl(url, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMilliseconds),
        headers: {
          Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
          'User-Agent': 'Cheaply-Git-Photo-Publisher', 'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response || response.redirected !== false) throw new Error(unavailable);
      return await decode(response);
    } catch { throw new Error(unavailable); }
  }

  return Object.freeze({
    async dispatchWorkflow({ workflow: target, ref, inputs } = {}) {
      const requestId = inputs?.photo_hybrid_request;
      const sha256 = inputs?.photo_hybrid_sha256;
      if (target !== workflow || ref !== 'main' || !isRecord(inputs) || Object.keys(inputs).length !== 2 ||
          !Object.hasOwn(inputs, 'photo_hybrid_request') || !Object.hasOwn(inputs, 'photo_hybrid_sha256') ||
          !matches(reviewPattern, requestId) || !matches(digestPattern, sha256)) {
        throw new TypeError('The exact PixelForge hybrid workflow handoff is required');
      }
      return request(`${workflowUrl}/dispatches`, async response => {
        if (response.status === 204) return null;
        if (response.status !== 200) throw new Error(unavailable);
        const result = await boundedJson(response, 16 * 1024);
        const id = result?.workflow_run_id;
        if (!positiveInt(id) || result.run_url !== `${runsUrl}/${id}` || result.html_url !== runPage(id)) {
          throw new Error(unavailable);
        }
        return { id, html_url: result.html_url };
      }, { ref: 'main', inputs: { photo_hybrid_request: requestId, photo_hybrid_sha256: sha256 },
        return_run_details: true });
    },

    async readGithubRun({ reviewId, notBefore, notAfter, allowInterrupted = false } = {}) {
      if (!matches(reviewPattern, reviewId) || typeof allowInterrupted !== 'boolean') {
        throw new TypeError('An exact PixelForge release review ID is required');
      }
      const window = searchWindow(notBefore, notAfter, now);
      const title = `PixelForge hybrid ${reviewId}`;
      const query = new URLSearchParams({ branch: 'main', event: 'workflow_dispatch',
        created: `${window.first}..${window.last}`, per_page: String(pageSize) });
      const matched = await request(`${workflowUrl}/runs?${query}`, async response => {
        if (response.status !== 200) throw new Error(unavailable);
        return completePage(await boundedJson(response), 'workflow_runs').filter(run => run.display_title === title);
      });
      const [run] = matched;
      if (matched.length !== 1 || !terminalPublish(run, title, window, allowInterrupted)) return null;

      // The workflow can appear green when its publish job is skipped. Read
      // the actual first-attempt job and require its isolated publish label.
      const jobs = await request(`${runsUrl}/${run.id}/attempts/1/jobs?per_page=${pageSize}`, async response => {
        if (response.status !== 200) throw new Error(unavailable);
        return completePage(await boundedJson(response), 'jobs');
      });
      const publishJobs = jobs.filter(job => job.name === jobName);
      const [job] = publishJobs;
      if (publishJobs.length !== 1 || !positiveInt(job.id) || job.run_id !== run.id || job.head_sha !== run.head_sha ||
          job.status !== 'completed' || !Array.isArray(job.labels) ||
          !job.labels.includes(jobLabel) || jobs.some(other => other !== job && other.conclusion !== 'skipped')) return null;
      const needsStepEvidence = run.conclusion !== 'success';
      if (needsStepEvidence
        ? !allowInterrupted || (job.conclusion !== 'success' && !interrupted.has(job.conclusion)) || !reachedPublisher(job, run)
        : job.conclusion !== 'success') return null;
      return { id: run.id, path: workflowPath, event: run.event, head_branch: run.head_branch, head_sha: run.head_sha,
        run_attempt: run.run_attempt, status: run.status, conclusion: run.conclusion,
        display_title: run.display_title, html_url: run.html_url, created_at: run.created_at,
        ...(needsStepEvidence ? { publisherReached: true } : {}) };
    },
  });
}
