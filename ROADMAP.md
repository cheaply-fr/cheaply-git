# Cheaply Git roadmap

## Product goal

Operate Cheaply Git as an independent Git and software delivery service. Teams use it for source control, reviews, CI, and release evidence. Operators maintain runners and hosting integrations centrally. Docker starts the service. Setup and administration use the browser, including creating and revoking tokens, setting secrets, managing runner profiles, and configuring release destinations. GitHub may host this public project and serve as a migration source. A production installation must be able to build and deploy its enrolled projects without GitHub.

## Milestones

| Milestone | Work | Acceptance |
|---|---|---|
| 1. Reproducible Git service | Pin the server image and publish a fresh-install baseline, persistence layout, health checks, and upgrade procedure. | A clean installation creates a private repository, handles clone and push, and preserves data across service recreation. |
| 2. Identity and repository onboarding | Add TLS gateway guidance, OIDC, project templates, and protected-branch defaults. Document the existing token, secret, and variable screens. | The browser can create, rotate, and revoke scoped credentials and manage project settings. Secret values are masked after entry. Unauthorized users cannot read a private project or change protected refs. |
| 3. Managed CI runner profiles | Package isolated job images and runner configuration. Add browser controls for CPU capability labels, resource limits, scoped enrollment, egress policy, and worker status. Support job cleanup and unattended startup. | An administrator can enroll and assign a managed profile through the UI. Private checkout, artifact upload and download, and restart recovery pass end to end. |
| 4. Local workflow dependencies | Inventory actions and runtime downloads. Publish provenance for supported actions and pinned images, then switch eligible workflows to the local catalog. | A protected build completes with GitHub unavailable. All necessary downloads come from approved sources. |
| 5. Verified releases | Build a trusted publisher that reads successful protected-branch CI, verifies the artifact digest, and records preview, approval, production, and rollback evidence. Add browser controls for deployment targets, scoped credentials, approvals, and rollback. | A target and its credentials can be configured through the UI. A staged candidate serves its exact revision, rollback restores the recorded baseline, and production serves the same approved artifact. |
| 6. Operational readiness | Add encrypted backups, full restore drills, capacity checks, monitoring, and a Maintain project view. Provide admin screens for scheduling backups and viewing maintenance and upgrade status. | Restore Git refs, database, packages, attachments and CI artifacts on a separate host. Show repository authority, runner health, CI state, and deployed revision independently. |
| 7. Project cutover | Complete the Photo pilot, migrate other pilot projects individually, and retire GitHub replication or publishing only after each project has a verified recovery route. | Each project completes its normal changes, reviews, CI, releases and rollback entirely through Cheaply Git and its configured hosting provider. |
| 8. Generic GitHub App bridge | Build one reusable GitHub App that connects selected private GitHub repositories to Cheaply Git CI while GitHub remains the code/review host. Keep per-repository bindings, checks, runner policy and release targets in Cheaply Git. | A private-repository canary creates an exact-SHA required GitHub check from a successful native Cheaply Git run, stores verifiable artifacts on Cheaply Git, and fails closed on drift, missing capacity, public visibility or bad evidence. No paid GitHub-hosted fallback occurs. |
| 9. Private-repository portfolio rollout | Inventory eligible private repositories and their actual workflows, usage, owners, Gitea mirrors, runner requirements and deployment gates. Add a short installation/status section to each participating repository README. Roll out one repository at a time after its owner reviews the plan. | Every enrolled private repository has an owner-approved binding, protected check, isolated runner, artifact/release contract, recovery instructions and cost readback. Public repositories are excluded. |

## Deployment baseline verification

A clean Compose installation served the browser setup form and accepted first-administrator creation through that form. The account persisted and the setup form stayed closed after container recreation. Repository and CI acceptance are tracked above.

## Photo pilot

PixelForge's menu release completed through Cheaply Git validation and the protected GitHub publishing lane: the recorded acceptance included six passing native checks, verified artifact evidence, a preview and rollback, production readiness, and desktop/mobile browser checks. A separate application-wide migration remains incomplete; additional runtime, backend, and portfolio workflows must retain their own per-feature acceptance gates. The generic GitHub App bridge is a design/rollout milestone and has not replaced GitHub workflows across the private repository inventory.

## GitHub repository CI bridge

The requested direction is GitHub for source, branches and reviews, with expensive CI and artifact production on Cheaply Git/R730. The generic App design and per-repository installation contract are in [docs/github-app-ci.md](docs/github-app-ci.md); the current private-repository inventory is in [docs/github-app-rollout-inventory.md](docs/github-app-rollout-inventory.md). This is documentation/planning only: the App, webhook receiver, installation records, synchronization bridge, required Check Run service, and portfolio README changes still need implementation and review. Do not claim a repository has switched merely because the App is installed or a workflow file exists.

App installation is limited to private repositories selected by an authorized owner. GitHub remains authoritative for repository code and protected reviews; the App mirrors an exact event commit into the mapped private Cheaply Git repository and returns a check bound to the same GitHub repository ID and SHA. CI runs only on an approved isolated Cheaply Git profile. If capacity, source parity, or artifact verification is missing, the check stays queued/failed and never falls back to GitHub-hosted compute. Publishing is a separate authority and must retain each application's protected staging, baseline, production, and rollback gates.

Current verified inventory is an account-level view, not a complete enterprise audit or billing report. It found 28 private repositories visible to the authenticated account, of which 25 have a GitHub Actions workflow directory and three do not. This says nothing by itself about recent runs or charges. Before each cutover, inspect recent runs, hosted versus self-hosted runner usage, artifacts, caches, Packages, Codespaces, subscriptions/seats, and the project's deploy path. Keep GitHub workflows intact until the native check and release recovery path pass for that repository.

## PDF → Photo → Video pilot snapshot

Read-only HTTP observations from this workstation at `2026-12-18 10:58 UTC` (recheck before any action):

| Pilot | Public service | R730 rehearsal endpoint | Current gap |
|---|---|---|---|
| PDF Editor | `https://pdfeditor.cheaply.fr/health` returned 200, `status=ok`, commit `719350502a98489117d9f37c8ebaf82f93c83e03`. One `/release.json` attempt timed out; do not infer it is missing. | `127.0.0.1:28086/release.json` and `/health` returned 200, version `0.6.6`, commit `24d72b1b3d1ca7e5d378b37613088d9f1392a7fd`. | Public and rehearsal revisions differ; signed exact-artifact comparison and owner acceptance must establish whether the rehearsal build is the intended candidate before cutover. |
| PixelForge Photo | `/release.json` and `/health` returned 200, version `0.3.26`, release commit `0cf7b9663671ee688cd9a6870306a5f0a49dabc7`. | `127.0.0.1:28141/release.json` and `/health` returned 200, version `0.3.20`, commit `db7ce3fe5f4d6cfab494768af7fbdbbae033aaaa`. | A menu release was accepted earlier, but the currently observed rehearsal is behind production. Reconcile source/build identity and prove a new exact candidate stage/rollback before switching this pipeline. |
| Video Editor Cutline | `/release.json` and `/health` both returned 503. | `127.0.0.1:28085/release.json` returned 200, version `0.1.177`, commit `6016c4c0da253b06e89654ee5acdf83c51d4794e`; `/health` returned 200 but served SPA HTML. | Not ready for traffic or CI cutover. Restore public availability, implement/verify a real health endpoint, then reconcile refs/builds and complete real-browser, staging and rollback acceptance. |

These observations establish neither source-ref parity nor backup/restore, runner recovery, billing, nor failover readiness. Do not change production traffic or disable GitHub Actions based on this table alone.

## Maintain selector and runner gate

At `2026-12-18 11:01 UTC`, Maintain PR [#114](https://github.com/cheaply-fr/maintain-cheaply/pull/114) is an open draft at exact head `24d01dfab78b1adb11e11399dce49905638dcdbb`. A separate local worktree of that exact head passed `pnpm test` (932 tests), `pnpm build`, `scripts/verify-production-config.mjs`, and `wrangler deploy --dry-run`; the test's Workerd fixture reported 62 intercepted requests, zero real network requests/emails, and no production changes. These local results are not GitHub protected checks. Both hosted checks (`Validate Maintain` and `Maintain quality`) remain queued, and the repository runner inventory reports zero runners. The workflows request the dedicated ephemeral `maintain-r730-validate-<run>-<attempt>` label on pull requests. The selector/failover PR remains unmerged and unqualified until those exact protected jobs run on the isolated Maintain validation profile and its isolated staging checks pass. No production Worker route was changed by this local validation.

## R730 service and recovery readback

Read-only host checks at `2026-12-18 11:05 UTC` found Gitea container `cheaply-git-git-1` running healthy on pinned image `docker.gitea.com/gitea@sha256:15ab7fadb44981a2b781f40c712cad07066197f395100ea1c6326e14e5bb073a`. The database header was rollback-compatible with no SQLite WAL/journal sidecars at the sampled instant; the two approved capture mounts currently total about `2.28 GB`. This is a health observation, not a backup.

The host backup preflight reported: zero encrypted archive/checksum pairs; no configured pinned public recovery recipient; no R2 credential file; no Cheaply Git backup startup fixture/task; and no archive available for off-host restore. The Cloudflare `cheaply-git-backups` bucket exists, but no object or recoverable service backup was verified in this check. D: encrypted staging and F: Gitea data are different local volumes on the same host, not independent off-host recovery. Do not call the service recoverable until an encrypted cold capture, verified R2 upload/readback, off-host decryption/restore drill, and unattended schedule all pass.

The separate read-only `Get-CheaplyGitRecoveryManifest.ps1` reported that the running gateway selects/attaches the private Release Control relay, but its source verifier could not match the two reviewed endpoints; it also reported the legacy backend-connected controller is no longer active. Preserve current service traffic while resolving that exact binding discrepancy. The current read-only recovery manifest is schema 1 and explicitly omits archives, credentials, CI runner images/disks, and publisher state, so it is not itself a full recovery kit.
