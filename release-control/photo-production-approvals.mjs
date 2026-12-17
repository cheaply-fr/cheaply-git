import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  authorizeReviewedPhotoProduction, photoProductionReviewer, preparePhotoProductionReview, readPhotoProductionCandidate,
} from './photo-production-review.mjs';

const origins = ['https://photoeditor-cheaply.web.app', 'https://photoeditor.cheaply.fr'];
const liveRelease = /^sites\/photoeditor-cheaply\/channels\/live\/releases\/[1-9][0-9]{0,20}$/;
const hostingVersion = /^sites\/photoeditor-cheaply\/versions\/[a-f0-9]{16}$/;

function publicApproval(row) {
  return { reviewId: row.id, status: 'approved', approvedAt: row.approved_at };
}

// Keep this database on the trusted publisher's local disk. The browser only
// receives the review summary or a receipt, never protected authorization.
export function openPhotoProductionApprovals({ databasePath, now = Date.now }) {
  if (typeof databasePath !== 'string' || !isAbsolute(databasePath)) {
    throw new Error('Production approval storage requires a protected absolute database path');
  }
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS photo_production_reviews (
        id TEXT PRIMARY KEY NOT NULL,
        actor_id INTEGER NOT NULL,
        actor_name TEXT NOT NULL,
        digest TEXT NOT NULL,
        review_json TEXT NOT NULL,
        approved_at INTEGER,
        authorization_json TEXT,
        claimed_at INTEGER,
        resolution_json TEXT,
        CHECK ((approved_at IS NULL) = (authorization_json IS NULL)),
        CHECK (claimed_at IS NULL OR approved_at IS NOT NULL),
        CHECK (resolution_json IS NULL OR approved_at IS NOT NULL)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_photo_production_approval
        ON photo_production_reviews((1))
        WHERE approved_at IS NOT NULL AND resolution_json IS NULL;
      CREATE TABLE IF NOT EXISTS photo_production_execution_requests (
        review_id TEXT PRIMARY KEY NOT NULL REFERENCES photo_production_reviews(id),
        queued_at INTEGER NOT NULL
      ) STRICT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  const find = db.prepare('SELECT * FROM photo_production_reviews WHERE id = ?');
  const active = db.prepare(`SELECT * FROM photo_production_reviews
    WHERE approved_at IS NOT NULL AND resolution_json IS NULL`);
  const insert = db.prepare(`INSERT INTO photo_production_reviews (id, actor_id, actor_name, digest, review_json)
    VALUES (?, ?, ?, ?, ?)`);
  const accept = db.prepare(`UPDATE photo_production_reviews SET approved_at = ?, authorization_json = ?
    WHERE id = ? AND approved_at IS NULL`);
  const requested = db.prepare('SELECT queued_at FROM photo_production_execution_requests WHERE review_id = ?');
  const enqueue = db.prepare('INSERT INTO photo_production_execution_requests (review_id, queued_at) VALUES (?, ?)');
  const latestForActor = db.prepare(`SELECT reviews.* FROM photo_production_reviews AS reviews
    JOIN photo_production_execution_requests AS requests ON reviews.id = requests.review_id
    WHERE reviews.actor_id = ? AND reviews.actor_name = ? ORDER BY requests.queued_at DESC, requests.rowid DESC LIMIT 1`);
  const claim = db.prepare(`UPDATE photo_production_reviews SET claimed_at = ?
    WHERE id = ? AND approved_at IS NOT NULL AND claimed_at IS NULL AND resolution_json IS NULL
      AND EXISTS (SELECT 1 FROM photo_production_execution_requests WHERE review_id = photo_production_reviews.id)`);
  const resolve = db.prepare(`UPDATE photo_production_reviews SET resolution_json = ?
    WHERE id = ? AND resolution_json IS NULL`);

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return Object.freeze({
    reviewableCandidate({ snapshot, actor }) {
      if (active.get()) return null;
      try { return readPhotoProductionCandidate({ snapshot, actor, now }); }
      catch { return null; }
    },

    issue({ snapshot, actor }) {
      const { record, review } = preparePhotoProductionReview({ snapshot, actor, now });
      return transaction(() => {
        if (active.get()) throw new Error('A Photo production release approval is already open');
        insert.run(review.id, record.actor.id, record.actor.name, review.digest, JSON.stringify(record));
        return review;
      });
    },

    approve({ reviewId, digest, actor, snapshot }) {
      const approver = photoProductionReviewer(actor);
      return transaction(() => {
        const row = find.get(reviewId);
        if (!row || row.actor_id !== approver.id || row.actor_name !== approver.name || row.digest !== digest) {
          throw new Error('Photo production review or approver does not match');
        }
        // A lost response can be recovered after expiry. This path only returns
        // the earlier receipt and does not create another authorization.
        if (row.approved_at !== null) return publicApproval(row);
        if (active.get()) throw new Error('A Photo production release approval is already open');
        const accepted = authorizeReviewedPhotoProduction({
          record: JSON.parse(row.review_json), digest, actor, snapshot, now,
        });
        const result = accept.run(accepted.approvedAt, JSON.stringify(accepted.authorization), reviewId);
        if (result.changes !== 1) throw new Error('Photo production review was already decided');
        return { reviewId, status: 'approved', approvedAt: accepted.approvedAt };
      });
    },

    readExecutionCandidate({ actor }) {
      const approver = photoProductionReviewer(actor);
      const row = active.get();
      if (!row || row.actor_id !== approver.id || row.actor_name !== approver.name ||
          row.claimed_at !== null || requested.get(row.id)) return null;
      const { version, commit, runId, artifactId, zipSha256 } = JSON.parse(row.authorization_json);
      return { reviewId: row.id, digest: row.digest, version, commit, runId, artifactId, sha256: zipSha256 };
    },

    enqueueExecution({ reviewId, digest, actor, includeCreated = false }) {
      const approver = photoProductionReviewer(actor);
      return transaction(() => {
        const row = find.get(reviewId);
        if (!row || row.actor_id !== approver.id || row.actor_name !== approver.name ||
            row.digest !== digest || row.approved_at === null) {
          throw new Error('Production execution requires the exact approval and approver');
        }
        const created = !requested.get(reviewId);
        if (created) {
          if (row.claimed_at !== null || row.resolution_json !== null) {
            throw new Error('The production approval has already been processed');
          }
          enqueue.run(reviewId, now());
        }
        return { reviewId, status: 'queued', ...(includeCreated === true ? { created } : {}) };
      });
    },

    readQueuedExecution() {
      const row = active.get();
      if (!row || !requested.get(row.id)) return null;
      return { reviewId: row.id, digest: row.digest, claimed: row.claimed_at !== null };
    },

    readLatestExecution({ actor }) {
      const approver = photoProductionReviewer(actor);
      const row = latestForActor.get(approver.id, approver.name);
      if (!row) return null;
      return row.resolution_json ? JSON.parse(row.resolution_json) :
        { reviewId: row.id, status: row.claimed_at === null ? 'queued' : 'uncertain' };
    },

    // The host rechecks the complete bound observation under the production
    // publisher lock. A claimed approval uses the existing recovery path.
    readOpen() {
      const row = active.get();
      return row ? {
        record: JSON.parse(row.review_json), digest: row.digest,
        authorization: JSON.parse(row.authorization_json), approvedAt: row.approved_at, claimedAt: row.claimed_at,
      } : null;
    },

    claimOpen(reviewId) {
      return transaction(() => claim.run(now(), reviewId).changes === 1);
    },

    // An approval whose evidence changed can close only before the publisher
    // claims it. A claimed or possibly applied operation must be reconciled.
    closeUnclaimed(reviewId, reason) {
      if (!['evidence-changed', 'operator-access-revoked'].includes(reason)) {
        throw new Error('Production approval requires an exact pre-publish closure reason');
      }
      return transaction(() => {
        const row = find.get(reviewId);
        if (!row || row.approved_at === null || row.claimed_at !== null || row.resolution_json !== null) {
          throw new Error('Photo production approval is no longer unclaimed');
        }
        resolve.run(JSON.stringify({ reviewId, status: 'closed-before-publish', reason }), reviewId);
      });
    },

    // Called under the publisher lock after exact terminal run, write fence,
    // and live/preview baseline verification. Retain the claim and its proof.
    recordFailedBeforeStage(reviewId, githubRunId) {
      if (!Number.isSafeInteger(githubRunId) || githubRunId <= 0) {
        throw new Error('Production recovery requires an exact failed GitHub run');
      }
      return transaction(() => {
        const row = find.get(reviewId);
        const bound = row && JSON.parse(row.review_json).bound;
        if (!row || row.claimed_at === null || row.resolution_json !== null ||
            bound.publisher !== 'github-hybrid' || !bound.rehearsalPlan || !requested.get(reviewId)) {
          throw new Error('Photo production recovery requires an open claimed hybrid rehearsal');
        }
        const result = { reviewId, status: 'closed-before-publish', reason: 'github-failed-before-stage', githubRunId };
        resolve.run(JSON.stringify(result), reviewId);
        return result;
      });
    },

    // Call only with independently verified output from the trusted publisher.
    recordVerified(reviewId, observed) {
      return transaction(() => {
        const row = find.get(reviewId);
        if (!row || row.claimed_at === null) throw new Error('Photo release has no claimed approval');
        const authorization = JSON.parse(row.authorization_json);
        const live = observed?.live;
        if (observed?.commit !== authorization.commit || observed.version !== authorization.version ||
            !Array.isArray(observed.origins) || observed.origins.length !== origins.length ||
            origins.some(origin => !observed.origins.includes(origin)) ||
            !liveRelease.test(live?.name ?? '') || !hostingVersion.test(live?.version ?? '') ||
            live.name === authorization.liveBaseline.name || live.version === authorization.liveBaseline.version) {
          throw new Error('Photo production readback differs from the approved release');
        }
        const verified = {
          reviewId, status: 'verified', commit: observed.commit, version: observed.version,
          live: { name: live.name, version: live.version },
        };
        const encoded = JSON.stringify(verified);
        if (row.resolution_json !== null && row.resolution_json !== encoded) {
          throw new Error('The verified Photo production receipt is immutable');
        }
        if (row.resolution_json === null) resolve.run(encoded, reviewId);
        return verified;
      });
    },

    close() { db.close(); },
  });
}
