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
