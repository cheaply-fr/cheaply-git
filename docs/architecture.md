# Architecture

| Component | Responsibility |
|---|---|
| Gitea | Git repositories, pull requests, branch rules, Actions scheduling, logs and artifact metadata. The reference service persists data to Docker volumes. |
| Gateway and identity | The production pattern terminates TLS at a gateway and uses OIDC for browser identity. Git tools and runners use service credentials scoped to their intended repositories. |
| Runner | Polls Gitea for jobs, runs them under the selected isolated profile and uploads results. Keep workload permissions separate from host administration and production publishing. |
| Artifact storage | Retains private CI output associated with the source revision, workflow run, attempt and artifact identity. A publisher verifies the downloaded archive digest independently. |
| Publisher | Controls preview and production releases. Rechecks the protected revision and required jobs, records release evidence, and rehearses rollback before enabling promotion. |
| Maintain | Displays repository authority, CI evidence, and observed release state. A passing run and a verified deployment have separate status. |

The reference configuration packages Gitea. Gateway, runners, publisher, and Maintain integration are separate platform components with different credentials and deployment lifecycles. The roadmap tracks their public packaging and end-to-end acceptance.

## Browser-managed releases

Cheaply Git administration owns deployment provider connections and publisher enrollment. Project settings own targets, credentials and operator roles for that repository. The release page submits authenticated deployment requests and displays receipts. The publisher separately resolves each request against protected CI and verifies the artifact before touching Hosting. General CI jobs receive neither Hosting credentials nor access to publisher state.

Every request ties the operation to the repository, approved commit, CI run, artifact digest and current deployment baseline. Approval attaches to those exact values. If a browser loses the response, reopening the release shows the recorded request and receipt so the operator can reconcile it before sending another one.

Photo production promotion requires a separate publish confirmation by the administrator who approved the release. The controller queues the exact review ID and digest in the host's approval store. The host checks current repository access, the matching preview stage and restore, and exclusive Hosting authority before claiming the request. The claim survives a restart. The worker reconciles a claimed request through provider and public URL readback before reporting a verified release.

Photo uses the same approval queue for direct Cheaply Git publishing and GitHub hybrid publishing. The selected publisher is part of the reviewed evidence. Hybrid mode requires the current verified PDF preview rollback, writes a one-time handoff on the R730, and dispatches the existing protected GitHub workflow using its request ID and digest. The GitHub job uses its existing Firebase identity to stage, restore, and publish the exact Cheaply Git build. Cheaply Git reads GitHub and Firebase to settle the same release request.

The browser assets for the release page are under `branding/public/assets/deployments/`. The gateway serves the page behind the same Cheaply Git sign-in and routes `/release-control/api/` to the authenticated controller. The page renders only actions returned by the controller, reviews the exact candidate before submission, and shows the returned request ID separately from a confirmed deployment receipt. The reference Compose configuration still needs the controller and authenticated route before these controls are available.

On the protected Photo host, the preview worker opens a digest-pinned package and verifies the tracked rehearsal source, approval, and offline bundle receipt. The supervisor starts the worker explicitly. The worker processes one request at a time and waits for active work before closing. A read-only Hosting credential supports recovery. The worker requires verified scoped authorization and a short-lived writer credential for each preview write.
