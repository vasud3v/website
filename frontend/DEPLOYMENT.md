# Deploying chuglii.in (frontend)

## Current state (2026-12-15)

- **GitHub Actions is disabled account-wide** for `iamoxyg3nnn-cloud`
  (`HTTP 422: Actions has been disabled for this user`). The account is on the
  Free plan and the billing usage API shows large Actions overages:
  ~$1,083 in Nov 2026 and ~$1,647 in Dec 2026 across 17 repos
  (`node-1..5`, `chuglii-scraper`, `chuglii-supabase`, `Supabase-Actions`,
  `destiny-bot`, `catbox-bot*`). Per GitHub docs, an account-level disablement
  cannot be lifted via repository settings or the API — only GitHub Support
  can restore it.
- The `chuglii` Cloudflare Pages project is a **Direct Upload** project.
  Cloudflare does not allow converting a Direct Upload project to Git
  integration; that would need a new Pages project + GitHub App install in the
  dashboard + moving the `chuglii.in` / `www.chuglii.in` custom domains.
- **Deploys therefore run locally** through `scripts/deploy-pages.sh`, which is
  wired into a local git `pre-push` hook (`.git/hooks/pre-push`): every push to
  `main` builds `artifacts/video-archive` and deploys `dist/` with wrangler.
  Skip the hook with `git push --no-verify`.

## Manual deploy

```bash
# from frontend/
pnpm deploy            # or: bash scripts/deploy-pages.sh
```

The script reads `CLOUDFLARE_API_TOKEN` / `CF_ACCOUNT_ID` from `.env`
(`frontend/.env` or repo-parent `.env`) and the Supabase anon key from
`SUPABASE_ANON_KEY` in the repo-parent `.env`.

Note: the build needs `--configLoader native` on Windows (esbuild's default
config loader fails with `Cannot read directory ...: Access denied` walking up
to the root of `C:`).

## Restoring GitHub Actions (account owner action required)

1. Open https://github.com/settings/billing and settle the outstanding Actions
   balance / payment method, or open a ticket at https://support.github.com.
2. Set **Spending limits → Actions** to `$0` so scheduled workflows cannot
   accrue billable minutes again.
3. Keep the fleet workflows (`.github/workflows/scraper-sync.yml`,
   `node-1..5`, `catbox-bot*`) disabled until the spending limit is in place —
   several of them run on 6-hour / continuous schedules.

Support ticket copy:

```
Subject: Actions has been disabled for this user - restore access after billing review

Account: iamoxyg3nnn-cloud (user ID 227003036)
Error: HTTP 422 "Actions has been disabled for this user" when dispatching or
pushing any workflow to any of my repositories (e.g. chuglii-frontend,
workflow .github/workflows/deploy-pages.yml, ref main). Repository-level
Actions permissions are enabled (GET /repos/.../actions/permissions -> enabled: true).
The disablement is account-level.

Billing shows Actions overage for Nov/Dec 2026 from scheduled workflows across
17 repos. Please re-enable Actions for my account (and advise on the balance /
spending-limit reset).
```
