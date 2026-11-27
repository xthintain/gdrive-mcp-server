#!/usr/bin/env bash
# relay-seed.sh — package a whole git repository (all local branches + tags) as a
# git bundle, so the receiver can create a NEW GitHub repository and push it.
#
# Use this when there is no existing GitHub repo to patch against (or the local
# history shares nothing with it). Patches cannot bootstrap a repository and an
# initial commit turns into one enormous patch — a bundle carries the real
# history instead, with original authors and commit dates.
#
# usage: relay-seed.sh [output-dir] [repo-name] [private|public] [repo-slug]
#
# repo-slug is the parent Drive folder name and must equal the receiver's
# relay.config.json key. It is <owner>-<repoName>, lowercased; when omitted the
# script derives the owner from the `origin` remote.
#
# Produces: seed_<stamp>_<slug>/{repo.bundle, manifest.json, status.json}
# It never uploads anything; upload the produced files with the google-drive
# MCP tools (see SKILL.md).

set -euo pipefail

out="${1:-./relay-out}"
repo_name="${2:-$(basename "$(git rev-parse --show-toplevel)")}"
visibility="${3:-private}"
repo_slug_arg="${4:-}"

usage() {
  echo "usage: relay-seed.sh [output-dir] [repo-name] [private|public] [repo-slug]" >&2
  exit 2
}

git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository" >&2; exit 2; }
case "$visibility" in private|public) ;; *) usage ;; esac

if [[ -n "$(git status --porcelain)" ]]; then
  echo "error: worktree is not clean; commit or stash first (a bundle only carries commits)" >&2
  exit 2
fi
if [[ -z "$(git rev-list -n 1 HEAD 2>/dev/null)" ]]; then
  echo "error: no commits yet; make at least one commit" >&2
  exit 2
fi

branch=$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --short HEAD)
head=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
commits=$(git rev-list --count HEAD)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
slugify() { tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'; }
slug=$(printf '%s' "$repo_name" | slugify | cut -c1-40)
[[ -n "$slug" ]] || slug=${head:0:7}

# The parent Drive folder is the receiver's relay.config.json key: it must be
# exactly <owner>-<repoName>, lowercased, and agreed with the receiver operator.
if [[ -n "$repo_slug_arg" ]]; then
  repo_slug=$(printf '%s' "$repo_slug_arg" | slugify | cut -c1-80)
else
  origin_url=$(git remote get-url origin 2>/dev/null || true)
  owner=""
  if [[ -n "$origin_url" ]]; then
    owner=$(printf '%s' "$origin_url" | sed -E 's#(\.git)?/*$##' | awk -F'[:/]' '{print $(NF-1)}')
  fi
  if [[ -z "$owner" ]]; then
    echo "error: cannot derive the GitHub owner (no origin remote)." >&2
    echo "       Pass the parent Drive folder name as the 4th argument:" >&2
    echo "         relay-seed.sh <out> <repo-name> <private|public> <owner-repo-slug>" >&2
    echo "       It must equal the repos key in the receiver's relay.config.json." >&2
    exit 2
  fi
  repo_slug=$(printf '%s-%s' "$owner" "$repo_name" | slugify | cut -c1-80)
fi
[[ -n "$repo_slug" ]] || { echo "error: empty repo slug" >&2; exit 2; }

# ---- guards ---------------------------------------------------------------
# 1. git-lfs: a bundle stores pointers, not the objects.
if git cat-file -e HEAD:.gitattributes 2>/dev/null && git show HEAD:.gitattributes | grep -q 'filter=lfs'; then
  echo "error: this repo uses git-lfs. A bundle carries only LFS pointers." >&2
  echo "       Use a snapshot tarball instead: see 'seed fallback' in SKILL.md." >&2
  exit 2
fi

# 2. Obvious secret files that are tracked by mistake.
secrets=$(git ls-files | grep -Ei '(^|/)(\.env|\.env\.(local|development|dev|prod|production)|credentials\.json|token\.json|id_rsa|id_ed25519|.*\.(pem|p12|pfx|keystore))$' || true)
if [[ -n "$secrets" ]]; then
  echo "error: these tracked files look like secrets; remove them from history first:" >&2
  echo "$secrets" >&2
  exit 2
fi

# 3. Secret-shaped assignments in tracked content.
hits=$(git grep -nIE '(api[_-]?key|secret|passwd|password|private[_-]?key)["'\'']?[[:space:]]*[=:][[:space:]]*["'\''][^"'\'']{12,}' -- . 2>/dev/null \
  | grep -viE '(example|placeholder|redacted|change[-_ ]?me|your[-_]|xxxx|\*\*\*)' | head -20 || true)
if [[ -n "$hits" ]]; then
  echo "error: possible hard-coded secrets in tracked files; review before uploading:" >&2
  echo "$hits" >&2
  exit 2
fi

# 4. Build artifacts that should normally not be in the repo (warn only).
junk=$(git ls-files | grep -E '(^|/)(node_modules|dist|dist-tests|build|target|\.venv|__pycache__|\.next|vendor)/' | head -8 || true)
if [[ -n "$junk" ]]; then
  echo "warning: these tracked paths look like build output and will be uploaded:" >&2
  echo "$junk" >&2
fi

# ---- materialise ----------------------------------------------------------
mkdir -p "$out"
dir="$out/seed_${stamp}_${slug}"
mkdir -p "$dir"
git bundle create "$dir/repo.bundle" --branches --tags HEAD >/dev/null
git bundle verify "$dir/repo.bundle" >/dev/null 2>&1 || {
  echo "error: produced bundle failed 'git bundle verify'" >&2
  exit 2
}

bytes=$(wc -c <"$dir/repo.bundle" | tr -d ' ')
if (( bytes > 2097152000 )); then
  echo "error: bundle is $((bytes / 1048576)) MB; use a snapshot tarball instead (see SKILL.md)" >&2
  exit 2
fi
if (( bytes > 209715200 )); then
  echo "warning: bundle is $((bytes / 1048576)) MB; upload will be slow and the token may time out mid-transfer" >&2
fi
if (( bytes < 1024 )); then human="${bytes} B"; else human="$((bytes / 1024)) KB"; fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}
sha=$(sha256_of "$dir/repo.bundle")

cat >"$dir/manifest.json" <<EOF
{
  "protocol": 2,
  "mode": "seed",
  "repoName": "$repo_name",
  "visibility": "$visibility",
  "branch": "$branch",
  "headCommit": "$head",
  "headTree": "$tree",
  "commitCount": $commits,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "machine": "$(hostname 2>/dev/null || echo unknown)",
  "files": [
    { "name": "repo.bundle", "bytes": $bytes, "sha256": "$sha" }
  ],
  "apply": "git clone repo.bundle <dir>",
  "push": "git push -u origin $branch && git push origin --tags"
}
EOF

# ---- initial status -------------------------------------------------------
status_script="$(cd "$(dirname "$0")" && pwd)/relay-status.mjs"
if [[ -f "$status_script" ]] && command -v node >/dev/null 2>&1; then
  node "$status_script" "$dir" sender packaged \
    "seed, $commits commits on $branch, $human" >/dev/null
  status_note="status.json (state: packaged)"
else
  status_note="NOT created (relay-status.mjs missing or node unavailable)"
  echo "warning: $status_note" >&2
fi

# ---- summary --------------------------------------------------------------
cat <<EOF
mode:        seed
submission:  seed_${stamp}_${slug}
local path:  $dir
drive path:  patch-relay/$repo_slug/inbox/seed_${stamp}_${slug}/
repo slug:   $repo_slug   (must equal the receiver's relay.config.json key)
repo name:   $repo_name ($visibility)
branch:      $branch
head:        $head
headTree:    $tree
commits:     $commits (on $branch)
bundle:      $human, sha256 ${sha:0:16}...
status:      $status_note

Before uploading, confirm on the receiver (it cannot be inferred from the bundle):
  - repos["$repo_slug"] exists with "owner" (case must match exactly)
  - repository creation is enabled: allowRepoCreate / GDRIVE_RELAY_ALLOW_REPO_CREATE=1
  - a git token is set: GDRIVE_RELAY_GIT_TOKEN / GITHUB_TOKEN / GH_TOKEN
Otherwise the automatic receiver stops at needs_human and will not retry.

Next: upload repo.bundle, manifest.json and status.json with the google-drive
MCP tools using localFilePath, then record the upload:

  node scripts/relay-status.mjs <dir> sender uploaded "3 files, $human, sha256 checked"

The receiver verifies the bundle, clones it, runs the tests, creates the GitHub
repository and pushes. Nothing is on GitHub yet.
EOF
