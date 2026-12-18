<img src="branding/public/assets/img/cheaply-git-wordmark.svg" width="216" height="80" alt="Cheaply.fr Git">
<img src="branding/public/assets/img/cheaply-git-mark.svg" width="80" height="80" alt="Cheaply Git app icon">

# Cheaply Git

Cheaply Git is a self-hosted software delivery platform built on Gitea. Its goal is to give a team one place to host repositories, review changes, run CI, retrieve artifacts, and deploy or roll back a release using infrastructure it operates.

This repository contains the public deployment baseline and product roadmap. The production pilot runs on a Dell R730. See [the architecture](docs/architecture.md) for what the baseline provides and [the roadmap](ROADMAP.md) for the remaining work.

For the generic GitHub App prototype that routes CI for **selected private repositories only** to Cheaply Git, see the [App design and per-repository setup](docs/github-app-ci.md), [receiver host contract](docs/github-app-host-deployment.md), and [current private-repository inventory](docs/github-app-rollout-inventory.md). The prototype rejects public repositories and revokes bindings when an installation is suspended, deleted, or no longer selects a repository. It is not registered or deployed, so no repository has been installed or switched.

## Run the reference Git service

Install Docker with the Compose plugin, then run these commands from a terminal on the host. The same commands work in PowerShell and in a Linux shell.

```text
git clone https://github.com/cheaply-fr/cheaply-git.git
cd cheaply-git
docker compose up -d --wait
```

Open [http://localhost:3000/](http://localhost:3000/) on the host. Keep SQLite and the suggested storage paths, expand **Administrator Account Settings**, and create the first administrator in the setup form. Complete setup before connecting a reverse proxy or tunnel.

Use the web UI for day-to-day settings:

- **Site Administration** for instance administration such as users and authentication sources.
- **User Settings → Applications** to create and revoke personal access tokens.
- **Repository Settings → Actions** to manage runner enrollment, secrets, and variables.
- **Repository Settings → Branches** to manage branch protection.

The Docker settings below describe the host binding and image that must exist before a browser can connect. Platform features that need new controls, including managed runner profiles and deployment targets, are listed in the roadmap.

The Git service uses an immutable image pin and keeps its data and configuration in named volumes. `docker compose stop` stops the server and `docker compose up -d --wait` brings it back with the same data. The health endpoint is `/api/healthz`.

| Optional setting in a local `.env` file | When to set it |
|---|---|
| `CHEAPLY_GIT_PORT=3010` | Port 3000 is taken. Open the new port on localhost. |
| `CHEAPLY_GIT_ROOT_URL=https://git.example.com/` | You are setting up an HTTPS gateway. Use the URL people will actually visit, with a trailing slash. |
| `CHEAPLY_GIT_SECURE_COOKIE=true` | The site is served through HTTPS. |
| `CHEAPLY_GIT_IMAGE=docker.gitea.com/gitea@sha256:…` | You have reviewed a different image pin and are performing a planned upgrade. |

For remote access, run a TLS gateway in front of the service and keep the origin on loopback. Repositories are private, public self-registration is disabled, and Git uses HTTP through the service. Gitea accepts Actions workflows in `.gitea/workflows`. Jobs need a registered runner. Runner provisioning, federation, and the publisher are tracked in the roadmap.

Git packing uses two threads by default to match the service CPU quota. This keeps simultaneous checkouts from sizing Git worker pools from the host CPU count. Adjust CPU, memory, and task limits together when sizing a larger installation.
