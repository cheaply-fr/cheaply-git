# GitHub App receiver host contract

This describes the versioned file-backed entrypoint, not a live installation. The generic App is not registered, and no webhook route or receiver process is active. Do not install repositories until the pinned App service has a reachable webhook URL and its first private-only canary passes.

## Runtime inputs

Start the service with `node github-app/host-entrypoint.mjs` and two environment variables containing absolute paths only:

| Variable | Contents |
|---|---|
| `CHEAPLY_GITHUB_APP_CONFIG` | Path to protected, non-secret JSON service configuration. |
| `CHEAPLY_GITHUB_APP_SECRETS` | Path to the private directory containing the fixed secret files below. |

The JSON config uses the schema validated by `createPrivateGitHubAppService`: GitHub App ID, canonical `https://git.cheaply.fr/api/v1` API URL, explicit host and port, absolute persistent SQLite and scratch paths, worker ID, artifact-origin allowlist, and owner-approved repository bindings. Each binding names exact GitHub and Cheaply Git numeric repository IDs, owner/repository names, workflow and branch allowlists, approver, and optional artifact name. Never put tokens, keys, or webhook secrets in config, environment variables, command-line arguments, logs, or repository files.

The protected directory uses only these names:

| File | Purpose |
|---|---|
| `github-app-private-key.pem` | GitHub App JWT signing key. |
| `github-webhook-secret` | Exact raw-body webhook HMAC secret. Store without a trailing line ending. |
| `gitea-repository-<numeric-id>.token` | Separate non-admin Gitea credential for one configured destination repo. Store without a trailing line ending. |

The reader opens secret files without following symlinks where the OS supports `O_NOFOLLOW`, caps reads at 64 KiB, and on POSIX requires each file to be owned by the service UID with no group/other access. The secrets directory must be a real directory, not a symlink, and not group/other writable. A repository token is returned only when its numeric repository ID is present in the protected binding config. Startup fails closed on missing files, unsafe permissions, malformed config, or absent bindings. SIGINT/SIGTERM drains the service and closes SQLite.

## Deployment and acceptance still required

- Select and pin the production Node image and Git binary; build a minimal non-root container and persist only the queue database and scratch state needed by the service.
- Provision the App key, webhook secret, and per-repository credentials through the protected R730 secret mechanism; verify owner, ACL, mount mode, backup scope, and restore procedure. These values are not in the repository.
- Publish an authenticated TLS webhook route to the receiver without exposing Gitea administration or host control. Test signature rejection, body limits, health checks, and shutdown/restart on the isolated deployment before registration.
- Register the GitHub App with only the documented permissions and events, install it using **Only select repositories**, and add one owner-approved private repository. Never select **All repositories** or any public repository. GitHub may still expose baseline public metadata/read access for an App permission; application policy must continue rejecting public sources.
- Prove exact-SHA source import, native Cheaply Git CI, Check Run completion, artifact digest and queue recovery on that private canary. Keep existing GitHub workflows and branch protections until the project's independent acceptance and rollback gates pass.

## Local test coverage

`github-app/host-entrypoint.test.mjs` verifies path checks, fixed secret-name selection, repository binding, unsafe/missing secret rejection, signal shutdown and non-disclosure. The symlink test skips on Windows because creating symlinks can require elevated privileges; run the full suite on the Linux deployment image before enabling the receiver.
