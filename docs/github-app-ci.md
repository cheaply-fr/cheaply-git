# Cheaply Git GitHub App: private repository CI bridge

**Status:** design and installation contract. The GitHub App registration, webhook service, installation records, and migration for the inventory below are not yet implemented. Installing the App or disabling GitHub Actions is not implied by this document.

**Private-repository webhook prototype:** the `github-app/` modules implement a bounded HTTP webhook endpoint, raw-body HMAC verification, selected-private eligibility checks, fresh-metadata authorization, exact SHA and explicitly configured branch-ref gating, and a SQLite idempotent delivery queue with claims and leases. A production-shaped GitHub REST reader signs short-lived App JWTs, verifies the installation is selected and not suspended, mints only a metadata-read installation token, and fully paginates selected repository metadata. The Check Runs writer requests an installation token for only the exact repository with `metadata:read` and `checks:write`, starts a check on the supplied full commit SHA, and completes only the persisted check after re-reading and matching repository, SHA, delivery ID, name, App identity, and in-progress status. The new `cheaply-git-actions.mjs` adapter dispatches a named workflow to one configured Gitea repository/ref, asks Gitea for the exact run ID, and validates the returned run against the repository, workflow path, event, branch, and expected full SHA before the caller can accept it. Its HTTP behavior is currently tested with mocked Gitea responses, not against the live R730 service. The suite has **52 passing Node tests** on Node 24.22.1. This remains a prototype: no generic GitHub App is registered or installed, no live API/webhook service is deployed, and the adapters are not yet composed into a worker. Installation add/remove/revocation, GitHub source import, artifact evidence, persistent credential binding, production service deployment, and live end-to-end canary remain missing. The queue uses Node's built-in `node:sqlite` (available since Node 22.5 and no longer flag-gated since 22.13, but still experimental in Node 22); pin and verify the actual service runtime, transaction recovery, file permissions, and inclusion of this database in the encrypted backup before any production receiver is enabled.

## Product boundary

GitHub remains the code host and the place for pull requests, reviews, and protected branches. One generic Cheaply Git GitHub App connects a selected private GitHub repository to its private Cheaply Git repository. The App moves CI checks and artifact production to Cheaply Git; it does not replace GitHub repository hosting, pull-request review, identity, or branch protection. Release publishing stays in a separate trusted publisher with provider credentials that CI runners cannot read.

The same App serves any supported private repository. Repository-specific settings are data in Cheaply Git, not separate App code or per-project Apps. Installation access must be configured as selected repositories and include only owner-approved private repositories. GitHub documents that an App requesting repository permissions still has at least read-only access to public repositories; therefore “private-only” means the App is installed only on selected private repositories and the service never binds, mirrors, schedules, or stores CI artifacts for public repositories. The service must verify `repository.private === true` from a fresh authenticated GitHub read before accepting a binding or processing a delivery; reject public repositories and stop scheduling if a repository becomes public.

## Components and trust boundaries

1. **GitHub App webhook receiver:** verifies `X-Hub-Signature-256`, validates event type and installation, deduplicates `X-GitHub-Delivery`, and records the exact repository ID, event, ref, commit SHA, PR number, and source installation. Never trusts a repository name or SHA supplied only by the browser.
2. **Private repository binding:** stores the GitHub numeric repository ID and owner/name, Cheaply Git repository ID and owner/name, workflow policy, runner profile, artifact policy, and optional publisher target. Enforce one explicit source direction per repository. For this integration the source direction is GitHub → Cheaply Git; never push CI changes or generated refs back to GitHub.
3. **Source bridge:** obtains a short-lived GitHub App installation token limited to the one selected repository and read-only contents. It imports the exact event commit into the mapped private Gitea repository or a short-lived isolated CI ref. It verifies the fetched object SHA before dispatch. Ref divergence, non-fast-forward state, missing fork access, deleted refs, and public repositories fail closed; no force update or guessed source is allowed.
4. **CI orchestrator:** dispatches the configured native Gitea workflow on the exact source SHA and attempt. It writes a pending GitHub Check Run before dispatch and updates that same check with the terminal result. The bridge records Gitea run ID, attempt, runner profile, artifact IDs, archive digest, and timestamps.
5. **Isolated runner:** executes the repository's workflow in its assigned managed profile. Pull-request jobs receive no publishing or cloud credentials, host socket, Gitea administration token, or GitHub App private key. Egress is limited by the profile. A missing R730 runner leaves the check queued/blocked; it never falls back to paid GitHub-hosted compute automatically.
6. **Artifact store and publisher:** build artifacts remain private in Cheaply Git with source SHA, run, attempt, ID, and independently verified digest. A separate publisher may consume an approved artifact only after protected checks and release policy pass. The GitHub App and general CI runner do not receive production provider credentials.

## GitHub App permissions and events

Create one App owned by a controlled Cheaply organization account. Request only:

- **Repository contents: read** — fetch the private source revision.
- **Pull requests: read** — associate a source commit with its PR and target branch.
- **Checks: read and write** — create and update the Cheaply Git check for the exact commit.
- **Metadata: read** — GitHub's required repository metadata access.

Do not request Actions, Administration, Deployments, Secrets, Contents write, or Organization administration permissions for the CI bridge. Subscribe only to `installation`, `installation_repositories`, `push`, `pull_request`, `check_suite`, and `check_run` events needed for installation changes, source events, and user-requested check reruns. If later functionality needs additional permission, add it as a separate reviewed change with a least-privilege reason.

The App private key and webhook secret live in the protected Cheaply Git control plane. Installation access tokens are short-lived, repository-limited, kept server-side, and never sent to jobs or written to logs. Each Gitea binding uses a repository-limited service identity; if the installed Gitea version cannot express repository-scoped API tokens, use a distinct non-admin service identity per repository and prove its effective permissions.

## Per-repository installation procedure

Each private repository gets a short `README.md` section linking to this shared procedure and recording its values in a project-specific table. The code owner or an organization admin completes the following in Cheaply Git's browser UI:

1. **Check eligibility:** confirm the GitHub repository is private, not archived, and the installer is an authorized owner/admin. Record its numeric repository ID. Public repos, forks without an approved owner, and repositories with unresolved source divergence stay uninstalled.
2. **Install the App for selected repositories only:** on GitHub's installation page choose **Only select repositories**. Never choose **All repositories**. Select only repositories that have just been rechecked as private and approved by their owner; confirm the selected repository list and permissions before saving. Public repositories and public forks must not be selected. If GitHub does not offer a selected-repositories option for the installation scope, stop and do not install.
3. **Bind the Cheaply Git repository:** select the existing private Gitea repository; record the numeric ID, owner/name, and explicit GitHub → Cheaply Git source direction. Compare all heads and tags. Resolve every divergent ref under a reviewed no-overwrite plan before enabling dispatch.
4. **Choose execution policy:** select a reviewed workflow file, accepted event/ref patterns, managed runner profile, resource caps, egress profile, artifact retention, and required check name. Do not use shared production runner labels for PR code.
5. **Choose release integration separately:** if the project deploys, choose an already provisioned publisher target and identify its preview, health, baseline, and rollback contract. The CI binding cannot create or expand provider credentials.
6. **Run an isolated canary:** send one pull-request check and one protected-branch check for exact known SHAs. Verify the app-authored Check Runs, Gitea run/attempt, correct R730 profile, and artifact download plus digest. Test duplicate webhook delivery and stale-SHA rejection. Verify an unauthorized actor, public repo, wrong Gitea repo, missing runner, and artifact corruption all fail closed.
7. **Prove release safety:** stage the exact verified artifact, test rollback to the recorded baseline, and verify the live/preview endpoints and UI. No production switch occurs before the project's own acceptance gate passes.
8. **Switch required checks for this repo:** add the Cheaply Git App's named check to the existing protected branch rule, wait for a clean required run, and only then disable or remove the redundant costly GitHub Actions jobs through a reviewed change. Preserve GitHub-only security, compliance, or administrative workflows when needed. Never disable branch protection or allow a paid hosted fallback as a workaround.
9. **Record and recover:** write the source SHA, mirror freshness, workflow/run/attempt, runner profile, artifact digest, publisher target, deployed revision, and rollback receipt in the project's `README.md` and Maintain. Document how to pause App dispatch and restore the prior GitHub workflow without overwriting refs.

The repository currently exercises the prototype with `node --test github-app/*.test.mjs`. The source-delivery adapter consumes fresh repository metadata from the fully paginated installation list, then requires the exact owner-approved binding and SQLite atomic queue; the loopback integration proves one private event queues and duplicates safely while a fresh public-visibility downgrade is rejected without enqueue. The installation and Check Runs adapters are tested against mocked HTTPS responses; they reject all-repository selection, broader-than-exact tokens, incomplete pagination, mismatched check identity, and redirects. A real App registration/live API smoke test, installation add/remove revocation flow, exact Git source bridge, Gitea dispatch and required-check lifecycle integration, artifact evidence, and production service deployment are still required. Webhook payload visibility and selection fields alone are not sufficient authority.

## Check and run identity

The App's required Check Run is bound to the exact GitHub repository ID and commit SHA. A successful Gitea run cannot satisfy a different SHA, repository, workflow, attempt, or artifact. The bridge must reject stale completions after a newer run is active. Retried jobs use a new attempt and cannot silently replace the first attempt's evidence. GitHub branch protection must require the App-created check only after its canary is proven.

## Rollout and cost controls

Install only on private repositories. Migrate one repository at a time through the required acceptance gates; do not make a bulk change to branch rules or deploy credentials. Keep existing GitHub Actions workflows available until that repository's Cheaply Git checks, artifact path, deployment, and rollback pass. After cutover, stop redundant costly GitHub Actions compute for that repo with a reviewed change. A missing R730 worker must block or queue the check; it must not start GitHub-hosted compute or publish from a stale artifact.

Workflow presence is not billed usage. Before disabling jobs, capture the repo's recent Actions runs, runner type, caches/artifacts, Packages/Codespaces or other billable dependencies, and available billing evidence. Do not delete historical artifacts as a cost shortcut. Verify billing separately after the metering window.

## Current acceptance status

The account-level inventory on 2026-12-18 found 28 private repositories visible to the current authenticated GitHub account; 25 have a `.github/workflows` directory. Only PDF Editor and PixelForge currently contain a `.gitea/workflows/ci.yml` file in their GitHub default-branch source. This inventory does not prove that the private Gitea repositories are configured or that a run is successful. No generic GitHub App is registered or installed by this document. See [the rollout inventory](github-app-rollout-inventory.md) for organizations and workflow-bearing private repos.

## References

- [Installing a GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)
- [Building CI checks with a GitHub App](https://docs.github.com/en/enterprise-cloud@latest/apps/creating-github-apps/writing-code-for-a-github-app/building-ci-checks-with-a-github-app)
- [GitHub webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)
- [Choosing permissions for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)
