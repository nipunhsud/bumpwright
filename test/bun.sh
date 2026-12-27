#!/usr/bin/env bash
# bun: direct vuln bumped on its own branch via `bun add`; transitive pinned via overrides; install ladder.
set -euo pipefail
BW="$(cd "$(dirname "$0")/.." && pwd)/bin/bumpwright.js"
command -v bun >/dev/null || { echo "SKIP: bun not installed"; exit 0; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
init() {
  mkdir "$TMP/$1" && cd "$TMP/$1"
  git init -q -b main && git config user.email t@t && git config user.name t
  printf '{ "name":"%s","private":true,"dependencies":{%s},"scripts":{"test":"exit 0"} }' "$1" "$2" > package.json
  bun install >/dev/null 2>&1 || { echo "SKIP: bun install failed (network?)"; exit 0; }
  printf 'node_modules/\n' > .gitignore
  git add -A && git commit -qm init
}

init bd '"minimist":"0.0.8"'
OUT=$(node "$BW" install) && echo "$OUT" | grep -q "installed cleanly" || { echo "FAIL: bun install ladder"; echo "$OUT"; exit 1; }
node "$BW" audit >/dev/null 2>&1 || { echo "FAIL: bun audit run failed"; exit 1; }
BR=$(git branch --list 'bumpwright/minimist-*' --format='%(refname:short)' | head -1)
[ -n "$BR" ] || { echo "FAIL: no bun direct branch"; exit 1; }
git show "$BR:package.json" | grep -Eq '"minimist": ?"\^?0\.2\.[4-9]' || { echo "FAIL: not bumped: $(git show "$BR:package.json")"; exit 1; }
git show "$BR" --stat | grep -q "bun.lock" || { echo "FAIL: bun.lock not updated on branch"; exit 1; }
git log "$BR" -1 --pretty=%B | grep -q "Security: fixes http" || { echo "FAIL: no advisory link"; exit 1; }
echo "BUN DIRECT OK"

init bt '"mkdirp":"0.5.1"'
node "$BW" audit --overrides >/dev/null 2>&1 || { echo "FAIL: bun overrides run failed"; exit 1; }
git show bumpwright/security-overrides:package.json | python3 -c "import json,sys; p=json.load(sys.stdin); assert 'minimist' in p.get('overrides',{}), p" >/dev/null || { echo "FAIL: overrides missing"; exit 1; }
echo "BUN OVERRIDES OK"
