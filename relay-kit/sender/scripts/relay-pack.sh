#!/usr/bin/env bash
# relay-pack.sh — build a patch-relay submission for the Google Drive relay.
#
# usage: relay-pack.sh <base-commit> [output-dir] [quick|series|bundle]
# env:   RELAY_REPO_SLUG  Drive folder name (default: derived from origin, else
#                         the repo directory; must equal the receiver's config key)
#
# Produces one of:
#   quick_<stamp>_<base7>_<tree12>_<slug>.patch
#   series_<stamp>_<base7>_<slug>/{manifest.json,0001-*.patch,...}
#   bundle_<stamp>_<base7>_<slug>/{manifest.json,relay.bundle}
#
# Only the new commits go into the submission. `base-commit` is the commit the
# receiver last applied: your own previous head when you cannot reach GitHub.
# The receiver's `git am` rewrites commit ids (a bundle seed pushes the original
# commits unchanged; the snapshot fallback makes a new initial commit), so the
# manifest carries `baseTree` as well and the receiver accepts the base when
# either the commit or the tree matches. Only series uses that check.
#
# It never uploads anything; upload the produced files with the google-drive
# MCP tools (see SKILL.md).

set -euo pipefail

usage() {
  echo "usage: relay-pack.sh <base-commit> [output-dir] [quick|series|bundle]" >&2
  exit 2
}

base="${1:-}"
[[ -n "$base" ]] || usage
out="${2:-./relay-out}"
override="${3:-}"

git cat-file -e "${base}^{commit}" 2>/dev/null || {
  echo "error: base '$base' is not a commit in this repo" >&2
  exit 2
}

if [[ -n "$(git status --porcelain)" ]]; then
  echo "error: worktree is not clean; commit or stash first" >&2
  exit 2
fi

status_script="$(cd "$(dirname "$0")" && pwd)/relay-status.mjs"
if [[ ! -f "$status_script" ]] || ! command -v node >/dev/null 2>&1; then
  echo "error: relay-status.mjs or node is missing; the receiver never processes a" >&2
  echo "       submission that has no status.json. Keep the script next to this one." >&2
  exit 2
fi

base_full=$(git rev-parse --verify "${base}^{commit}")
# Not --short=7: git lengthens an abbreviation when it is ambiguous, while the
# receiver's quick name pattern requires exactly 7 hex chars.
base7=${base_full:0:7}
base_tree=$(git rev-parse "${base_full}^{tree}")
head=$(git rev-parse HEAD)
tree=$(git rev-parse 'HEAD^{tree}')
tree12=${tree:0:12}
branch=$(git rev-parse --abbrev-ref HEAD)
if [[ "$branch" == "HEAD" ]]; then
  echo "error: HEAD is detached; check out the branch you want to send" >&2
  exit 2
fi
commits=$(git rev-list --count "$base_full"..HEAD)
merges=$(git rev-list --merges --count "$base_full"..HEAD)
stamp=$(date -u +%Y%m%dT%H%M%SZ)

if (( commits == 0 )); then
  echo "error: no commits between $base7 and HEAD; nothing to send" >&2
  exit 2
fi

lower() { tr '[:upper:]' '[:lower:]'; }
slugify() { sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'; }

slug=$(printf '%s' "$branch" | lower | slugify | cut -c1-40)
[[ -n "$slug" ]] || slug=${head:0:7}

remote_raw=$(git remote get-url origin 2>/dev/null || true)
# Never carry credentials from the remote URL into manifest.json: the manifest
# is uploaded to Drive in clear text.
remote=$(printf '%s' "$remote_raw" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@#\1#')
if [[ "$remote_raw" != "$remote" ]]; then
  echo "note: stripped credentials embedded in origin's URL from manifest.json" >&2
fi
repo_slug="${RELAY_REPO_SLUG:-}"
if [[ -z "$repo_slug" && -n "$remote" ]]; then
  repo_slug=$(printf '%s' "$remote" | sed -E 's#(\.git)?/?$##' \
    | awk -F'[:/]' '{print $(NF-1) "-" $NF}' | lower | slugify)
fi
if [[ -z "$repo_slug" ]]; then
  # A guess from the directory name would silently upload to a folder the
  # receiver is not configured for (a seed uses an explicit owner-name slug).
  echo "error: no origin remote and no RELAY_REPO_SLUG; cannot tell which Drive folder to use." >&2
  echo "       Set RELAY_REPO_SLUG to the folder the receiver is configured for (and that" >&2
  echo "       relay-seed.sh used), e.g. RELAY_REPO_SLUG=alice-myproj bash relay-pack.sh ..." >&2
  exit 2
fi

mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# ---- decide mode -----------------------------------------------------------
mode=series
if (( merges > 0 )); then
  mode=bundle
else
  git format-patch --binary --no-signature "$base_full"..HEAD -o "$work" >/dev/null
  bytes=$(cat "$work"/*.patch | wc -c | tr -d ' ')
  binaries=$(git diff --numstat "$base_full"..HEAD | awk '$1=="-"||$2=="-"' | wc -l | tr -d ' ')
  if (( commits == 1 && binaries == 0 && bytes < 262144 )); then
    mode=quick
  fi
fi

case "$override" in
  quick|series|bundle) mode="$override" ;;
  "") ;;
  *) echo "error: unknown mode '$override'" >&2; exit 2 ;;
esac

# A quick submission has nowhere to record the base tree (its name carries only
# base7), so the receiver compares base7 with its remote commit — valid only
# while this base commit really is the remote tip. A machine without GitHub
# access cannot usually prove that (no fresh origin ref), so it gets series.
if [[ "$mode" == quick ]]; then
  if (( merges > 0 )); then
    echo "error: quick cannot carry merge commits; use bundle" >&2
    exit 2
  fi
  origin_tip=$(git rev-parse --verify "refs/remotes/origin/$branch" 2>/dev/null || true)
  if [[ -z "$origin_tip" || "$origin_tip" != "$base_full" ]]; then
    if [[ -n "$override" ]]; then
      echo "error: quick needs base == origin/$branch; a quick patch records no baseTree." >&2
      echo "       Use series instead (omit the 3rd argument, or pass 'series')." >&2
      exit 2
    fi
    echo "note: base is not the local origin/$branch tip; quick cannot carry a base tree -> using series" >&2
    mode=series
  fi
  # A quick patch has no branch field: the receiver applies it onto its own
  # configured branch, so it only makes sense from that branch.
  default_branch=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)
  if [[ -n "$default_branch" && "$branch" != "$default_branch" ]]; then
    if [[ -n "$override" ]]; then
      echo "error: quick carries no branch; the receiver applies it to its configured branch ($default_branch), not $branch." >&2
      echo "       Use series instead." >&2
      exit 2
    fi
    echo "note: $branch is not origin's default branch ($default_branch); quick carries no branch -> using series" >&2
    mode=series
  fi
fi

# format-patch silently drops merge commits, so an explicit `series` override
# must not be allowed to flatten them.
if (( merges > 0 )) && [[ "$mode" != bundle ]]; then
  echo "error: the range contains $merges merge commit(s); format-patch would drop them." >&2
  echo "       Send a bundle, or linearize the history and resend as series." >&2
  exit 2
fi

# A bundle is verified by the receiver only when its base commit exists in the
# receiver's clone: true right after a seed (ids preserved), not after a batch
# the receiver already `git am`-ed.
if [[ "$mode" == bundle ]]; then
  origin_tip=$(git rev-parse --verify "refs/remotes/origin/$branch" 2>/dev/null || true)
  if [[ -z "$origin_tip" || "$origin_tip" != "$base_full" ]]; then
    echo "warning: a bundle is accepted only if its base commit exists in the receiver's clone." >&2
    echo "         Without GitHub access that holds right after a seed, not after a git am batch;" >&2
    echo "         if the receiver cannot verify it, linearize the history and send a series." >&2
  fi
fi

if [[ "$mode" == bundle ]]; then
  rm -f "$work"/*.patch
elif ! compgen -G "$work/*.patch" >/dev/null; then
  git format-patch --binary --no-signature "$base_full"..HEAD -o "$work" >/dev/null
fi

if [[ "$mode" == quick ]] && (( commits != 1 )); then
  echo "error: quick mode needs exactly 1 commit, found $commits; use series" >&2
  exit 2
fi

# ---- materialise -----------------------------------------------------------
apply_cmd="git am --3way *.patch"
if [[ "$mode" == quick ]]; then
  name="quick_${stamp}_${base7}_${tree12}_${slug}.patch"
  cp "$work"/*.patch "$out/$name"
  submission="patch-relay/$repo_slug/inbox/$name"
elif [[ "$mode" == series ]]; then
  name="series_${stamp}_${base7}_${slug}"
  mkdir -p "$out/$name"
  cp "$work"/*.patch "$out/$name/"
  submission="patch-relay/$repo_slug/inbox/$name/"
else
  name="bundle_${stamp}_${base7}_${slug}"
  mkdir -p "$out/$name"
  git bundle create "$out/$name/relay.bundle" "$base_full"..HEAD >/dev/null
  # A `<base>..HEAD` bundle records only HEAD (no refs/heads/*), so import HEAD.
  apply_cmd="git fetch relay.bundle 'HEAD:refs/relay/import'"
  submission="patch-relay/$repo_slug/inbox/$name/"
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Git allows quotes and backslashes in branch names and in patch subjects, so
# every string that reaches manifest.json is escaped as a JSON string.
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g' | tr -d '\000-\010\013\014\016-\037'
}

if [[ "$mode" != quick ]]; then
  dir="$out/$name"
  files_json=$(
    cd "$dir"
    first=1
    printf '['
    for f in *; do
      [[ -f "$f" ]] || continue
      sz=$(wc -c <"$f" | tr -d ' ')
      sh=$(sha256_of "$f")
      (( first )) || printf ','
      first=0
      printf '{"name":"%s","bytes":%s,"sha256":"%s"}' "$(json_escape "$f")" "$sz" "$sh"
    done
    printf ']'
  )

  j_repo=$(json_escape "$repo_slug")
  j_remote=$(json_escape "$remote")
  j_branch=$(json_escape "$branch")
  j_machine=$(json_escape "$(hostname 2>/dev/null || echo unknown)")
  j_apply=$(json_escape "$apply_cmd")
  j_push=$(json_escape "git push origin HEAD:refs/heads/$branch")

  cat >"$dir/manifest.json" <<EOF
{
  "protocol": 2,
  "mode": "$mode",
  "repo": "$j_repo",
  "remote": "$j_remote",
  "branch": "$j_branch",
  "baseCommit": "$base_full",
  "baseTree": "$base_tree",
  "headCommit": "$head",
  "headTree": "$tree",
  "commitCount": $commits,
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "machine": "$j_machine",
  "tests": "not run",
  "files": $files_json,
  "apply": "$j_apply",
  "push": "$j_push"
}
EOF
fi

# ---- initial status (v2) ---------------------------------------------------
if [[ "$mode" == quick ]]; then
  status_target="$out/${name%.patch}.status.json"
else
  status_target="$out/$name"
fi
node "$status_script" "$status_target" sender packaged \
  "$mode, $commits commits, base $base7 (tree ${base_tree:0:12}), tree $tree12" >/dev/null
status_note="$(basename "$status_target")"

# ---- summary ---------------------------------------------------------------
case "$mode" in
  series) base_tree_note="(receiver accepts this when the commit id differs)" ;;
  quick)  base_tree_note="(quick records no base tree; the receiver compares base7)" ;;
  *)      base_tree_note="(informational; a bundle is accepted by the base commit itself)" ;;
esac

cat <<EOF
mode:        $mode
submission:  $name
local path:  $out/$name
drive path:  $submission
repo slug:   $repo_slug
branch:      $branch
base:        $base_full
baseTree:    $base_tree   $base_tree_note
head:        $head
headTree:    $tree
commits:     $commits (merges: $merges)
created:     $stamp
status:      $status_note (state: packaged)

Next: upload everything with the google-drive MCP tools using localFilePath,
then record the upload:

  node scripts/relay-status.mjs <submission> sender uploaded "N files, N KB, sha256 self-checked"

and upload the updated status.json again. Report that nothing has reached
GitHub yet. When the user asks for the outcome, read status.json +
feedback.md from inbox/ (then applied/ or rejected/) and report verbatim.
EOF
