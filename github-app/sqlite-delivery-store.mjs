import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SHA = /^(?!0{40}$)[0-9a-f]{40}$/i;
const REF = /^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/;
const DELIVERY_ID = /^[0-9a-f-]{16,80}$/i;
const WORKER_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const REPO_COMPONENT = /^[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,120}\.ya?ml$/i;
const ACTOR = /^[A-Za-z0-9-]{1,39}$/;
const EVENTS = new Set(['push', 'pull_request']);

export class DeliveryStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeliveryStoreError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new DeliveryStoreError(code, message);
}

function validateRecord(record) {
  if (!record || typeof record !== 'object' || !DELIVERY_ID.test(record.deliveryId ?? '') ||
      !Number.isSafeInteger(record.installationId) || record.installationId <= 0 ||
      !Number.isSafeInteger(record.repositoryId) || record.repositoryId <= 0 ||
      typeof record.commitSha !== 'string' || !SHA.test(record.commitSha) ||
      typeof record.ref !== 'string' || !REF.test(record.ref) ||
      !EVENTS.has(record.event) ||
      (record.action !== null && typeof record.action !== 'string') ||
      (record.pullRequestNumber !== null &&
        (!Number.isSafeInteger(record.pullRequestNumber) || record.pullRequestNumber <= 0))) {
    reject('invalid_record', 'The CI delivery record is incomplete or invalid.');
  }
}

function publicRecord(row) {
  if (!row) return null;
  return Object.freeze({
    deliveryId: row.delivery_id,
    installationId: row.installation_id,
    repositoryId: row.repository_id,
    commitSha: row.commit_sha,
    ref: row.ref,
    event: row.event,
    action: row.action,
    pullRequestNumber: row.pull_request_number,
    status: row.status,
    createdAt: row.created_at,
    claimCount: row.claim_count,
    workerId: row.worker_id,
    leaseExpiresAt: row.lease_expires_at,
    checkRunId: row.check_run_id ?? null,
    dispatchStartedAt: row.dispatch_started_at ?? null,
    runId: row.run_id,
    lastErrorCode: row.last_error_code,
  });
}

function publicBinding(row) {
  if (!row) return null;
  let pushRefs;
  let pullRequestRefs;
  try {
    pushRefs = JSON.parse(row.allowed_push_refs);
    pullRequestRefs = JSON.parse(row.allowed_pull_request_refs);
  } catch { reject('binding_corrupt', 'Stored private repository binding is invalid.'); }
  if (!Array.isArray(pushRefs) || !Array.isArray(pullRequestRefs)) reject('binding_corrupt', 'Stored private repository binding is invalid.');
  return Object.freeze({
    githubRepositoryId: row.github_repository_id,
    installationId: row.installation_id,
    githubOwner: row.github_owner,
    githubRepositoryName: row.github_repository,
    private: true,
    cheaplyGitRepositoryId: row.cheaply_git_repository_id,
    cheaplyGitOwner: row.cheaply_git_owner,
    cheaplyGitRepositoryName: row.cheaply_git_repository,
    cheaplyGitPrivate: true,
    sourceDirection: row.source_direction,
    workflowId: row.workflow_id,
    allowedPushRefs: Object.freeze(pushRefs),
    allowedPullRequestBaseRefs: Object.freeze(pullRequestRefs),
    enabled: row.enabled === 1,
    approvedBy: row.approved_by,
    updatedAt: row.updated_at,
  });
}

function validRefs(value) {
  return Array.isArray(value) && value.length <= 100 && value.every((ref) => typeof ref === 'string' && REF.test(ref)) &&
    new Set(value).size === value.length;
}

export function createSQLiteDeliveryStore(filename) {
  if (typeof filename !== 'string' || !filename || !isAbsolute(filename) || filename === ':memory:') {
    reject('invalid_database_path', 'The delivery database must use an absolute persistent file path.');
  }
  const path = resolve(filename);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    chmodSync(path, 0o600);
    db.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS github_ci_deliveries (
        delivery_id TEXT PRIMARY KEY,
        installation_id INTEGER NOT NULL CHECK (installation_id > 0),
        repository_id INTEGER NOT NULL CHECK (repository_id > 0),
        commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40),
        ref TEXT NOT NULL CHECK (substr(ref, 1, 11) = 'refs/heads/' AND length(ref) <= 250),
        event TEXT NOT NULL CHECK (event IN ('push', 'pull_request')),
        action TEXT,
        pull_request_number INTEGER CHECK (pull_request_number IS NULL OR pull_request_number > 0),
        status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
        created_at INTEGER NOT NULL,
        claim_count INTEGER NOT NULL DEFAULT 0 CHECK (claim_count >= 0),
        worker_id TEXT,
        lease_expires_at INTEGER,
        check_run_id INTEGER,
        dispatch_started_at INTEGER,
        run_id TEXT,
        last_error_code TEXT,
        CHECK ((status = 'claimed' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL) OR
               (status != 'claimed' AND worker_id IS NULL AND lease_expires_at IS NULL))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS github_ci_deliveries_queue
        ON github_ci_deliveries(status, created_at, delivery_id);
      CREATE TABLE IF NOT EXISTS github_ci_bindings (
        github_repository_id INTEGER PRIMARY KEY CHECK (github_repository_id > 0),
        installation_id INTEGER NOT NULL CHECK (installation_id > 0),
        github_owner TEXT NOT NULL,
        github_repository TEXT NOT NULL,
        cheaply_git_repository_id INTEGER NOT NULL UNIQUE CHECK (cheaply_git_repository_id > 0),
        cheaply_git_owner TEXT NOT NULL,
        cheaply_git_repository TEXT NOT NULL,
        source_direction TEXT NOT NULL CHECK (source_direction = 'github-to-cheaply-git'),
        workflow_id TEXT NOT NULL,
        allowed_push_refs TEXT NOT NULL,
        allowed_pull_request_refs TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        approved_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(github_ci_deliveries)').all().map((column) => column.name));
    if (!columns.has('check_run_id')) db.exec('ALTER TABLE github_ci_deliveries ADD COLUMN check_run_id INTEGER');
    if (!columns.has('dispatch_started_at')) db.exec('ALTER TABLE github_ci_deliveries ADD COLUMN dispatch_started_at INTEGER');
  } catch (error) {
    db.close();
    throw error;
  }

  const insert = db.prepare(`
    INSERT INTO github_ci_deliveries
      (delivery_id, installation_id, repository_id, commit_sha, ref, event, action, pull_request_number, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
    ON CONFLICT(delivery_id) DO NOTHING
  `);
  const byId = db.prepare('SELECT * FROM github_ci_deliveries WHERE delivery_id = ?');
  const nextQueued = db.prepare("SELECT * FROM github_ci_deliveries WHERE status = 'queued' ORDER BY created_at, delivery_id LIMIT 1");
  const claim = db.prepare(`
    UPDATE github_ci_deliveries
    SET status = 'claimed', worker_id = ?, lease_expires_at = ?, claim_count = claim_count + 1
    WHERE delivery_id = ? AND status = 'queued'
  `);
  const reclaim = db.prepare(`
    UPDATE github_ci_deliveries
    SET status = 'queued', worker_id = NULL, lease_expires_at = NULL
    WHERE status = 'claimed' AND lease_expires_at <= ?
  `);
  const finish = db.prepare(`
    UPDATE github_ci_deliveries
    SET status = ?, worker_id = NULL, lease_expires_at = NULL, run_id = COALESCE(?, run_id), last_error_code = ?
    WHERE delivery_id = ? AND status = 'claimed' AND worker_id = ?
  `);
  const release = db.prepare(`
    UPDATE github_ci_deliveries
    SET status = 'queued', worker_id = NULL, lease_expires_at = NULL, last_error_code = ?
    WHERE delivery_id = ? AND status = 'claimed' AND worker_id = ?
  `);
  const setCheckRun = db.prepare(`
    UPDATE github_ci_deliveries SET check_run_id = ?
    WHERE delivery_id = ? AND status = 'claimed' AND worker_id = ? AND (check_run_id IS NULL OR check_run_id = ?)
  `);
  const beginDispatchOnce = db.prepare(`
    UPDATE github_ci_deliveries SET dispatch_started_at = ?
    WHERE delivery_id = ? AND status = 'claimed' AND worker_id = ? AND check_run_id IS NOT NULL AND dispatch_started_at IS NULL
  `);
  const setRunId = db.prepare(`
    UPDATE github_ci_deliveries SET run_id = ?
    WHERE delivery_id = ? AND status = 'claimed' AND worker_id = ? AND dispatch_started_at IS NOT NULL AND (run_id IS NULL OR run_id = ?)
  `);
  const bindingByGitHubId = db.prepare('SELECT * FROM github_ci_bindings WHERE github_repository_id = ?');
  const upsertBinding = db.prepare(`
    INSERT INTO github_ci_bindings (
      github_repository_id, installation_id, github_owner, github_repository,
      cheaply_git_repository_id, cheaply_git_owner, cheaply_git_repository,
      source_direction, workflow_id, allowed_push_refs, allowed_pull_request_refs,
      enabled, approved_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'github-to-cheaply-git', ?, ?, ?, 1, ?, ?)
    ON CONFLICT(github_repository_id) DO UPDATE SET
      installation_id = excluded.installation_id,
      github_owner = excluded.github_owner,
      github_repository = excluded.github_repository,
      cheaply_git_repository_id = excluded.cheaply_git_repository_id,
      cheaply_git_owner = excluded.cheaply_git_owner,
      cheaply_git_repository = excluded.cheaply_git_repository,
      source_direction = excluded.source_direction,
      workflow_id = excluded.workflow_id,
      allowed_push_refs = excluded.allowed_push_refs,
      allowed_pull_request_refs = excluded.allowed_pull_request_refs,
      enabled = 1,
      approved_by = excluded.approved_by,
      updated_at = excluded.updated_at
  `);
  const disableBinding = db.prepare(`
    UPDATE github_ci_bindings SET enabled = 0, updated_at = ?
    WHERE github_repository_id = ? AND installation_id = ? AND enabled = 1
  `);
  const disableInstallationBindings = db.prepare('UPDATE github_ci_bindings SET enabled = 0, updated_at = ? WHERE installation_id = ? AND enabled = 1');
  const listInstallationBindings = db.prepare('SELECT * FROM github_ci_bindings WHERE installation_id = ? ORDER BY github_repository_id');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* Preserve original transaction error. */ }
      throw error;
    }
  }

  return Object.freeze({
    registerPrivateBinding(input) {
      const { installationId, githubRepository, installationRepositoryIds, cheaplyGitRepository, workflowId,
        allowedPushRefs, allowedPullRequestBaseRefs, approvedBy, verification, now = Date.now() } = input ?? {};
      if (!Number.isSafeInteger(installationId) || installationId <= 0 ||
          !githubRepository || !Number.isSafeInteger(githubRepository.id) || githubRepository.id <= 0 ||
          githubRepository.private !== true || githubRepository.archived === true || githubRepository.fork === true ||
          !REPO_COMPONENT.test(githubRepository.owner ?? '') || !REPO_COMPONENT.test(githubRepository.name ?? '') ||
          !Array.isArray(installationRepositoryIds) || !installationRepositoryIds.includes(githubRepository.id) ||
          installationRepositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
          new Set(installationRepositoryIds).size !== installationRepositoryIds.length ||
          !cheaplyGitRepository || !Number.isSafeInteger(cheaplyGitRepository.id) || cheaplyGitRepository.id <= 0 ||
          cheaplyGitRepository.private !== true ||
          !REPO_COMPONENT.test(cheaplyGitRepository.owner ?? '') || !REPO_COMPONENT.test(cheaplyGitRepository.name ?? '') ||
          !WORKFLOW.test(workflowId ?? '') || !validRefs(allowedPushRefs) || !validRefs(allowedPullRequestBaseRefs) ||
          (allowedPushRefs.length === 0 && allowedPullRequestBaseRefs.length === 0) ||
          !ACTOR.test(approvedBy ?? '') || !Number.isSafeInteger(now) || now <= 0 ||
          !verification || ['githubRepositoryVerifiedAt', 'cheaplyGitRepositoryVerifiedAt', 'installationVerifiedAt'].some((key) =>
            !Number.isSafeInteger(verification[key]) || verification[key] > now || now - verification[key] > 60_000)) {
        reject('binding_not_private_or_approved', 'The binding requires fresh selected private repositories and an explicit reviewer.');
      }
      try {
        upsertBinding.run(
          githubRepository.id, installationId, githubRepository.owner, githubRepository.name,
          cheaplyGitRepository.id, cheaplyGitRepository.owner, cheaplyGitRepository.name,
          workflowId, JSON.stringify(allowedPushRefs), JSON.stringify(allowedPullRequestBaseRefs), approvedBy, now,
        );
      } catch { reject('binding_conflict', 'The private repository binding conflicts with an existing mapping.'); }
      return publicBinding(bindingByGitHubId.get(githubRepository.id));
    },

    getPrivateBinding(githubRepositoryId) {
      if (!Number.isSafeInteger(githubRepositoryId) || githubRepositoryId <= 0) reject('invalid_repository_id', 'Repository ID is invalid.');
      return publicBinding(bindingByGitHubId.get(githubRepositoryId));
    },

    reconcileInstallationSelection({ installationId, repositoryIds, suspended = false, now = Date.now() }) {
      if (!Number.isSafeInteger(installationId) || installationId <= 0 || !Array.isArray(repositoryIds) ||
          repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(repositoryIds).size !== repositoryIds.length ||
          typeof suspended !== 'boolean' || !Number.isSafeInteger(now) || now <= 0) {
        reject('installation_selection_invalid', 'Fresh installation selection is invalid.');
      }
      const selected = new Set(repositoryIds);
      return transaction(() => {
        const revoked = [];
        for (const row of listInstallationBindings.all(installationId)) {
          if (suspended || !selected.has(row.github_repository_id)) {
            disableBinding.run(now, row.github_repository_id, installationId);
            if (row.enabled === 1) revoked.push(row.github_repository_id);
          }
        }
        return Object.freeze(revoked);
      });
    },

    revokeInstallation(installationId, now = Date.now()) {
      if (!Number.isSafeInteger(installationId) || installationId <= 0 || !Number.isSafeInteger(now) || now <= 0) {
        reject('installation_identity_invalid', 'Installation identity is invalid.');
      }
      return transaction(() => {
        const revoked = listInstallationBindings.all(installationId).filter((row) => row.enabled === 1).map((row) => row.github_repository_id);
        disableInstallationBindings.run(now, installationId);
        return Object.freeze(revoked);
      });
    },

    acceptAndQueue(record, now = Date.now()) {
      validateRecord(record);
      if (!Number.isSafeInteger(now) || now < 0) reject('invalid_clock', 'Queue timestamp is invalid.');
      const recordSha = record.commitSha.toLowerCase();
      return transaction(() => {
        const inserted = insert.run(
          record.deliveryId, record.installationId, record.repositoryId, recordSha,
          record.ref, record.event, record.action, record.pullRequestNumber, now,
        );
        if (inserted.changes === 1) return Object.freeze({ status: 'queued' });
        const existing = byId.get(record.deliveryId);
        if (!existing) reject('delivery_conflict', 'Delivery ID conflict could not be reconciled.');
        const same = existing.installation_id === record.installationId &&
          existing.repository_id === record.repositoryId && existing.commit_sha === recordSha &&
          existing.ref === record.ref && existing.event === record.event && existing.action === record.action &&
          existing.pull_request_number === record.pullRequestNumber;
        if (!same) reject('delivery_conflict', 'A previously accepted delivery ID has different source identity.');
        return Object.freeze({ status: 'duplicate' });
      });
    },

    claimNext(workerId, { now = Date.now(), leaseMs = 60_000 } = {}) {
      if (typeof workerId !== 'string' || !WORKER_ID.test(workerId) ||
          !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) {
        reject('invalid_claim', 'Worker identity or claim lease is invalid.');
      }
      return transaction(() => {
        reclaim.run(now);
        const row = nextQueued.get();
        if (!row) return null;
        const leaseExpiresAt = now + leaseMs;
        const updated = claim.run(workerId, leaseExpiresAt, row.delivery_id);
        if (updated.changes !== 1) return null;
        return publicRecord(byId.get(row.delivery_id));
      });
    },

    complete(deliveryId, workerId, { runId = null, errorCode = null } = {}) {
      if (!DELIVERY_ID.test(deliveryId ?? '') || !WORKER_ID.test(workerId ?? '') ||
          (runId !== null && (typeof runId !== 'string' || runId.length > 128)) ||
          (errorCode !== null && (typeof errorCode !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(errorCode)))) {
        reject('invalid_completion', 'Worker completion details are invalid.');
      }
      const status = errorCode === null ? 'completed' : 'failed';
      const result = finish.run(status, runId, errorCode, deliveryId, workerId);
      if (result.changes !== 1) reject('claim_mismatch', 'Only the current claim owner can finish this delivery.');
      return publicRecord(byId.get(deliveryId));
    },

    recordCheckRun(deliveryId, workerId, checkRunId) {
      if (!DELIVERY_ID.test(deliveryId ?? '') || !WORKER_ID.test(workerId ?? '') ||
          !Number.isSafeInteger(checkRunId) || checkRunId <= 0) {
        reject('invalid_check_run', 'The GitHub Check Run identity is invalid.');
      }
      return transaction(() => {
        const row = byId.get(deliveryId);
        if (!row || row.status !== 'claimed' || row.worker_id !== workerId) {
          reject('claim_mismatch', 'Only the current claim owner can record a Check Run.');
        }
        if (row.check_run_id !== null && row.check_run_id !== checkRunId) {
          reject('check_run_conflict', 'A different Check Run is already bound to this delivery.');
        }
        setCheckRun.run(checkRunId, deliveryId, workerId, checkRunId);
        return publicRecord(byId.get(deliveryId));
      });
    },

    beginDispatch(deliveryId, workerId, now = Date.now()) {
      if (!DELIVERY_ID.test(deliveryId ?? '') || !WORKER_ID.test(workerId ?? '') ||
          !Number.isSafeInteger(now) || now < 0) {
        reject('invalid_dispatch_intent', 'The Gitea dispatch intent is invalid.');
      }
      return transaction(() => {
        const row = byId.get(deliveryId);
        if (!row || row.status !== 'claimed' || row.worker_id !== workerId) {
          reject('claim_mismatch', 'Only the current claim owner can begin a dispatch.');
        }
        if (row.check_run_id === null) reject('check_run_required', 'A GitHub Check Run must be persisted before Gitea dispatch.');
        if (row.dispatch_started_at !== null) {
          return Object.freeze({ started: false, record: publicRecord(row) });
        }
        const result = beginDispatchOnce.run(now, deliveryId, workerId);
        if (result.changes !== 1) reject('dispatch_intent_conflict', 'The dispatch intent could not be atomically recorded.');
        return Object.freeze({ started: true, record: publicRecord(byId.get(deliveryId)) });
      });
    },

    recordRunId(deliveryId, workerId, runId) {
      if (!DELIVERY_ID.test(deliveryId ?? '') || !WORKER_ID.test(workerId ?? '') ||
          !Number.isSafeInteger(runId) || runId <= 0) {
        reject('invalid_run_id', 'The native workflow run identity is invalid.');
      }
      return transaction(() => {
        const row = byId.get(deliveryId);
        if (!row || row.status !== 'claimed' || row.worker_id !== workerId) {
          reject('claim_mismatch', 'Only the current claim owner can record a workflow run.');
        }
        if (row.dispatch_started_at === null) reject('dispatch_not_started', 'The durable dispatch intent is missing.');
        if (row.run_id !== null && row.run_id !== String(runId)) {
          reject('run_id_conflict', 'A different workflow run is already bound to this delivery.');
        }
        const result = setRunId.run(String(runId), deliveryId, workerId, String(runId));
        if (result.changes !== 1) reject('run_id_conflict', 'The workflow run could not be durably bound.');
        return publicRecord(byId.get(deliveryId));
      });
    },

    release(deliveryId, workerId, errorCode) {
      if (!DELIVERY_ID.test(deliveryId ?? '') || !WORKER_ID.test(workerId ?? '') ||
          typeof errorCode !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(errorCode)) {
        reject('invalid_release', 'Worker release details are invalid.');
      }
      const result = release.run(errorCode, deliveryId, workerId);
      if (result.changes !== 1) reject('claim_mismatch', 'Only the current claim owner can release this delivery.');
      return publicRecord(byId.get(deliveryId));
    },

    get(deliveryId) {
      if (!DELIVERY_ID.test(deliveryId ?? '')) reject('invalid_delivery_id', 'Delivery ID is invalid.');
      return publicRecord(byId.get(deliveryId));
    },

    close() { db.close(); },
  });
}
