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

## Verified release controls

Cheaply Git administration lets a site administrator register a deployment provider and manage trusted publisher connections. Repository administrators use a deployment settings page to choose a target and connect or rotate its scoped credential. Operators use the repository’s release page to review the exact protected CI run, artifact and digest, then stage, roll back, approve or promote it as their role permits. Each action displays the requesting account, result and observed revision. Routine setup and release operations must work in the browser without access to the publisher host.

The publisher independently checks repository identity, protected source, CI result, artifact digest and operator permissions before acting. A deployment target's credentials stay with the trusted publisher. The browser shows credential status and expiry without exposing existing values. A preview rollback restores the recorded baseline and displays the verified receipt before production approval becomes available.

## Deployment baseline verification

A clean Compose installation served the browser setup form and accepted first-administrator creation through that form. The account persisted and the setup form stayed closed after container recreation. Repository and CI acceptance are tracked above.

## Photo pilot

Photo completed all six protected CI shards on Cheaply Git and independently verified the private release artifact. Browser-managed target setup and publisher authorization remain open. The pilot must still stage the verified artifact from the release page, prove preview rollback, promote the approved version, and verify draft deletion on the live site.
