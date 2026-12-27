#!/usr/bin/env bash
# composer / cargo / bundler / maven / gradle / poetry: real advisory feeds, real
# toolchains. Each section skips loudly when its toolchain is missing.
set -euo pipefail
BW="$(cd "$(dirname "$0")/.." && pwd)/bin/bumpwright.js"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
repo() { mkdir -p "$TMP/$1" && cd "$TMP/$1" && git init -q -b main && git config user.email t@t && git config user.name t; }
commit() { git add -A && git commit -qm init; }
branch() { git branch --list "bumpwright/$1*" --format='%(refname:short)' | head -1; }
fail() { echo "FAIL: $*"; exit 1; }

if command -v composer >/dev/null; then
  repo composer
  # Composer >= 2.9 refuses to resolve insecure versions unless told otherwise
  printf '{"name":"t/t","require":{"twig/twig":"3.4.2"},"scripts":{"test":"true"},"config":{"policy":{"advisories":{"block":false}},"audit":{"block-insecure":false}}}' > composer.json
  composer install -q --no-interaction >/dev/null 2>&1 || { echo "SKIP: composer install failed (network?)"; }
  if [ -f composer.lock ]; then
    printf 'vendor/\n' > .gitignore; commit
    node "$BW" install | grep -q "installed cleanly" || fail "composer install ladder"
    node "$BW" audit >/dev/null 2>&1 || fail "composer audit run"
    B=$(branch twig-twig); [ -n "$B" ] || fail "no composer branch"
    git show "$B:composer.json" | grep -Eq '"twig/twig": ?"\^3\.([5-9]|[1-9][0-9])' || fail "twig not bumped: $(git show "$B:composer.json")"
    git log "$B" -1 --pretty=%B | grep -q "Security: fixes http" || fail "composer advisory link"
    echo "COMPOSER OK"
  fi
else echo "SKIP: composer not installed"; fi

if command -v cargo >/dev/null && cargo audit --version >/dev/null 2>&1; then
  repo cargo
  printf '[package]\nname = "rs"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nsmallvec = "=1.6.0"\n' > Cargo.toml
  mkdir src && echo 'pub fn f() -> usize { smallvec::SmallVec::<[u8; 4]>::new().len() }' > src/lib.rs
  cargo generate-lockfile -q >/dev/null 2>&1 || { echo "SKIP: cargo lock failed (network?)"; }
  if [ -f Cargo.lock ]; then
    printf 'target/\n' > .gitignore; commit
    node "$BW" audit >/dev/null 2>&1 || fail "cargo audit run"
    B=$(branch smallvec); [ -n "$B" ] || fail "no cargo branch"
    git show "$B:Cargo.toml" | grep -q 'smallvec = "1.6.1"' || fail "smallvec not bumped: $(git show "$B:Cargo.toml")"
    git log "$B" -1 --pretty=%B | grep -q "Security: fixes http" || fail "cargo advisory link"
    echo "CARGO OK"
  fi
else echo "SKIP: cargo / cargo-audit not installed"; fi

if command -v bundle >/dev/null && command -v bundle-audit >/dev/null; then
  repo bundler
  # a Rails-style app: package.json for assets, the gem lives in the Gemfile
  printf '{ "name":"app","private":true,"scripts":{"test":"exit 0"} }' > package.json
  printf 'source "https://rubygems.org"\ngem "rack", "2.2.3"\ngroup :test do\n  gem "rake"\nend\n' > Gemfile
  bundle config set --local path vendor/bundle >/dev/null
  bundle install >/dev/null 2>&1 || { echo "SKIP: bundle install failed (network?)"; }
  if [ -f Gemfile.lock ]; then
    printf 'vendor/\n.bundle/\n' > .gitignore; commit
    OUT=$(node "$BW" rack@3.1.20 --test true 2>&1) || fail "bundler bump: $OUT"
    echo "$OUT" | grep -q "rack is a bundler dependency here" || fail "ecosystem not auto-picked from the Gemfile"
    grep -q 'gem "rack", "~> 3.1.20"' Gemfile || fail "Gemfile constraint not moved: $(cat Gemfile)"
    grep -Eq '^    rack \(3\.1\.' Gemfile.lock || fail "Gemfile.lock not updated"
    git checkout -q main
    node "$BW" audit --eco bundler --test true >/dev/null 2>&1 || fail "bundler audit run"
    B=$(branch rack-3.); [ -n "$B" ] || fail "no bundler audit branch"
    echo "BUNDLER OK"
  fi
else echo "SKIP: bundler / bundler-audit not installed"; fi

JAVA_POM='<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>
  <groupId>t</groupId><artifactId>mv</artifactId><version>1</version>
  <properties><cio.version>2.6</cio.version></properties>
  <dependencies>
    <dependency><groupId>commons-io</groupId><artifactId>commons-io</artifactId><version>${cio.version}</version></dependency>
    <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.12</version><scope>test</scope></dependency>
  </dependencies></project>'
if command -v mvn >/dev/null; then
  repo maven
  echo "$JAVA_POM" > pom.xml
  printf 'target/\n' > .gitignore; commit
  OUT=$(node "$BW" audit --test true 2>&1) || fail "maven audit run: $(echo "$OUT" | tail -5)"
  git show "$(branch commons-io-commons-io):pom.xml" | grep -q '<cio.version>2\.1[4-9]' || fail "property-held version not bumped"
  echo "$OUT" | grep -q "junit:junit@.*dev/build tooling only" || fail "test-scope dep not marked dev-only"
  echo "MAVEN OK"
else echo "SKIP: maven not installed"; fi

if command -v gradle >/dev/null; then
  repo gradle
  mkdir -p gradle src/main/java
  printf "plugins { id 'java' }\nrepositories { mavenCentral() }\ndependencies {\n    implementation libs.commons.io\n    testImplementation 'junit:junit:4.12'\n}\n" > build.gradle
  printf '[versions]\ncio = "2.6"\n\n[libraries]\ncommons-io = { module = "commons-io:commons-io", version.ref = "cio" }\n' > gradle/libs.versions.toml
  echo 'rootProject.name = "gr"' > settings.gradle
  echo 'public class A {}' > src/main/java/A.java
  printf 'build/\n.gradle/\n' > .gitignore; commit
  node "$BW" audit --test true >/dev/null 2>&1 || fail "gradle audit run"
  git show "$(branch commons-io-commons-io):gradle/libs.versions.toml" | grep -q 'cio = "2\.1[4-9]' || fail "catalog version.ref not bumped"
  git show "$(branch junit-junit):build.gradle" | grep -q "junit:junit:4.13" || fail "literal coordinate not bumped"
  echo "GRADLE OK"
else echo "SKIP: gradle not installed"; fi

if command -v poetry >/dev/null && { command -v pip-audit >/dev/null || python3 -c 'import pip_audit' 2>/dev/null; }; then
  repo poetry
  printf '[tool.poetry]\nname = "py"\nversion = "0.1.0"\ndescription = ""\nauthors = ["t <t@t>"]\npackage-mode = false\n\n[tool.poetry.dependencies]\npython = ">=3.10,<4"\nidna = "2.10"\n\n[tool.poetry.group.dev.dependencies]\nrequests = "2.25.0"\n' > pyproject.toml
  poetry lock -q >/dev/null 2>&1 || { echo "SKIP: poetry lock failed (network?)"; }
  if [ -f poetry.lock ]; then
    commit
    OUT=$(node "$BW" audit --test true 2>&1) || true # idna/requests may conflict on one branch; each branch stands alone
    # with the export plugin, the audit must go through poetry export (markers stripped, or it reports a false clean)
    if poetry export --help >/dev/null 2>&1; then echo "$OUT" | grep -q "→ poetry export" || fail "poetry export not used for the audit"; fi
    B=$(branch requests); [ -n "$B" ] || fail "no poetry branch for the dev-group dep"
    git show "$B:pyproject.toml" | sed -n '/group.dev.dependencies/,$p' | grep -q 'requests = "^2\.' || fail "dev dep not bumped inside its group: $(git show "$B:pyproject.toml")"
    git show "$B:poetry.lock" >/dev/null || fail "poetry.lock missing on branch"
    echo "POETRY OK"
  fi
else echo "SKIP: poetry / pip-audit not installed"; fi
