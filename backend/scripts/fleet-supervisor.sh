#!/usr/bin/env bash
# Fleet supervisor loop — runs alongside a Chuglii Fleet session.
#
# Why this exists: when a hosted Windows runner dies mid-session (observed
# 2/9 runs: #62 node-5, #58 node-10) GitHub marks the job failed but never
# runs its `if: always()` cleanup steps, so the node's Supabase row stays
# `online` with a dead trycloudflare web_url and nobody is alerted until the
# whole run ends. This loop polls every 2 minutes for the session lifetime:
#   1. marks nodes whose heartbeat went stale (>6m) offline + clears web_url
#   2. detects recorder jobs that completed as failure/cancelled and does the
#      same + posts one Discord alert per node
#   3. exits as soon as every other job in the run has completed (so it
#      never delays the next chained session) or at the max-seconds budget
#
# Env: GITHUB_RUN_ID, GITHUB_REPOSITORY, GH_TOKEN, SUPABASE_URL,
#      SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_API_KEY), optional
#      DISCORD_WEBHOOK_URL / DISCORD_WEBHOOK, SUPERVISOR_INTERVAL_SECONDS,
#      SUPERVISOR_STALE_MINUTES, SUPERVISOR_MAX_SECONDS.
set -u

RUN_ID="${GITHUB_RUN_ID:-}"
REPO="${GITHUB_REPOSITORY:-}"
SUPA_URL="${SUPABASE_URL:-}"
SUPA_URL="${SUPA_URL%/}"
SUPA_KEY="${SUPABASE_SERVICE_ROLE_KEY:-${SUPABASE_API_KEY:-}}"
WEBHOOK="${DISCORD_WEBHOOK_URL:-${DISCORD_WEBHOOK:-}}"
INTERVAL="${SUPERVISOR_INTERVAL_SECONDS:-120}"
STALE_MIN="${SUPERVISOR_STALE_MINUTES:-6}"
MAX_SECONDS="${SUPERVISOR_MAX_SECONDS:-21000}"
# The supervisor runs inside an existing job (currently the Supabase job), so
# identify the host job by a name substring (the API reports reusable-workflow
# jobs as "<caller> / <callee>", e.g. "supabase / supabase").
SELF_JOB_SUBSTR="${SUPERVISOR_SKIP_JOB_SUBSTR:-${SUPERVISOR_JOB_NAME:-supervisor}}"

if [ -z "$RUN_ID" ] || [ -z "$REPO" ] || [ -z "$SUPA_URL" ] || [ -z "$SUPA_KEY" ]; then
  echo "[supervisor] required env missing — skipping supervisor"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
UA="Mozilla/5.0 (compatible; chuglii-fleet-supervisor/1.0)"
DEADLINE=$(( $(date +%s) + MAX_SECONDS ))
declare -A ALERTED=()

log() { echo "[supervisor $(date -u +%H:%M:%SZ)] $*"; }

supa_get() {
  curl -sS --max-time 20 -A "$UA" \
    -H "apikey: $SUPA_KEY" -H "Authorization: Bearer $SUPA_KEY" \
    "$1" 2>/dev/null
}

mark_offline() {
  local node_id="$1" why="$2"
  local code
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 -A "$UA" \
    -X PATCH "$SUPA_URL/rest/v1/nodes?node_id=eq.${node_id}" \
    -H "apikey: $SUPA_KEY" -H "Authorization: Bearer $SUPA_KEY" \
    -H "Content-Type: application/json" -H "Prefer: return=minimal" \
    -d '{"status":"offline","web_url":"","current_load":0}' 2>/dev/null)
  if [ "$code" = "204" ] || [ "$code" = "200" ]; then
    log "marked $node_id offline (web_url cleared) — $why"
  else
    log "WARN could not mark $node_id offline (HTTP ${code:-000}) — $why"
  fi
}

alert() {
  [ -n "$WEBHOOK" ] || return 0
  local msg="$1"
  curl -sS -o /dev/null --max-time 15 -A "$UA" -X POST \
    -H "Content-Type: application/json" \
    -d "{\"content\": \"$msg\"}" "$WEBHOOK" 2>/dev/null || true
}

# Prints node ids that should be reconciled this tick: non-offline nodes whose
# last heartbeat is older than STALE_MIN minutes.
check_nodes() {
  local out="$TMP/nodes.json"
  supa_get "$SUPA_URL/rest/v1/nodes?select=node_id,status,web_url,last_heartbeat,current_load" > "$out" || return 0
  python3 - "$out" "$STALE_MIN" <<'PY'
import json, sys
from datetime import datetime, timezone
try:
    rows = json.load(open(sys.argv[1]))
except Exception:
    rows = []
stale_min = float(sys.argv[2])
now = datetime.now(timezone.utc)
for n in rows:
    st = (n.get("status") or "").lower()
    if st == "offline":
        continue
    hb = n.get("last_heartbeat")
    if not hb:
        print(n.get("node_id"))
        continue
    try:
        t = datetime.fromisoformat(hb.replace("Z", "+00:00"))
    except Exception:
        continue
    if (now - t).total_seconds() > stale_min * 60:
        print(n.get("node_id"))
PY
}

# Fetches this run's jobs into $TMP/jobs.json (best effort).
fetch_jobs() {
  gh api "repos/$REPO/actions/runs/$RUN_ID/jobs?per_page=100" > "$TMP/jobs.json" 2>/dev/null
}

# Prints recorder node ids whose job ended in failure/cancelled.
dead_recorder_nodes() {
  python3 - "$TMP/jobs.json" <<'PY'
import json, re, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
for j in d.get("jobs", []):
    name = j.get("name") or ""
    if not name.startswith("recorders / rdp"):
        continue
    status = (j.get("status") or "").lower()
    concl = (j.get("conclusion") or "").lower()
    if status == "completed" and concl in ("failure", "cancelled", "timed_out", "startup_failure"):
        m = re.search(r"\((node-[^)]+)\)", name)
        if m:
            print(m.group(1))
PY
}

# Prints "done" when every job in this run except the supervisor itself is
# completed, "running" otherwise, "none" when no other jobs exist.
others_status() {
  python3 - "$TMP/jobs.json" "$SELF_JOB_SUBSTR" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("unknown"); sys.exit(0)
self_name = sys.argv[2].lower()
others = [j for j in d.get("jobs", []) if self_name not in (j.get("name") or "").lower()]
if not others:
    print("none"); sys.exit(0)
print("done" if all((j.get("status") or "").lower() == "completed" for j in others) else "running")
PY
}

log "started for run $RUN_ID (interval ${INTERVAL}s, stale ${STALE_MIN}m, max ${MAX_SECONDS}s)"
while true; do
  now=$(date +%s)
  if [ "$now" -ge "$DEADLINE" ]; then
    log "max-seconds budget reached — exiting"
    break
  fi

  # 1. stale heartbeats (dead runner → node row stays online with dead web_url)
  stale="$(check_nodes || true)"
  if [ -n "$stale" ]; then
    while IFS= read -r nid; do
      [ -n "$nid" ] || continue
      mark_offline "$nid" "heartbeat stale >${STALE_MIN}m"
      if [ -z "${ALERTED[stale:$nid]:-}" ]; then
        ALERTED[stale:$nid]=1
        alert "\\u26a0\\ufe0f Fleet supervisor: node \\`$nid\\` has a stale heartbeat (>${STALE_MIN}m) — marked offline and cleared its tunnel URL."
      fi
    done <<< "$stale"
  fi

  # 2. dead recorder jobs in this run (runner lost/cancelled mid-session)
  if fetch_jobs; then
    dead="$(dead_recorder_nodes || true)"
    if [ -n "$dead" ]; then
      while IFS= read -r nid; do
        [ -n "$nid" ] || continue
        mark_offline "$nid" "recorder job ended in failure/cancelled"
        if [ -z "${ALERTED[job:$nid]:-}" ]; then
          ALERTED[job:$nid]=1
          alert "\\u26a0\\ufe0f Fleet supervisor: recorder job for \\`$nid\\` died (runner lost/cancelled) — marked node offline, cleared tunnel URL. Other nodes keep running; next session replaces it."
        fi
      done <<< "$dead"
    fi

    # 3. finish early once every other job in the run is completed
    st="$(others_status || true)"
    if [ "$st" = "done" ]; then
      log "all other jobs in run $RUN_ID completed — supervisor exiting"
      break
    fi
  fi

  sleep "$INTERVAL"
done
