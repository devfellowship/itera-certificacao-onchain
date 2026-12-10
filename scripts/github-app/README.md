# ITERA GitHub App (read-only agent connector)

ADR-2 of plan `20261012-itera-agent-proof-route-change-fixes`: users install a read-only GitHub App
on the repos that hold their agents. The API (`apps/api/src/http/github-router.ts`) reads
`AGENTS.md`, `CLAUDE.md` and `skills/**` at a pinned commit.

App definition (`manifest.json`): `Contents: read` + `Metadata: read` only, no webhook, public,
user authorization on install (the OAuth `code` proves that the caller can see the installation).

## Create the App (once, needs an org admin in a browser)

1. Open `create-app.html` (hosted copy: see the PR) and click **Create the App on GitHub**, then
   **Create GitHub App** on the GitHub page.
2. GitHub redirects to the `redirect_url` of `manifest.json`: `<web base URL>/connect/github/app-created?code=...`.
   Copy that full URL (the page itself can 404 or fail to load). The web host that the committed
   `manifest.json` and `create-app.html` name was retired on 2026-12-02: set `redirect_url`,
   `callback_urls` and `setup_url` in both files to your own web host before you create the App.
   The code expires in 1 hour and works once.
3. Convert and store (an operator with a secret-store token that can write, never printed):
   `INFISICAL_TOKEN=... INFISICAL_API_URL=<your-infisical> INFISICAL_PROJECT_ID=<project-id> INFISICAL_SECRET_PATH=<path> scripts/github-app/convert-manifest-code.sh '<url or code>'`
   It stores `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`,
   `GITHUB_APP_PRIVATE_KEY` (base64 PEM) under `INFISICAL_SECRET_PATH`.
4. Add those env vars to the API app of your deployment and redeploy. Until then the GitHub routes answer 503.

## Install flow

`GET /github/install-url` (wallet session) → `https://github.com/apps/<slug>/installations/new?state=<signed>`.
After install + authorize, GitHub redirects the browser to the web route `/connect/github/callback`
with `installation_id`, `code`, `setup_action` (and `state` when GitHub keeps it). That page calls
`GET <api>/github/callback?installation_id=..&code=..&state=..` with the session Bearer token.
