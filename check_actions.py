"""Quick check of the last few GitHub Actions runs.

The GitHub token must come from the environment (``GITHUB_TOKEN`` or
``GH_TOKEN``). It used to be hardcoded in this file, which leaked a full-scope
personal access token to every copy, backup and screen share of the project.
Create one at https://github.com/settings/tokens and export it, or just use the
`gh` CLI (``gh run list``), which is already authenticated.
"""

import json
import os
import urllib.request

REPO = os.environ.get("GITHUB_REPO", "iamoxyg3nnn-cloud/chuglii-frontend")
TOKEN = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")

if not TOKEN:
    raise SystemExit(
        "Set GITHUB_TOKEN (or GH_TOKEN) before running this script, "
        "or use `gh run list -R %s` instead." % REPO
    )

req = urllib.request.Request(
    f"https://api.github.com/repos/{REPO}/actions/runs?per_page=3",
    headers={
        "Authorization": f"token {TOKEN}",
        "User-Agent": "Mozilla/5.0",
    },
)
with urllib.request.urlopen(req) as resp:
    data = json.loads(resp.read().decode())
    for run in data.get("workflow_runs", []):
        print(
            f"{run['name']} #{run['run_number']}: "
            f"status={run['status']}, conclusion={run['conclusion']}"
        )
