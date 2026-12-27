#!/usr/bin/env bash
# Local Cloudflare Pages deploy for chuglii.in (replaces the GitHub Actions
# workflow while Actions is unavailable on the account).
#
# Usage:  frontend/scripts/deploy-pages.sh
#
# Reads credentials from (in order):
#   - existing environment variables CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
#   - frontend/.env, ../.env (repo parent), ../../.env
# and builds with the Supabase env from artifacts/video-archive/.env.
#
# `--configLoader native` is required on Windows: the esbuild config loader
# dies with "Cannot read directory ...: Access is denied" when it walks up to
# the root of C:.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND="$(cd "$HERE/.." && pwd)"
APP="$FRONTEND/artifacts/video-archive"
ROOT="$(cd "$FRONTEND/.." && pwd)"

read_env_key() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  grep -E "^${key}=" "$file" | tail -n 1 | cut -d= -f2- | tr -d '\r'
}

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  for f in "$ROOT/.env" "$FRONTEND/.env"; do
    v="$(read_env_key "$f" CLOUDFLARE_API_TOKEN || true)"
    [ -n "$v" ] && export CLOUDFLARE_API_TOKEN="$v" && break
  done
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  for f in "$ROOT/.env" "$FRONTEND/.env"; do
    v="$(read_env_key "$f" CF_ACCOUNT_ID || true)"
    [ -n "$v" ] && export CLOUDFLARE_ACCOUNT_ID="$v" && break
  done
fi

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "error: CLOUDFLARE_API_TOKEN and CF_ACCOUNT_ID are required" >&2
  exit 1
fi

# Ensure the Vite build gets the current anon key even when the gitignored
# artifacts/video-archive/.env is missing (fresh clone).
SUPA_URL="$(read_env_key "$ROOT/.env" SUPABASE_URL || true)"
SUPA_ANON="$(read_env_key "$ROOT/.env" SUPABASE_ANON_KEY || true)"
if [ -z "$SUPA_ANON" ]; then
  SUPA_ANON="$(read_env_key "$FRONTEND/.env" SUPABASE_ANON_KEY || true)"
fi
if [ -z "$SUPA_URL" ]; then SUPA_URL="https://supabase.chuglii.in"; fi

SITE_URL="${VITE_SITE_URL:-$(read_env_key "$ROOT/.env" VITE_SITE_URL || true)}"
if [ -z "$SITE_URL" ]; then
  SITE_URL="$(read_env_key "$FRONTEND/.env" VITE_SITE_URL || true)"
fi
if [ -z "$SITE_URL" ]; then SITE_URL="https://chuglii.in"; fi

SITE_NAME="${VITE_SITE_NAME:-$(read_env_key "$ROOT/.env" VITE_SITE_NAME || true)}"
if [ -z "$SITE_NAME" ]; then
  SITE_NAME="$(read_env_key "$FRONTEND/.env" VITE_SITE_NAME || true)"
fi
if [ -z "$SITE_NAME" ]; then SITE_NAME="VAULT"; fi

echo "==> Building video-archive"
cd "$APP"
VITE_SUPABASE_URL="$SUPA_URL" \
VITE_SUPABASE_ANON_KEY="$SUPA_ANON" \
VITE_SITE_URL="$SITE_URL" \
VITE_SITE_NAME="$SITE_NAME" \
  node node_modules/vite/bin/vite.js build --config vite.config.ts --configLoader native

echo "==> Deploying to Cloudflare Pages (project: chuglii)"
npx --yes wrangler@4 pages deploy dist --project-name=chuglii --branch=main
