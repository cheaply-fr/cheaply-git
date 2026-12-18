# GitHub App rollout inventory (private repositories only)

**Observed:** 2026-12-18 13:20 UTC, using authenticated GitHub account `faresd` (user ID 1819120). This is a point-in-time account-visible inventory, not an enterprise ownership audit, billing report, or proof of recent workflow activity. Verify each row again before installation. The generic App is not yet registered or installed.

## Organization and private-repository scope

The authenticated account's active GitHub organization memberships report role `admin` for seven organizations. Read-only private-repository inventory found 16 private repositories in `cheaply-fr`, 8 in `chrecycle`, and 4 owned by `faresd`. A recursive default-branch tree read confirmed 25 have `.github/workflows` content and only PDF Editor and PixelForge have `.gitea/workflows` content. The other five admin-role organizations (`zen-catacomb`, `prismicio-websites`, `altirno-fdr`, `AODocsApiDocs`, and `DACASH-IO`) currently returned no private repositories. The complete visible total is 28. An admin membership does not prove legal ownership of an Enterprise or access to repositories owned by another GitHub account; this inventory does not establish coverage of every enterprise the user owns.

## Eligibility rule

The requested rollout scope is **private repositories only**. Never select public repositories or public forks for App installation. Before onboarding, re-read visibility and repository ID through GitHub, verify the installer is an authorized owner/admin, and confirm the project owner approves the Cheaply Git binding. If a repository becomes public, stop CI dispatch and require operator review. App installation does not itself migrate or disable workflows.

## Private repositories visible to this account

| Repository | GitHub Actions workflow directory observed? |
|---|---:|
| `cheaply-fr/amazon-chronopost-direct` | Yes |
| `cheaply-fr/amazon-laposte-cn23` | Yes |
| `cheaply-fr/amazon-shopify-fulfillment-sync` | Yes |
| `cheaply-fr/cheaply-auth-provider` | Yes |
| `cheaply-fr/cheaply-checkout` | Yes |
| `cheaply-fr/cheaply-pickup-reservation-live` | Yes |
| `cheaply-fr/cheaply-presence` | Yes |
| `cheaply-fr/cheaply-remote` | Yes |
| `cheaply-fr/cutline` | Yes |
| `cheaply-fr/inbound-track` | Yes |
| `cheaply-fr/maintain-cheaply` | Yes |
| `cheaply-fr/octopia-shopify-order-sync` | Yes |
| `cheaply-fr/pdfeditor-cheaply-fr` | Yes |
| `cheaply-fr/pixelforge-photo-editor` | Yes |
| `cheaply-fr/tripplanner` | Yes |
| `cheaply-fr/vpn-cheaply` | Yes |
| `chrecycle/arlo-blink-archive` | Yes |
| `chrecycle/carrier-claim-assistant` | Yes |
| `chrecycle/cheaply-chat-migration` | Yes |
| `chrecycle/cheaply-mail` | Yes |
| `chrecycle/cheaply-marketplace` | Yes |
| `chrecycle/local-ai-router` | Yes |
| `chrecycle/remote2` | Yes |
| `chrecycle/stock-cheaply` | Yes |
| `faresd/snooze-troubleshooting-to-delete` | Yes |
| `faresd/fdr-prismic-homework-testing` | No |
| `faresd/Segment-to-discourse` | No |
| `faresd/test-repo` | No |

**Summary:** 28 private repositories visible; 25 have a `.github/workflows` directory; three do not. Directory presence is only a workflow-file inventory signal. It does not show whether workflows are active, recently executed, self-hosted, or generating a charge. Repositories without a workflow directory remain in the private-only eligibility inventory but are not CI cutover candidates until their owner defines a workflow and acceptance criteria.

## Existing Cheaply Git workflow signal

As of the same 2026-12-18 13:49 UTC read, GitHub default-branch trees contain `.gitea/workflows` content for private PDF Editor and PixelForge only. This does not prove a current Gitea binding, mirror parity, green protected run, or production-ready publisher. Confirm repo IDs, ref parity, workflow run evidence, artifact readback, runner profile, stage, restore and live acceptance separately before changing required checks.

## Not included

- Public repositories, including public first-party repositories and public forks.
- Repositories in organizations outside the account-visible inventory above.
- Enterprise repositories not visible to the authenticated account. Current org-admin membership does not prove enterprise ownership or organization-wide installation authority.
- GitHub billing totals. Obtain billing/usage data separately and distinguish Actions compute from storage, Packages, Codespaces, subscriptions/seats, and other products.

## Per-repository rollout record

For every future installation, append or link a reviewed record with: GitHub repository ID and visibility; owner/admin approver; Cheaply Git repository ID; source direction; mirrored ref inventory and drift resolution; workflow path and required check name; approved runner profile and egress; CI run/attempt and artifact ID/digest; deployment target and provider authority; preview, restore, production and live browser evidence; previous GitHub workflow state and rollback instructions; and billing comparison after metering updates. Never store installation tokens, App private keys, webhook secrets or provider credentials in this document or a project README.
