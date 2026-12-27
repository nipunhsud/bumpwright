#!/usr/bin/env bash
# bumpwright pr: take over a red Dependabot/Renovate PR and fix the code on its
# own branch. gh is stubbed, so this runs with no GitHub and no network for gh.
set -euo pipefail
BW="$(cd "$(dirname "$0")/.." && pwd)/bin/bumpwright.js"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cd "$TMP"
git init -q -b main && git config user.email t@t && git config user.name t
cat > package.json <<'PKG'
{ "name": "fixture", "version": "1.0.0", "private": true,
  "dependencies": { "isarray": "1.0.0" },
  "scripts": { "test": "bash check.sh" } }
PKG
cat > check.sh <<'CHK'
#!/usr/bin/env bash
v=$(node -p "require('isarray/package.json').version")
case "$v" in 1.*) exit 0;; esac
test -f fixed.txt
CHK
npm install --silent >/dev/null 2>&1
# The agent fixes the code, and also tries to "fix" it by reverting the bump.
cat > agent.sh <<'AGENT'
#!/usr/bin/env bash
p=$(cat)
grep -q 'isarray' <<<"$p" || { echo "prompt missing package" >&2; exit 1; }
grep -q 'to 2.0.5' <<<"$p" || { echo "prompt missing target version" >&2; exit 1; }
grep -q 'Do NOT change dependency versions' <<<"$p" || { echo "prompt missing rule" >&2; exit 1; }
touch fixed.txt
perl -pi -e 's/"isarray": ?"[^"]*"/"isarray": "1.0.0"/' package.json
AGENT
chmod +x agent.sh
mkdir shim
cat > shim/gh <<'GH'
#!/usr/bin/env bash
case "$1 $2 $3" in
  "pr view 7") echo '{"number":7,"title":"Bump isarray from 1.0.0 to 2.0.5","headRefName":"dependabot/npm_and_yarn/isarray-2.0.5","baseRefName":"main","author":{"login":"app/dependabot"},"url":"https://github.com/o/r/pull/7","state":"OPEN"}';;
  "pr view 8") echo '{"number":8,"title":"chore(deps): update dependency isarray to v2.0.5","headRefName":"renovate/isarray-2.x","baseRefName":"main","author":{"login":"renovate[bot]"},"url":"https://github.com/o/r/pull/8","state":"OPEN"}';;
  "pr view 9") echo '{"number":9,"title":"Bump x","headRefName":"x","baseRefName":"main","author":{"login":"a"},"state":"MERGED"}';;
  "pr checkout 7") git checkout -q dependabot/npm_and_yarn/isarray-2.0.5;;
  "pr checkout 8") git checkout -q renovate/isarray-2.x;;
  *) echo "unexpected gh $*" >&2; exit 1;;
esac
GH
chmod +x shim/gh
printf 'node_modules/\nshim/\nagent.sh\n' > .gitignore
git add -A && git commit -qm init
for br in dependabot/npm_and_yarn/isarray-2.0.5 renovate/isarray-2.x; do
  git checkout -q -b "$br" main
  npm install --silent --save-exact isarray@2.0.5 >/dev/null 2>&1
  git commit -qam "bump isarray"
done
git checkout -q main
export PATH="$TMP/shim:$PATH"

for n in 7 8; do
  OUT=$(node "$BW" pr "$n" --agent ./agent.sh --max-iters 2 2>&1) || { echo "FAIL: pr $n run failed"; echo "$OUT" | tail -20; exit 1; }
  git log -1 --pretty=%s | grep -q "Migrate code for isarray 2.0.5" || { echo "FAIL: pr $n commit: $(git log -1 --pretty=%s)"; exit 1; }
  git show --stat HEAD | grep -q fixed.txt || { echo "FAIL: pr $n fix not committed"; exit 1; }
  grep -Eq '"isarray": ?"2.0.5"' package.json || { echo "FAIL: pr $n agent's version revert survived"; exit 1; }
  echo "$OUT" | grep -q "reverting those" || { echo "FAIL: pr $n revert not reported"; exit 1; }
  [ "$(node -p "require('isarray/package.json').version")" = 2.0.5 ] || { echo "FAIL: pr $n node_modules not resynced"; exit 1; }
  git checkout -q main
done
echo "PR TAKEOVER OK"

# Already green: nothing to do, nothing committed.
git checkout -q dependabot/npm_and_yarn/isarray-2.0.5
HEAD0=$(git rev-parse HEAD); git checkout -q main
OUT=$(node "$BW" pr 7 --agent ./agent.sh 2>&1)
echo "$OUT" | grep -q "already green" || { echo "FAIL: green PR not detected"; echo "$OUT"; exit 1; }
[ "$(git rev-parse HEAD)" = "$HEAD0" ] || { echo "FAIL: green PR got a commit"; exit 1; }
git checkout -q main
if node "$BW" pr 9 >/dev/null 2>&1; then echo "FAIL: merged PR accepted"; exit 1; fi
if node "$BW" pr '7$(touch inj)' >/dev/null 2>&1 || [ -f inj ]; then echo "FAIL: bad PR ref accepted"; exit 1; fi
echo "PR GREEN/GUARDS OK"
