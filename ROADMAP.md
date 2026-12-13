# Cheaply Git roadmap

## Product goal

Operate Cheaply Git as an independent Git and software delivery service. Teams use it for source control, reviews, CI, and release evidence. Operators maintain runners and hosting integrations centrally. GitHub may host this public project and serve as a migration source. A production installation must be able to build and deploy its enrolled projects without GitHub.

## Milestones

| Milestone | Work | Acceptance |
|---|---|---|
| 1. Reproducible Git service | Pin the server image and publish a fresh-install baseline, persistence layout, health checks, and upgrade procedure. | A clean installation creates a private repository, handles clone and push, and preserves data across service recreation. |
| 2. Identity and repository onboarding | Add TLS gateway guidance, OIDC, machine credential guidance, project templates, and protected-branch defaults. | Browser, Git, and runner flows work through their normal entry points. Unauthorized users cannot read a private project or change protected refs. |
| 3. Managed CI runner profiles | Package isolated job images and runner configuration. Provide CPU capability labels, resource limits, scoped enrollment, egress policy, job cleanup, and unattended startup. | A new project can run CI using a managed label. Private checkout, artifact upload and download, and restart recovery pass end to end. |
| 4. Local workflow dependencies | Inventory actions and runtime downloads. Publish provenance for supported actions and pinned images, then switch eligible workflows to the local catalog. | A protected build completes with GitHub unavailable. All necessary downloads come from approved sources. |
| 5. Verified releases | Build a trusted publisher that reads successful protected-branch CI, verifies the artifact digest, and records preview, approval, production, and rollback evidence. Add provider adapters. | A staged candidate serves its exact revision, rollback restores the recorded baseline, and production serves the same approved artifact. |
| 6. Operational readiness | Add encrypted backups, full restore drills, capacity checks, monitoring, upgrade and rollback procedures, and a Maintain project view. | Restore Git refs, database, packages, attachments and CI artifacts on a separate host. Show repository authority, runner health, CI state, and deployed revision independently. |
| 7. Project cutover | Complete the Photo pilot, migrate other pilot projects individually, and retire GitHub replication or publishing only after each project has a verified recovery route. | Each project completes its normal changes, reviews, CI, releases and rollback entirely through Cheaply Git and its configured hosting provider. |

## Deployment baseline verification

A clean Compose installation passed the HTTP health check, created its first administrator, and retained that account after container recreation. Repository and CI acceptance are still tracked above.

## Photo pilot

Photo has exercised private checkout and the WebAssembly SIMD preflight on an isolated runner. In its first run one shard failed during Git pack creation when the server ran out of task slots. The public baseline includes the proposed two-thread server limit. Full validation still requires six passing shards, a private artifact readback, staged deployment and rollback, production promotion, and browser verification of draft deletion.
