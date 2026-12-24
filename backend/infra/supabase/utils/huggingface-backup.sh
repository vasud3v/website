#!/usr/bin/env bash
# =============================================================================
# huggingface-backup.sh — storage-bounded Supabase backup on Hugging Face
# =============================================================================
# Stores ONLY what is needed, with atomic single-commit pushes and automatic
# history squashing so Git/LFS/Xet history can never fill the free-tier vault:
#   - latest/supabase-state.tar.zst            (authoritative, overwritten)
#   - latest/manifest.json                     (sha256 + metadata)
#   - daily/supabase-state-YYYY-MM-DD.tar.zst  (optional; disabled by default)
#
# Config (read from supabase/.env, ../.env, or environment):
#   HF_TOKEN                  - Hugging Face token with Write access
#   HF_REPO                   - Private dataset repo (e.g. "user/supabase-backup")
#   HF_PUSH_INTERVAL          - Min seconds between non-forced pushes (default: 43200 = 12h)
#   HF_RETENTION_DAYS         - Max age in days for daily snapshots (default: 2)
#   HF_MAX_DAILY              - Max daily snapshots kept; 0 = latest only (default: 0)
#   HF_SQUASH_AT_COMMITS      - Auto-squash main history at this commit count (default: 6)
#   HF_SQUASH_COOLDOWN_HOURS  - Min hours between storage-cap squashes while HF GC catches up (default: 36)
#   HF_MAX_STORAGE_GB         - Storage warning / cooldown squash threshold when usedStorage >= N GB (default: 3)
#   HF_WARN_ARCHIVE_MB        - Print loud warning when archive >= N MB (default: 400)
#   HF_MAX_ARCHIVE_MB         - Refuse runaway bloat >= N MB unless HF_ALLOW_LARGE=1 (default: 1024)
#   HF_REMOTE_THROTTLE=1      - Internal: skip push when remote manifest is newer than HF_PUSH_INTERVAL
#
# Usage:
#   huggingface-backup.sh push <file>        # atomic commit: latest (+ optional daily) + prune + auto-squash
#   huggingface-backup.sh restore <outfile>  # download + tar-check + fail-closed SHA-256 verify
#   huggingface-backup.sh list               # show files, main size, usedStorage, commit count
#   huggingface-backup.sh prune [--squash]   # remove legacy/expired files (+ optional/auto squash)
# =============================================================================
set -uo pipefail

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CF_ENV="$BASE_DIR/.env"
ROOT_ENV="$BASE_DIR/../.env"
QUOTA_MARKER="$BASE_DIR/.hf-storage-full"

HF_TOKEN="${HF_TOKEN:-}"
HF_REPO="${HF_REPO:-}"
HF_PUSH_INTERVAL="${HF_PUSH_INTERVAL:-}"
HF_RETENTION_DAYS="${HF_RETENTION_DAYS:-}"
HF_MAX_DAILY="${HF_MAX_DAILY:-}"
HF_SQUASH_AT_COMMITS="${HF_SQUASH_AT_COMMITS:-}"
HF_SQUASH_COOLDOWN_HOURS="${HF_SQUASH_COOLDOWN_HOURS:-}"
HF_MAX_STORAGE_GB="${HF_MAX_STORAGE_GB:-}"
HF_WARN_ARCHIVE_MB="${HF_WARN_ARCHIVE_MB:-}"
HF_MAX_ARCHIVE_MB="${HF_MAX_ARCHIVE_MB:-}"

load_cfg() {
  local env_file
  for env_file in "$CF_ENV" "$ROOT_ENV"; do
    [ -f "$env_file" ] || continue
    [ -n "$HF_TOKEN" ] || HF_TOKEN="$(grep -E '^HF_TOKEN=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_REPO" ] || HF_REPO="$(grep -E '^HF_REPO=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_PUSH_INTERVAL" ] || HF_PUSH_INTERVAL="$(grep -E '^HF_PUSH_INTERVAL=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_RETENTION_DAYS" ] || HF_RETENTION_DAYS="$(grep -E '^HF_RETENTION_DAYS=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_MAX_DAILY" ] || HF_MAX_DAILY="$(grep -E '^HF_MAX_DAILY=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_SQUASH_AT_COMMITS" ] || HF_SQUASH_AT_COMMITS="$(grep -E '^HF_SQUASH_AT_COMMITS=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_SQUASH_COOLDOWN_HOURS" ] || HF_SQUASH_COOLDOWN_HOURS="$(grep -E '^HF_SQUASH_COOLDOWN_HOURS=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_MAX_STORAGE_GB" ] || HF_MAX_STORAGE_GB="$(grep -E '^HF_MAX_STORAGE_GB=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_WARN_ARCHIVE_MB" ] || HF_WARN_ARCHIVE_MB="$(grep -E '^HF_WARN_ARCHIVE_MB=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
    [ -n "$HF_MAX_ARCHIVE_MB" ] || HF_MAX_ARCHIVE_MB="$(grep -E '^HF_MAX_ARCHIVE_MB=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')"
  done
  HF_PUSH_INTERVAL="${HF_PUSH_INTERVAL:-43200}"
  HF_RETENTION_DAYS="${HF_RETENTION_DAYS:-2}"
  HF_MAX_DAILY="${HF_MAX_DAILY:-0}"
  HF_SQUASH_AT_COMMITS="${HF_SQUASH_AT_COMMITS:-6}"
  HF_SQUASH_COOLDOWN_HOURS="${HF_SQUASH_COOLDOWN_HOURS:-36}"
  HF_MAX_STORAGE_GB="${HF_MAX_STORAGE_GB:-3}"
  HF_WARN_ARCHIVE_MB="${HF_WARN_ARCHIVE_MB:-400}"
  HF_MAX_ARCHIVE_MB="${HF_MAX_ARCHIVE_MB:-1024}"
  export HF_TOKEN HF_REPO HF_PUSH_INTERVAL HF_RETENTION_DAYS HF_MAX_DAILY HF_SQUASH_AT_COMMITS HF_SQUASH_COOLDOWN_HOURS HF_MAX_STORAGE_GB HF_WARN_ARCHIVE_MB HF_MAX_ARCHIVE_MB QUOTA_MARKER
}

cfg_ok() {
  [ -n "$HF_TOKEN" ] && [ -n "$HF_REPO" ]
}

ensure_hf_hub() {
  if ! python3 -c "import huggingface_hub" >/dev/null 2>&1; then
    echo "  installing huggingface_hub..."
    python3 -m pip install -q --upgrade --break-system-packages huggingface_hub >/dev/null 2>&1 || \
    python3 -m pip install -q --upgrade huggingface_hub >/dev/null 2>&1 || {
      echo "  ERROR: failed to install huggingface_hub" >&2
      return 1
    }
  fi
  return 0
}

# ---------------------------------------------------------------------------
cmd_push() {
  local file="${1:-}"
  load_cfg
  if ! cfg_ok; then
    echo "  Hugging Face backup SKIPPED — HF_TOKEN / HF_REPO not configured"
    return 0
  fi
  if [ -s "$QUOTA_MARKER" ]; then
    return 0
  fi
  [ -n "$file" ] || { echo "  usage: huggingface-backup.sh push <file>"; return 1; }
  [ -s "$file" ] || { echo "  nothing to push ($file missing/empty)"; return 0; }

  if [ "${STATE_ARCHIVE_VALIDATED:-0}" != "1" ] \
     && ! tar -tf "$file" >/dev/null 2>&1; then
    echo "  ERROR: refusing to upload an invalid state archive: $file" >&2
    return 1
  fi

  ensure_hf_hub || return 1

  echo "  pushing atomic backup to Hugging Face Private Dataset ($HF_REPO)..."
  python3 -c '
import datetime, hashlib, json, os, re, sys, time
from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi, hf_hub_download

token = os.environ["HF_TOKEN"]
repo_id = os.environ["HF_REPO"]
quota_marker = os.environ["QUOTA_MARKER"]
file_path = sys.argv[1]
retention_days = max(1, int(os.environ.get("HF_RETENTION_DAYS", "2")))
max_daily = max(0, int(os.environ.get("HF_MAX_DAILY", "0")))
squash_at = max(2, int(os.environ.get("HF_SQUASH_AT_COMMITS", "6")))
squash_cooldown_hours = max(0.0, float(os.environ.get("HF_SQUASH_COOLDOWN_HOURS", "36")))
max_storage_bytes = max(1.0, float(os.environ.get("HF_MAX_STORAGE_GB", "3"))) * (1024 ** 3)
warn_archive_mb = max(50.0, float(os.environ.get("HF_WARN_ARCHIVE_MB", "400")))
max_archive_mb = max(warn_archive_mb, float(os.environ.get("HF_MAX_ARCHIVE_MB", "1024")))
allow_large = os.environ.get("HF_ALLOW_LARGE", "0") == "1"

api = HfApi(token=token)


def _err_details(e):
    parts = [repr(e)]
    resp = getattr(e, "response", None)
    if resp is not None:
        try:
            parts.append(f"HTTP {resp.status_code}")
            if resp.text:
                parts.append(f"body: {resp.text[:1500]}")
        except Exception:
            pass
    return " | ".join(parts)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _used_storage():
    for kwargs in ({"expand": ["usedStorage"]}, {}):
        try:
            info = api.dataset_info(repo_id=repo_id, **kwargs)
            val = getattr(info, "used_storage", None)
            if val is not None:
                return int(val)
        except Exception:
            continue
    return 0


def _repo_commits():
    try:
        return list(api.list_repo_commits(repo_id=repo_id, repo_type="dataset"))
    except Exception:
        return None


def _recent_squash(min_hours, commits=None):
    if min_hours <= 0:
        return False
    if commits is None:
        commits = _repo_commits() or []
    now = datetime.datetime.now(datetime.timezone.utc)
    for c in commits:
        title = (getattr(c, "title", None) or "").strip()
        if not title.startswith("Squash backup history"):
            continue
        created = getattr(c, "created_at", None)
        if isinstance(created, str):
            try:
                created = datetime.datetime.fromisoformat(created.replace("Z", "+00:00"))
            except Exception:
                continue
        elif isinstance(created, (int, float)):
            try:
                created = datetime.datetime.fromtimestamp(created, datetime.timezone.utc)
            except Exception:
                continue
        if not isinstance(created, datetime.datetime):
            continue
        if created.tzinfo is None:
            created = created.replace(tzinfo=datetime.timezone.utc)
        age_hours = (now - created).total_seconds() / 3600.0
        return age_hours < min_hours
    return False


def _try_squash(reason):
    try:
        print(f"  squashing HF history ({reason})...")
        api.super_squash_history(
            repo_id=repo_id,
            repo_type="dataset",
            branch="main",
            commit_message=f"Squash backup history ({reason})",
        )
        print("  HF history squashed to 1 commit")
        return True
    except Exception as e:
        print(f"  WARNING: HF super_squash_history failed: {_err_details(e)}", file=sys.stderr)
        return False


def _compute_deletes(existing_files, keeping_daily_path):
    deletes = set()
    now_dt = datetime.datetime.now(datetime.timezone.utc)
    cutoff_date = (now_dt - datetime.timedelta(days=retention_days - 1)).date()

    # Legacy pre-zstd archive in latest/ is never overwritten and wastes ~549 MB.
    if "latest/supabase-state.tar.gz" in existing_files:
        deletes.add("latest/supabase-state.tar.gz")

    # Legacy 30-min history/ copies are superseded by daily/ snapshots.
    for f in existing_files:
        if f.startswith("history/supabase-state-") and (f.endswith(".tar.zst") or f.endswith(".tar.gz")):
            deletes.add(f)

    # Prune daily snapshots by age and count cap, counting the snapshot we keep/add now.
    # HF_MAX_DAILY=0 disables daily copies fully and removes any existing ones.
    daily_set = {f for f in existing_files if f.startswith("daily/supabase-state-") and f.endswith(".tar.zst")}
    if max_daily <= 0:
        deletes.update(daily_set)
    else:
        daily_parsed = []
        if keeping_daily_path:
            daily_set.add(keeping_daily_path)
        for f in daily_set:
            m = re.search(r"daily/supabase-state-(\d{4}-\d{2}-\d{2})\.tar\.zst$", f)
            if m:
                try:
                    d = datetime.date.fromisoformat(m.group(1))
                    daily_parsed.append((d, f))
                except Exception:
                    pass
        daily_parsed.sort(key=lambda x: x[0])

        if len(daily_parsed) > 1:
            protected = daily_parsed[-1][1]
            for d, f in daily_parsed[:-1]:
                if d < cutoff_date:
                    deletes.add(f)
            kept = [f for _, f in daily_parsed if f not in deletes]
            if len(kept) > max_daily:
                for f in kept[:-max_daily]:
                    if f != protected:
                        deletes.add(f)

    # Only emit deletes for paths that currently exist in the repo.
    return sorted(f for f in deletes if f in existing_files)


# 1. Ensure private dataset repository exists
try:
    api.create_repo(repo_id=repo_id, repo_type="dataset", private=True, exist_ok=True)
except Exception as e:
    print(f"  ERROR creating/accessing Hugging Face repo {repo_id}: {_err_details(e)}", file=sys.stderr)
    sys.exit(1)

# 2. Pre-check storage (informational only; HF GC can lag up to 36h after squash)
used_before = _used_storage()
if used_before >= max_storage_bytes:
    print(f"  INFO: HF usedStorage {used_before / (1024**3):.2f} GiB >= cap {max_storage_bytes / (1024**3):.1f} GiB (HF GC may lag; squash uses commit count/cooldown)")

# 3. Inspect current repo files
try:
    existing_files = set(api.list_repo_files(repo_id=repo_id, repo_type="dataset"))
except Exception as e:
    print(f"  WARNING: list_repo_files failed ({e}); skipping inline prune", file=sys.stderr)
    existing_files = set()

now_dt = datetime.datetime.now(datetime.timezone.utc)
today_str = now_dt.strftime("%Y-%m-%d")
daily_path = f"daily/supabase-state-{today_str}.tar.zst"
add_daily = max_daily > 0 and daily_path not in existing_files

file_size = os.path.getsize(file_path)
size_mb = file_size / (1024 * 1024)
if size_mb >= max_archive_mb and not allow_large:
    print(f"  ERROR: archive is {size_mb:.1f} MB (>= HF_MAX_ARCHIVE_MB={max_archive_mb:.0f} MB) — refusing upload to prevent storage bloat! Set HF_ALLOW_LARGE=1 only if growth is intentional.", file=sys.stderr)
    sys.exit(1)
if size_mb >= warn_archive_mb:
    print(f"  WARNING: archive is {size_mb:.1f} MB (>= HF_WARN_ARCHIVE_MB={warn_archive_mb:.0f} MB) — check DB table growth", file=sys.stderr)

precomputed_sha = (os.environ.get("STATE_ARCHIVE_SHA256") or "").strip()
sha = precomputed_sha if re.fullmatch(r"[0-9a-f]{64}", precomputed_sha) else _sha256_file(file_path)
to_delete = _compute_deletes(existing_files, daily_path if add_daily else None)

remote_manifest = None
if "latest/manifest.json" in existing_files:
    try:
        mpath = hf_hub_download(repo_id=repo_id, filename="latest/manifest.json", repo_type="dataset", token=token, force_download=True)
        with open(mpath, encoding="utf-8") as mf:
            parsed_manifest = json.load(mf)
        if isinstance(parsed_manifest, dict):
            remote_manifest = parsed_manifest
    except Exception:
        pass

remote_daily = remote_manifest.get("daily") if remote_manifest else None
manifest_stale = bool(remote_daily) and remote_daily not in existing_files

# Cross-session throttle: local marker files do not survive fresh CI runners, so
# non-shutdown pushes compare against the remote manifest timestamp instead.
try:
    remote_interval = max(0, int(float(os.environ.get("HF_PUSH_INTERVAL", "43200") or "43200")))
except Exception:
    remote_interval = 43200
if (os.environ.get("HF_REMOTE_THROTTLE") == "1"
        and remote_interval > 0
        and remote_manifest is not None
        and "latest/supabase-state.tar.zst" in existing_files
        and not add_daily and not to_delete and not manifest_stale):
    ts = remote_manifest.get("timestamp")
    if isinstance(ts, (int, float)):
        age = time.time() - float(ts)
        if -300 <= age < remote_interval:
            print(f"  Hugging Face push skipped — latest remote backup is {max(0.0, age) / 3600:.1f}h old (< {remote_interval / 3600:.1f}h interval); final shutdown push still runs")
            sys.exit(0)

# Remote SHA dedup: even on a fresh runner with no local marker, skip creating
# a commit or uploading bytes when HF latest/manifest.json already holds this exact SHA.
if (remote_manifest is not None
        and "latest/supabase-state.tar.zst" in existing_files
        and not add_daily and not to_delete and not manifest_stale
        and os.environ.get("HF_FORCE_SAME_SHA", "0") != "1"):
    remote_sha = (remote_manifest.get("sha256") or "").strip()
    if remote_sha and remote_sha == sha:
        print(f"  Hugging Face already has identical archive (SHA: {sha[:16]}...) — skipping commit")
        sys.exit(0)

manifest_daily_path = daily_path if (max_daily > 0 and (add_daily or daily_path in existing_files)) else None
manifest = {
    "version": 1,
    "timestamp": int(now_dt.timestamp()),
    "date": now_dt.isoformat(),
    "size": file_size,
    "sha256": sha,
    "file": os.path.basename(file_path),
    "daily": manifest_daily_path,
}
manifest_bytes = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")

ops = [
    CommitOperationAdd(path_in_repo="latest/supabase-state.tar.zst", path_or_fileobj=file_path),
    CommitOperationAdd(path_in_repo="latest/manifest.json", path_or_fileobj=manifest_bytes),
]
if add_daily:
    ops.append(CommitOperationAdd(path_in_repo=daily_path, path_or_fileobj=file_path))

for p in to_delete:
    ops.append(CommitOperationDelete(path_in_repo=p))

ts_label = now_dt.strftime("%Y-%m-%d %H:%M UTC")
msg_parts = [f"Backup {ts_label} ({size_mb:.1f} MB)"]
if add_daily:
    msg_parts.append(f"+{daily_path}")
if to_delete:
    msg_parts.append(f"-{len(to_delete)} pruned")
commit_msg = " | ".join(msg_parts)

print(f"  atomic commit: latest ({size_mb:.1f} MB)" + (f" + {daily_path}" if add_daily else "") + (f" - {len(to_delete)} old file(s)" if to_delete else ""))

# 4. Upload in ONE atomic commit with retry + emergency squash on quota error
squashed_on_quota = False
last_err = None
ok = False
for attempt in range(1, 5):
    try:
        api.create_commit(
            repo_id=repo_id,
            repo_type="dataset",
            operations=ops,
            commit_message=commit_msg,
        )
        ok = True
        break
    except Exception as e:
        last_err = e
        err_text = (repr(e) + " " + str(e)).lower()
        if ("storage limit" in err_text or "private storage" in err_text):
            if not squashed_on_quota and _try_squash("emergency quota recovery"):
                squashed_on_quota = True
                continue
            print("  Hugging Face private storage quota exhausted — disabling HF backup for this session.", file=sys.stderr)
            os.makedirs(os.path.dirname(quota_marker), exist_ok=True)
            with open(quota_marker, "w") as mf:
                mf.write("quota exhausted at " + datetime.datetime.now(datetime.timezone.utc).isoformat() + "\n")
            sys.exit(1)
        if attempt < 4:
            wait = 2 ** (2 * attempt - 1)  # 2s, 8s, 32s
            print(f"  WARNING: atomic commit attempt {attempt}/4 failed: {_err_details(e)}; retrying in {wait}s...", file=sys.stderr)
            time.sleep(wait)

if not ok:
    print(f"  ERROR committing backup to Hugging Face after 4 attempts: {_err_details(last_err)}", file=sys.stderr)
    sys.exit(1)

# 5. Auto-squash using the POST-upload storage reading. usedStorage can lag for
# up to 36h after a squash, so storage-triggered squashes are rate-limited by
# cooldown; commit-count squashes are deterministic.
used_now = _used_storage()
commits_now = _repo_commits()
if commits_now is None:
    print("  WARNING: could not read HF commit history; skipping auto-squash", file=sys.stderr)
    commit_count = 0
else:
    commit_count = len(commits_now)
    if commit_count > 1:
        squash_reason = None
        if commit_count >= squash_at:
            squash_reason = f"{commit_count} commits, usedStorage={used_now / (1024**3):.2f} GiB"
        elif used_now >= max_storage_bytes:
            if _recent_squash(squash_cooldown_hours, commits_now):
                print(f"  INFO: skipping storage-triggered squash — recent squash is still within HF GC window ({squash_cooldown_hours:.0f}h); commits={commit_count}, usedStorage={used_now / (1024**3):.2f} GiB")
            else:
                squash_reason = f"{commit_count} commits, usedStorage={used_now / (1024**3):.2f} GiB"
        if squash_reason:
            _try_squash(squash_reason)

print(f"  Hugging Face atomic backup complete (SHA: {sha[:16]}..., commits={commit_count}, deleted={len(to_delete)}, usedStorage={used_now / (1024**3):.2f} GiB)")
' "$file" || return 1

  return 0
}

# ---------------------------------------------------------------------------
cmd_restore() {
  local outfile="${1:-./supabase-state.tar.zst}"
  load_cfg
  if ! cfg_ok; then
    echo "  ERROR: HF_TOKEN / HF_REPO not configured" >&2
    return 1
  fi
  ensure_hf_hub || return 1

  local outdir
  outdir="$(dirname "$outfile")"
  mkdir -p "$outdir"

  echo "  downloading latest state from Hugging Face ($HF_REPO)..."
  python3 -c '
import os, shutil, sys
from huggingface_hub import hf_hub_download

token = os.environ["HF_TOKEN"]
repo_id = os.environ["HF_REPO"]
out_file = sys.argv[1]

try:
    downloaded = hf_hub_download(
        repo_id=repo_id,
        filename="latest/supabase-state.tar.zst",
        repo_type="dataset",
        token=token,
    )
except Exception:
    downloaded = hf_hub_download(
        repo_id=repo_id,
        filename="latest/supabase-state.tar.gz",
        repo_type="dataset",
        token=token,
    )

shutil.copyfile(downloaded, out_file)
print(f"  Downloaded {out_file} ({os.path.getsize(out_file)} bytes)")
' "$outfile" || {
    echo "  ERROR: failed to download backup from Hugging Face" >&2
    return 1
  }

  if ! tar -tf "$outfile" >/dev/null 2>&1; then
    echo "  ERROR: downloaded Hugging Face archive is corrupt" >&2
    rm -f "$outfile"
    return 1
  fi

  # Fail-closed SHA-256 verification against latest/manifest.json.
  if ! python3 -c '
import hashlib, json, os, sys
from huggingface_hub import hf_hub_download
try:
    mpath = hf_hub_download(
        repo_id=os.environ["HF_REPO"],
        filename="latest/manifest.json",
        repo_type="dataset",
        token=os.environ["HF_TOKEN"],
    )
    expected = (json.load(open(mpath)).get("sha256") or "").strip()
except Exception as e:
    print(f"  ERROR: manifest unavailable ({e}); refusing unverified restore", file=sys.stderr)
    sys.exit(1)
if not expected:
    print("  ERROR: manifest carries no sha256; refusing unverified restore", file=sys.stderr)
    sys.exit(1)
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
actual = h.hexdigest()
if actual != expected:
    print(f"  ERROR: sha256 mismatch (expected {expected[:16]}..., got {actual[:16]}...), archive discarded", file=sys.stderr)
    sys.exit(1)
print(f"  manifest sha256 verified ({actual[:16]}...)")
' "$outfile"; then
    rm -f "$outfile"
    return 1
  fi
  echo "  Hugging Face state archive restored and verified"
  return 0
}

# ---------------------------------------------------------------------------
cmd_prune() {
  local force_squash=0
  if [ "${1:-}" = "--squash" ]; then
    force_squash=1
  fi
  load_cfg
  if ! cfg_ok; then return 0; fi
  ensure_hf_hub || return 0

  python3 -c '
import datetime, json, os, re, sys, time
from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi, hf_hub_download

token = os.environ["HF_TOKEN"]
repo_id = os.environ["HF_REPO"]
retention_days = max(1, int(os.environ.get("HF_RETENTION_DAYS", "2")))
max_daily = max(0, int(os.environ.get("HF_MAX_DAILY", "0")))
squash_at = max(2, int(os.environ.get("HF_SQUASH_AT_COMMITS", "6")))
squash_cooldown_hours = max(0.0, float(os.environ.get("HF_SQUASH_COOLDOWN_HOURS", "36")))
max_storage_bytes = max(1.0, float(os.environ.get("HF_MAX_STORAGE_GB", "3"))) * (1024 ** 3)
force_squash = sys.argv[1] == "1"

api = HfApi(token=token)


def _used_storage():
    for kwargs in ({"expand": ["usedStorage"]}, {}):
        try:
            info = api.dataset_info(repo_id=repo_id, **kwargs)
            val = getattr(info, "used_storage", None)
            if val is not None:
                return int(val)
        except Exception:
            continue
    return 0


def _repo_commits():
    try:
        return list(api.list_repo_commits(repo_id=repo_id, repo_type="dataset"))
    except Exception:
        return None


def _recent_squash(min_hours, commits=None):
    if min_hours <= 0:
        return False
    if commits is None:
        commits = _repo_commits() or []
    now = datetime.datetime.now(datetime.timezone.utc)
    for c in commits:
        title = (getattr(c, "title", None) or "").strip()
        if not title.startswith("Squash backup history"):
            continue
        created = getattr(c, "created_at", None)
        if isinstance(created, str):
            try:
                created = datetime.datetime.fromisoformat(created.replace("Z", "+00:00"))
            except Exception:
                continue
        elif isinstance(created, (int, float)):
            try:
                created = datetime.datetime.fromtimestamp(created, datetime.timezone.utc)
            except Exception:
                continue
        if not isinstance(created, datetime.datetime):
            continue
        if created.tzinfo is None:
            created = created.replace(tzinfo=datetime.timezone.utc)
        age_hours = (now - created).total_seconds() / 3600.0
        return age_hours < min_hours
    return False


try:
    files = set(api.list_repo_files(repo_id=repo_id, repo_type="dataset"))
except Exception as e:
    print(f"  WARNING: Hugging Face pruning list failed: {e}", file=sys.stderr)
    sys.exit(1)

has_latest_zst = "latest/supabase-state.tar.zst" in files
to_delete = set()
preserved_safety = set()

if has_latest_zst and "latest/supabase-state.tar.gz" in files:
    to_delete.add("latest/supabase-state.tar.gz")

daily_all = sorted(f for f in files if f.startswith("daily/supabase-state-") and f.endswith(".tar.zst"))
daily_parsed = []
for f in daily_all:
    m = re.search(r"daily/supabase-state-(\d{4}-\d{2}-\d{2})\.tar\.zst$", f)
    if m:
        try:
            daily_parsed.append((datetime.date.fromisoformat(m.group(1)), f))
        except Exception:
            pass
daily_parsed.sort(key=lambda x: x[0])

# Legacy history/ files: delete all once latest.tar.zst or daily/ exists;
# otherwise keep the newest one as safety net.
hist_files = sorted(f for f in files if f.startswith("history/supabase-state-") and (f.endswith(".tar.zst") or f.endswith(".tar.gz")))
if hist_files:
    if has_latest_zst or daily_parsed:
        to_delete.update(hist_files)
    else:
        to_delete.update(hist_files[:-1])
        preserved_safety.add(hist_files[-1])

cutoff_date = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=retention_days - 1)).date()
if max_daily <= 0:
    if has_latest_zst:
        to_delete.update(daily_all)
    elif daily_all:
        # No latest archive yet: preserve the newest daily as a safety net.
        keep_daily = daily_parsed[-1][1] if daily_parsed else daily_all[-1]
        preserved_safety.add(keep_daily)
        to_delete.update(f for f in daily_all if f != keep_daily)
elif len(daily_parsed) > 1:
    protected = daily_parsed[-1][1]
    for d, f in daily_parsed[:-1]:
        if d < cutoff_date:
            to_delete.add(f)
    kept = [f for _, f in daily_parsed if f not in to_delete]
    if len(kept) > max_daily:
        for f in kept[:-max_daily]:
            if f != protected:
                to_delete.add(f)

to_delete = sorted(f for f in to_delete if f in files)
remaining = files - set(to_delete)

# Keep latest/manifest.json daily pointer consistent after pruning.
manifest_update = None
if "latest/manifest.json" in files:
    try:
        mpath = hf_hub_download(repo_id=repo_id, filename="latest/manifest.json", repo_type="dataset", token=token, force_download=True)
        with open(mpath, encoding="utf-8") as mf:
            manifest = json.load(mf)
        if isinstance(manifest, dict):
            if max_daily > 0:
                retained_daily = [f for _, f in daily_parsed if f in remaining]
                new_daily = retained_daily[-1] if retained_daily else None
            else:
                new_daily = None
            if manifest.get("daily") != new_daily:
                manifest["daily"] = new_daily
                manifest_update = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    except Exception as e:
        print(f"  WARNING: could not inspect latest/manifest.json for daily pointer cleanup: {e}", file=sys.stderr)

ops = []
if manifest_update is not None:
    ops.append(CommitOperationAdd(path_in_repo="latest/manifest.json", path_or_fileobj=manifest_update))
ops.extend(CommitOperationDelete(path_in_repo=p) for p in to_delete)

if ops:
    parts = []
    msg_parts = []
    if to_delete:
        parts.append(f"prune {len(to_delete)} obsolete backup(s)")
        msg_parts.append(f"Prune {len(to_delete)} obsolete backup(s)")
    if manifest_update is not None:
        parts.append("refresh manifest")
        msg_parts.append("refresh manifest daily pointer")
    join_parts = ", ".join(parts)
    print(f"  Hugging Face maintenance: {join_parts} in 1 commit...")
    last_err = None
    for attempt in range(1, 4):
        try:
            api.create_commit(
                repo_id=repo_id,
                repo_type="dataset",
                operations=ops,
                commit_message=" + ".join(msg_parts),
            )
            last_err = None
            break
        except Exception as e:
            last_err = e
            if attempt < 3:
                wait = 2 ** (2 * attempt - 1)  # 2s, 8s
                print(f"  WARNING: cleanup commit attempt {attempt}/3 failed: {e}; retrying in {wait}s...", file=sys.stderr)
                time.sleep(wait)
    if last_err is not None:
        print(f"  ERROR: cleanup commit failed after 3 attempts: {last_err}", file=sys.stderr)
        sys.exit(1)
    for p in to_delete:
        print(f"    - deleted {p}")
    if manifest_update is not None:
        print("    ~ refreshed latest/manifest.json daily pointer")
else:
    retention_mode = "latest-only" if max_daily <= 0 else f"{len(daily_parsed)}/{max_daily} daily"
    print(f"  Hugging Face retention healthy ({retention_mode}, {len(hist_files)} legacy history)")

expected_exact = {".gitattributes", "latest/supabase-state.tar.zst", "latest/manifest.json"}
allowed = set(expected_exact) | preserved_safety
if max_daily > 0:
    allowed.update(f for _, f in daily_parsed if f in remaining)
unexpected = sorted(f for f in remaining if f not in allowed)
if unexpected:
    print(f"  WARNING: unexpected file(s) present in HF repo: {unexpected}", file=sys.stderr)

commits_now = _repo_commits()
commit_count = len(commits_now) if commits_now is not None else None
used = _used_storage()

should_squash = False
reason = ""
if force_squash:
    if commit_count is not None and commit_count <= 1:
        print("  INFO: history already squashed (1 commit); nothing to squash")
    else:
        should_squash = True
        reason = "manual"
elif commits_now is None:
    print("  WARNING: could not read HF commit history; skipping auto-squash", file=sys.stderr)
elif commit_count > 1:
    if commit_count >= squash_at:
        should_squash = True
        reason = f"commits={commit_count}, usedStorage={used / (1024**3):.2f} GiB"
    elif used >= max_storage_bytes:
        if _recent_squash(squash_cooldown_hours, commits_now):
            print(f"  INFO: skipping storage-triggered squash — recent squash is still within HF GC window ({squash_cooldown_hours:.0f}h); commits={commit_count}, usedStorage={used / (1024**3):.2f} GiB")
        else:
            should_squash = True
            reason = f"commits={commit_count}, usedStorage={used / (1024**3):.2f} GiB"

if should_squash:
    try:
        print(f"  squashing HF history ({reason})...")
        api.super_squash_history(
            repo_id=repo_id,
            repo_type="dataset",
            branch="main",
            commit_message=f"Squash backup history ({reason})",
        )
        print("  HF history squashed to 1 commit")
    except Exception as e:
        print(f"  ERROR: HF super_squash_history failed: {e}", file=sys.stderr)
        sys.exit(1)
elif used >= max_storage_bytes and commit_count is not None and commit_count <= 1:
    print(f"  INFO: history already squashed (1 commit); HF GC pending for usedStorage={used / (1024**3):.2f} GiB")
' "$force_squash"
}

# ---------------------------------------------------------------------------
cmd_list() {
  load_cfg
  if ! cfg_ok; then
    echo "  Hugging Face not configured (set HF_TOKEN & HF_REPO)"
    return 0
  fi
  ensure_hf_hub || return 1
  python3 -c '
import os, sys
from huggingface_hub import HfApi
token = os.environ["HF_TOKEN"]
repo_id = os.environ["HF_REPO"]
api = HfApi(token=token)
try:
    try:
        info = api.dataset_info(repo_id=repo_id, expand=["usedStorage"])
    except Exception:
        info = api.dataset_info(repo_id=repo_id)
    used = int(getattr(info, "used_storage", None) or 0)
    commits = len(list(api.list_repo_commits(repo_id=repo_id, repo_type="dataset")))
    entries = list(api.list_repo_tree(repo_id=repo_id, repo_type="dataset", recursive=True))
    files = [e for e in entries if getattr(e, "size", None) is not None]
    main_bytes = sum(e.size for e in files)
    print(f"  Repo: {repo_id}")
    print(f"  usedStorage: {used / (1024**3):.3f} GiB ({used / 1e9:.3f} GB) | main tree: {main_bytes / (1024**2):.2f} MB | commits: {commits}")
    for e in sorted(files, key=lambda x: x.path):
        print(f"    {e.size / (1024**2):8.2f} MB  {e.path}")
except Exception as e:
    print(f"  ERROR: {e}", file=sys.stderr)
    sys.exit(1)
'
}

# ---------------------------------------------------------------------------
case "${1:-}" in
  push)    shift; cmd_push "$@" ;;
  restore) shift; cmd_restore "$@" ;;
  prune)   shift; cmd_prune "$@" ;;
  list)    cmd_list ;;
  *) echo "usage: huggingface-backup.sh {push <file> | restore <outfile> | prune [--squash] | list}"; exit 1 ;;
esac
