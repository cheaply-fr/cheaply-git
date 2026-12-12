# Cheaply Git

Cheaply Git is a self-hosted software delivery platform built on Gitea. Its goal is to give a team one place to host repositories, review changes, run CI, retrieve artifacts, and deploy or roll back a release using infrastructure it operates.

This repository contains the public deployment baseline and product roadmap. The production pilot runs on a Dell R730. See [the architecture](docs/architecture.md) for what the baseline provides and [the roadmap](ROADMAP.md) for the remaining work.

## Run the reference Git service

Install Docker with Compose. Choose a Gitea version you have reviewed and copy its immutable image reference from the official registry. Set `CHEAPLY_GIT_IMAGE` to that reference. Keep the same pin when recreating the service.

Set `CHEAPLY_GIT_ROOT_URL` to the URL users will actually visit, including the trailing slash. It defaults to `http://localhost:3000/`. On an isolated local instance, create the initial administrator through Gitea's supported administration procedure before onboarding other accounts. This configuration uses private repositories, disables public self-registration and Git over SSH, and binds HTTP to loopback.

```sh
docker compose config --quiet
docker compose up -d --wait
curl --fail http://127.0.0.1:3000/api/healthz
```

The Compose stack starts the Git service and persists its data and configuration in named volumes. Gitea accepts Actions workflow definitions in `.gitea/workflows`. Jobs require a registered runner. For remote access, terminate TLS at an authenticated gateway and keep the origin private. Runner provisioning, federation, and the publisher are tracked in the roadmap.

Git packing uses two threads by default to match the service CPU quota. This keeps simultaneous checkouts from sizing Git worker pools from the host CPU count. Adjust CPU, memory, and task limits together when sizing a larger installation.
