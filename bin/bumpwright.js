#!/usr/bin/env node
// bumpwright — upgrade a dependency, then fix the breaking changes, not just the version number.
// Zero dependencies. Node 18+.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const HELP = `bumpwright <package>[@version] [options]
       bumpwright audit [options]      Fix every vulnerability that needs a breaking upgrade
       bumpwright fix [options]        Apply npm audit fix behind your test gate (non-breaking)
       bumpwright audit --overrides    Also pin vulnerable TRANSITIVE deps to patched floors (temporary, gated)
       bumpwright repair [options]     Gate already red? Drive an agent until it goes green (no deps touched)
       bumpwright install              Can't even install? Try the ladder and report what it took
       bumpwright pr <n|url> [--push]  Dependabot/Renovate PR went red? Fix the code on that PR's branch

Upgrades a dependency, runs your tests, and if they break, drives a coding
agent to migrate your calling code until they pass again.

Ecosystems: npm/pnpm/yarn/bun, Python (pip/uv/poetry), Go, PHP (composer),
Rust (cargo), Ruby (bundler), Java (maven/gradle). Detected from the manifest;
a package.json wins when several exist, unless the bumped package lives in
another ecosystem's manifest. Force one with --eco <js|python|go|composer|
cargo|bundler|maven|gradle>. Maven/Gradle packages are group:artifact.

Options:
  --test <cmd>      Test command (default: the ecosystem's, e.g. npm test, cargo test)
  --eco <name>      Pick the ecosystem when a repo has several manifests
  --agent <cmd>     Agent command, receives the fix prompt on stdin
                    (default: claude -p --permission-mode acceptEdits)
  --max-iters <n>   Max fix attempts (default: 3)
  --workspaces      Also bump the package in every workspace subpackage that declares it
  --pr              Push the branch and open a PR via gh
  --no-branch       Work on the current branch instead of bumpwright/<pkg>
  -h, --help        Show this help
`;

function run(cmd, opts = {}) {
  // Audit JSON runs to many MB (govulncheck ~2MB, a yarn monorepo ~8MB); the 1MB
  // default truncates it, and a truncated scan parses as a clean one.
  const r = spawnSync(cmd, { shell: true, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, ...opts });
  if (r.error && r.error.code === "ENOBUFS") die(`output of \`${cmd}\` exceeded 512MB and was truncated`);
  // `out` stays merged for humans; `stdout` alone is what JSON is parsed from,
  // since npm/pnpm write warnings (which contain braces) to stderr.
  return { code: r.status ?? 1, out: (r.stdout || "") + (r.stderr || ""), stdout: r.stdout || "" };
}

function parseJsonOutput(r) {
  const src = r.stdout && r.stdout.includes("{") ? r.stdout : r.out;
  const a = src.indexOf("{"), b = src.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(src.slice(a, b + 1)); } catch { return null; }
}

function die(msg) { console.error(`bumpwright: ${msg}`); process.exit(1); }

function commit(message) {
  // message goes in on stdin: no shell, so backticks/$() in a gate command
  // or filename can never be executed.
  const r = spawnSync("git", ["commit", "-F", "-"], { input: message, encoding: "utf8" });
  return { code: r.status ?? 1, out: (r.stdout || "") + (r.stderr || "") };
}

function need(val, flag) {
  if (val === undefined || String(val).startsWith("--")) die(`${flag} needs a value`);
  return val;
}

function parseArgs(argv) {
  const a = { agent: "claude -p --permission-mode acceptEdits", maxIters: 3, pr: false, branch: true };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--test") { a.test = need(argv[++i], "--test"); a.testExplicit = true; }
    else if (v === "--workspaces") a.workspaces = true;
    else if (v === "--agent") a.agent = need(argv[++i], "--agent");
    else if (v === "--max-iters") { const n = parseInt(need(argv[++i], "--max-iters"), 10); a.maxIters = Number.isNaN(n) || n < 0 ? 3 : n; }
    else if (v === "--pr") a.pr = true;
    else if (v === "--no-branch") a.branch = false;
    else if (v === "-h" || v === "--help") { console.log(HELP); process.exit(0); }
    else rest.push(v);
  }
  if (rest.length !== 1) { console.log(HELP); process.exit(rest.length ? 1 : 0); }
  const at = rest[0].lastIndexOf("@");
  a.pkg = at > 0 ? rest[0].slice(0, at) : rest[0];
  a.version = at > 0 ? rest[0].slice(at + 1) : "latest";
  // A Rails/Laravel app also has a package.json: bump in whichever ecosystem declares the package.
  if (!process.env.BUMPWRIGHT_ECO && eco() === "js" && !a.workspaces && !currentVersion(a.pkg)) {
    const k = Object.keys(ECOS).find((x) => ECOS[x].files.some((f) => fs.existsSync(f)) && ECOS[x].current(a.pkg));
    if (k) { process.env.BUMPWRIGHT_ECO = k; console.log(`→ ${a.pkg} is a ${k} dependency here`); }
  }
  a.pm = ecoPm();
  if (!a.test) a.test = a.pm.test;
  if (a.pm.eco) {
    if (!a.pm.eco.nameRe.test(a.pkg)) die(`invalid ${eco()} package name: ${a.pkg}`);
  } else if (isGo()) {
    if (!/^[A-Za-z0-9._~\/-]+$/.test(a.pkg)) die(`invalid module path: ${a.pkg}`);
  } else if (!/^(@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i.test(a.pkg)) die(`invalid package name: ${a.pkg}`);
  if (!/^[\w.^~<>=*|+ -]+$/.test(a.version)) die(`invalid version spec: ${a.version}`);
  return a;
}

function isPython() { return eco() === "python"; }
function pyUsesPoetry() { return fs.existsSync("poetry.lock") || /^\[tool\.poetry\.(dev-)?dependencies\]/m.test(readText("pyproject.toml")); }
function pyUsesUv() { return !pyUsesPoetry() && (fs.existsSync("uv.lock") || (fs.existsSync("pyproject.toml") && run("command -v uv").code === 0)); }
function pySync() {
  if (pyUsesPoetry()) return "poetry install --sync";
  if (pyUsesUv()) return "uv sync";
  return fs.existsSync("requirements.txt") ? "python3 -m pip install -r requirements.txt" : "true";
}
const pyNorm = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");
// keys of every *dependencies TOML section ([tool.poetry.dependencies], [tool.poetry.group.dev.dependencies], ...)
function tomlDepKeys(text) {
  const keys = new Map(); // normalized name -> section
  let sec = null;
  for (const line of text.split("\n")) {
    const h = line.match(/^\s*\[([^\]]+)\]/);
    if (h) { sec = /dependencies$/.test(h[1].trim()) ? h[1].trim() : null; continue; }
    const m = sec && line.match(/^\s*["']?([A-Za-z0-9_.-]+)["']?\s*=/);
    if (m && m[1] !== "python") keys.set(pyNorm(m[1]), sec);
  }
  return keys;
}
function pyCurrentVersion(pkg) {
  if (pyUsesPoetry()) return maxVer(tomlLockPkgs("poetry.lock").filter((p) => pyNorm(p.name) === pyNorm(pkg)).map((p) => p.version));
  const show = run(pyUsesUv() ? `uv pip show "${pkg}"` : `python3 -m pip show "${pkg}"`);
  const m = show.out.match(/^Version: (.+)$/m);
  return m ? m[1].trim() : null;
}
function pyInstallCmd(pkg, version) {
  if (pyUsesPoetry()) {
    // `poetry add` without --group would move a dev dependency into main
    const sec = tomlDepKeys(readText("pyproject.toml")).get(pyNorm(pkg)) || "";
    const g = sec === "tool.poetry.dev-dependencies" ? "dev" : (sec.match(/^tool\.poetry\.group\.([^.]+)\.dependencies$/) || [])[1];
    const spec = version === "latest" ? "latest" : `${/^\d/.test(version) ? "^" : ""}${version}`;
    return `poetry add${g ? ` --group "${g}"` : ""} "${pkg}@${spec}"`;
  }
  if (pyUsesUv())
    return version === "latest" ? `uv lock --upgrade-package "${pkg}" && uv sync` : `uv add "${pkg}==${version}"`;
  const spec = version === "latest" ? `-U "${pkg}"` : `"${pkg}==${version}"`;
  return `python3 -m pip install ${spec}`;
}
function pyRecordRequirement(pkg, newVersion) {
  // pip has no manifest write; keep requirements.txt truthful ourselves.
  if (!fs.existsSync("requirements.txt")) return;
  const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc}\\s*[=<>~!].*$`, "mi");
  const txt = fs.readFileSync("requirements.txt", "utf8");
  if (re.test(txt)) fs.writeFileSync("requirements.txt", txt.replace(re, `${pkg}==${newVersion}`));
}

function isGo() { return eco() === "go"; }
function goCurrentVersion(mod) {
  const r = run(`go list -m "${mod}"`);
  const m = r.out.trim().split(/\s+/);
  return r.code === 0 && m[1] ? m[1] : null;
}
function goVersionSpec(v) { return v === "latest" ? "latest" : (/^\d/.test(v) ? `v${v}` : v); }

function isYarnBerry() {
  if (!fs.existsSync("yarn.lock")) return false;
  // The lockfile decides: a stray .yarnrc.yml is common in classic repos (a
  // berry-only key classic yarn ignores), and misreading it routes the repo
  // to `yarn npm audit`, which classic yarn does not have.
  let head = "";
  try { head = fs.readFileSync("yarn.lock", "utf8").slice(0, 4000); } catch { return false; }
  if (/^__metadata:/m.test(head)) return true;
  if (/^# yarn lockfile v1/m.test(head)) return false;
  return fs.existsSync(".yarnrc.yml");
}

function hasBunLock(d = ".") { return fs.existsSync(path.join(d, "bun.lock")) || fs.existsSync(path.join(d, "bun.lockb")); }

function detectPm() {
  let d = process.cwd();
  for (;;) {
    // `bun test` is bun's own runner, not the package's test script
    if (hasBunLock(d)) return { install: "bun add", test: "bun run test", sync: "bun install --frozen-lockfile" };
    if (fs.existsSync(path.join(d, "pnpm-lock.yaml")))
      return { install: d === process.cwd() && fs.existsSync(path.join(d, "pnpm-workspace.yaml")) ? "pnpm add -w" : "pnpm add", test: "pnpm test", sync: "pnpm install --frozen-lockfile" };
    if (fs.existsSync(path.join(d, "yarn.lock")))
      return d === process.cwd() && isYarnBerry()
        ? { install: "yarn add", test: "yarn test", sync: "yarn install --immutable" }
        : { install: "yarn add", test: "yarn test", sync: "yarn install --frozen-lockfile" };
    if (fs.existsSync(path.join(d, "package-lock.json"))) break;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return { install: "npm install", test: "npm test", sync: "npm ci" };
}

// ---- ecosystems beyond js/python/go ----------------------------------------
// package.json wins by default: a Rails/Laravel app's package.json is usually
// frontend assets, but a React Native app's Gemfile is just fastlane, so there
// is no safe guess. `--eco` overrides; a bump auto-picks the ecosystem whose
// manifest declares the package. BUMPWRIGHT_ECO carries the choice to the
// per-target child processes `audit` spawns.
const ECO_NAMES = ["js", "python", "go", "composer", "cargo", "bundler", "maven", "gradle"];
function eco() {
  if (process.env.BUMPWRIGHT_ECO) return process.env.BUMPWRIGHT_ECO;
  return presentEcos()[0] || null;
}
function presentEcos() {
  const found = [];
  if (fs.existsSync("package.json")) found.push("js");
  if (fs.existsSync("pyproject.toml") || fs.existsSync("requirements.txt")) found.push("python");
  if (fs.existsSync("go.mod")) found.push("go");
  for (const [k, e] of Object.entries(ECOS)) if (e.files.some((f) => fs.existsSync(f))) found.push(k);
  return found;
}
const NO_PROJECT = "no package.json, pyproject.toml/requirements.txt, go.mod, composer.json, Cargo.toml, Gemfile, pom.xml or build.gradle here — run from your project root";

const readText = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return {}; } };
const reEsc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const maxVer = (vs) => vs.filter(Boolean).sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop() || null;
// strict upper bounds of a vulnerable range ("<1.2.3", ">=2,<2.0.5|..."): the patched floors; "<=" names no fix
const upperBounds = (range) => [...String(range || "").matchAll(/<(?!=)\s*v?(\d[\w.-]*)/g)].map((m) => m[1]);
// TOML lockfiles (Cargo.lock, poetry.lock): [[package]] name/version pairs
const tomlLockPkgs = (f) => [...readText(f).matchAll(/\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/g)].map((m) => ({ name: m[1], version: m[2] }));
function findFiles(test, depth = 3, d = ".") {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = d === "." ? e.name : path.join(d, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !e.name.startsWith(".") && !["node_modules", "target", "build", "vendor", "out"].includes(e.name))
        out.push(...findFiles(test, depth - 1, p));
    } else if (test(p)) out.push(p);
  }
  return out;
}

// One finding -> one target. `cur` guards against "fixes" that are downgrades.
function addFinding(majors, counts, f) {
  const floor = maxVer(f.floors || []);
  if (!floor || !f.target) { counts.transitive++; return; }
  if (f.cur && isDowngrade(floor, f.cur)) { counts.downgrades++; return; }
  addTarget(majors, f.name, floor, f.severity || "security", f.urls || [], counts, f.dev === undefined ? undefined : f.dev);
}

// OSV has no CLI dependency: one batch query, then the advisory for each hit.
// The floor is the "fixed" event of the range the installed version sits in.
function osvAudit(ecosystem, deps, counts) {
  const majors = new Map();
  for (let i = 0; i < deps.length; i += 1000) {
    const chunk = deps.slice(i, i + 1000);
    const body = { queries: chunk.map((d) => ({ package: { ecosystem, name: d.name }, version: d.version })) };
    const r = run("curl -fsS -X POST -H 'Content-Type: application/json' -d @- https://api.osv.dev/v1/querybatch", { input: JSON.stringify(body) });
    const res = parseJsonOutput(r);
    if (!res || !res.results) { console.error(r.out.slice(-600)); die("OSV query failed — the scan did not run (network?). This is not a clean result."); }
    res.results.forEach((x, j) => {
      const d = chunk[j];
      const floors = [], urls = [];
      let sev = null;
      for (const v of x.vulns || []) {
        const vr = run(`curl -fsS "https://api.osv.dev/v1/vulns/${encodeURIComponent(v.id)}"`);
        const vuln = parseJsonOutput(vr);
        if (!vuln) continue;
        urls.push(`https://osv.dev/vulnerability/${v.id}`);
        sev = sev || (vuln.database_specific && vuln.database_specific.severity ? String(vuln.database_specific.severity).toLowerCase() : null);
        for (const af of vuln.affected || []) {
          if (!af.package || af.package.name !== d.name) continue;
          for (const rg of af.ranges || []) {
            let intro = null;
            for (const ev of rg.events || []) {
              if (ev.introduced !== undefined) intro = ev.introduced;
              if (ev.fixed !== undefined && intro !== null && !isDowngrade(d.version, intro) && isDowngrade(d.version, ev.fixed)) floors.push(ev.fixed);
            }
          }
        }
      }
      if (urls.length) addFinding(majors, counts, { name: d.name, floors, urls, severity: sev, cur: d.version, target: d.direct, dev: d.dev });
    });
  }
  return majors;
}

// --- composer ---
const composerJson = () => readJson("composer.json");
// --- bundler ---
function gemLock() {
  return [...readText("Gemfile.lock").matchAll(/^ {4}([A-Za-z0-9_.-]+) \(([^)]+)\)$/gm)].map((m) => ({ name: m[1], version: m[2].split("-")[0] }));
}
function gemfileDeps() {
  const prod = new Set(), dev = new Set(), groups = [];
  for (const line of readText("Gemfile").split("\n")) {
    if (/^\s*group\b.*\bdo\b/.test(line)) { groups.push(/:(development|test)\b/.test(line) && !/:production\b/.test(line)); continue; }
    if (/^\s*end\b/.test(line)) { groups.pop(); continue; }
    const m = line.match(/^\s*gem\s+["']([^"']+)["']/);
    if (m) ((groups.some(Boolean) || /group:\s*\[?:(development|test)/.test(line)) ? dev : prod).add(m[1]);
  }
  return { prod, dev };
}
// --- cargo ---
// which [*dependencies] section of a Cargo.toml text declares pkg
function cargoSection(text, pkg) {
  let sec = null;
  for (const line of text.split("\n")) {
    const h = line.match(/^\s*\[([^\]]+)\]/);
    if (h) {
      sec = h[1].trim();
      if (new RegExp(`^(.*\\.)?(dev-|build-)?dependencies\\.${reEsc(pkg)}$`).test(sec)) return sec.replace(/\.[^.]+$/, "");
      continue;
    }
    if (sec && /(^|\.)(dev-|build-)?dependencies$/.test(sec) && new RegExp(`^\\s*["']?${reEsc(pkg)}["']?\\s*=`).test(line)) return sec;
  }
  return null;
}
// --- maven ---
const mvnCmd = () => (fs.existsSync("mvnw") ? "./mvnw" : "mvn");
const pomFiles = () => findFiles((p) => path.basename(p) === "pom.xml");
// Find (and with newVer, rewrite) the declared version of g:a across all poms,
// following ${property} indirection. Returns the versions found.
function pomVersions(pkg, newVer) {
  const [g, a] = pkg.split(":");
  const files = pomFiles(), texts = new Map(files.map((f) => [f, readText(f)]));
  const found = [], props = new Set();
  for (const [f, t] of texts) {
    const next = t.replace(/<(dependency|plugin)>([\s\S]*?)<\/\1>/g, (blk, tag, inner) => {
      const gid = (inner.match(/<groupId>\s*([^<\s]+)\s*<\/groupId>/) || [])[1] || (tag === "plugin" ? "org.apache.maven.plugins" : null);
      const aid = (inner.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/) || [])[1];
      const vm = inner.match(/<version>\s*([^<\s]+)\s*<\/version>/);
      if (gid !== g || aid !== a || !vm) return blk;
      const pm = vm[1].match(/^\$\{([^}]+)\}$/);
      if (pm) { props.add(pm[1]); return blk; }
      found.push(vm[1]);
      return newVer ? blk.replace(vm[0], `<version>${newVer}</version>`) : blk;
    });
    texts.set(f, next);
  }
  for (const pr of props)
    for (const [f, t] of texts) {
      const re = new RegExp(`(<${reEsc(pr)}>)\\s*([^<\\s]+)\\s*(</${reEsc(pr)}>)`);
      const m = t.match(re);
      if (m) { found.push(m[2]); if (newVer) texts.set(f, t.replace(re, `$1${newVer}$3`)); }
    }
  if (newVer) for (const [f, t] of texts) if (t !== readText(f)) fs.writeFileSync(f, t);
  return found;
}
function mavenDeclared() {
  const out = new Map(); // g:a -> dev?
  for (const f of pomFiles())
    for (const m of readText(f).matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const g = (m[1].match(/<groupId>\s*([^<\s]+)/) || [])[1], a = (m[1].match(/<artifactId>\s*([^<\s]+)/) || [])[1];
      if (!g || !a) continue;
      const dev = /<scope>\s*(test|provided)\s*</.test(m[1]);
      const k = `${g}:${a}`;
      out.set(k, out.has(k) ? out.get(k) && dev : dev);
    }
  return out;
}
// --- gradle ---
const gradleCmd = () => (fs.existsSync("gradlew") ? "./gradlew" : "gradle");
const gradleFiles = () => findFiles((p) => /\.gradle(\.kts)?$/.test(p) || /(^|\/)gradle\/[\w.-]+\.versions\.toml$/.test(p) || path.basename(p) === "gradle.properties");
// Same contract as pomVersions: literal "g:a:ver" coordinates, version-catalog
// entries (inline version or version.ref), and $prop / ${prop} indirection.
function gradleVersions(pkg, newVer) {
  const [g, a] = pkg.split(":");
  const files = gradleFiles(), texts = new Map(files.map((f) => [f, readText(f)]));
  const found = [], refs = new Set();
  const coord = new RegExp(`(["']${reEsc(g)}:${reEsc(a)}:)([^"'@:]+)(["'@:])`, "g");
  for (const [f, t] of texts) {
    let next = t.replace(coord, (all, pre, ver, post) => {
      const pm = ver.match(/^\$\{?([\w.]+)\}?$/);
      if (pm) { refs.add(pm[1]); return all; }
      found.push(ver);
      return newVer ? `${pre}${newVer}${post}` : all;
    });
    if (f.endsWith(".toml"))
      next = next.replace(/^.*$/gm, (line) => {
        const isLib = line.includes(`module = "${g}:${a}"`) || (line.includes(`group = "${g}"`) && line.includes(`name = "${a}"`));
        if (!isLib) return line;
        const ref = line.match(/version\.ref\s*=\s*"([^"]+)"/);
        if (ref) { refs.add(ref[1]); return line; }
        const v = line.match(/version\s*=\s*"([^"]+)"/);
        if (!v) return line;
        found.push(v[1]);
        return newVer ? line.replace(v[0], `version = "${newVer}"`) : line;
      });
    texts.set(f, next);
  }
  for (const ref of refs)
    for (const [f, t] of texts) {
      // catalog [versions] key, gradle.properties key, or a build-script val/def/ext assignment
      const re = new RegExp(`^(\\s*(?:val\\s+|var\\s+|def\\s+|ext\\.)?${reEsc(ref)}\\s*[=:]\\s*["']?)([\\w.+-]+)(["']?\\s*$)`, "m");
      const m = t.match(re);
      if (m) { found.push(m[2]); if (newVer) texts.set(f, t.replace(re, `$1${newVer}$3`)); }
    }
  if (newVer) for (const [f, t] of texts) if (t !== readText(f)) fs.writeFileSync(f, t);
  return found;
}
// Parse `gradle dependencies` trees: resolved coordinates per classpath config.
function gradleResolved(out) {
  const deps = new Map();
  let conf = null;
  for (const line of out.split("\n")) {
    const h = line.match(/^(\w+) - /);
    if (h) { conf = h[1]; continue; }
    if (!line.trim()) { conf = null; continue; }
    if (!conf || !/classpath$/i.test(conf)) continue;
    const m = line.match(/^([| ]*)[+\\]--- ([\w.-]+):([\w.-]+)(?::([^\s]+))?(?: -> ([^\s]+))?(.*)$/);
    if (!m || /\((n|c)\)/.test(m[6])) continue;
    const version = m[5] || m[4];
    if (!version || /[{$]/.test(version)) continue;
    const name = `${m[2]}:${m[3]}`, dev = /test/i.test(conf), direct = m[1] === "";
    const e = deps.get(name) || { name, version, direct: false, dev: true };
    if (isDowngrade(e.version, version)) e.version = version;
    e.direct = e.direct || direct;
    e.dev = e.dev && dev;
    deps.set(name, e);
  }
  return [...deps.values()];
}
// "latest" for JVM coordinates: Maven Central's metadata <release>
function mavenLatest(pkg) {
  const [g, a] = pkg.split(":");
  const r = run(`curl -fsS "https://repo1.maven.org/maven2/${g.replace(/\./g, "/")}/${a}/maven-metadata.xml"`);
  const m = r.out.match(/<release>([^<]+)<\/release>/);
  if (!m) die(`could not look up the latest ${pkg} on Maven Central — pass an explicit version (${pkg}@x.y.z)`);
  return m[1];
}

const ECOS = {
  composer: {
    files: ["composer.json"],
    nameRe: /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i,
    test: () => ((composerJson().scripts || {}).test ? "composer test" : "vendor/bin/phpunit"),
    sync: () => "composer install --no-interaction --no-progress",
    current(pkg) {
      const l = readJson("composer.lock");
      const p = [...(l.packages || []), ...(l["packages-dev"] || [])].find((x) => x.name === pkg);
      return p ? String(p.version).replace(/^v/, "") : null;
    },
    install(pkg, ver) {
      const cj = composerJson();
      const dev = pkg in (cj["require-dev"] || {});
      // not in composer.json: a transitive package, raised within its dependents' constraints
      if (!dev && !(pkg in (cj.require || {}))) return `composer update "${pkg}" --with-dependencies --no-interaction`;
      const spec = ver === "latest" ? "" : `:${/^\d/.test(ver) ? "^" : ""}${ver}`;
      return `composer require${dev ? " --dev" : ""} "${pkg}${spec}" --with-all-dependencies --no-interaction`;
    },
    rungs: () => [["composer install --no-interaction", "clean"],
      ["composer install --no-interaction --ignore-platform-reqs", "this machine's PHP/extensions don't meet the lockfile's platform requirements"],
      ["composer update --no-interaction", "lockfile out of date — rewritten"]],
    audit(counts) {
      console.log("→ composer audit --format=json --locked");
      const r = run("composer audit --format=json --locked --no-interaction");
      const report = parseJsonOutput(r);
      if (!report) { console.error(r.out.slice(-800)); die("could not parse composer audit output (needs Composer >= 2.4 and a composer.lock)"); }
      const cj = composerJson(), majors = new Map();
      for (const [name, advs0] of Object.entries(report.advisories || {})) {
        const advs = Object.values(advs0);
        const direct = name in (cj.require || {}) || name in (cj["require-dev"] || {});
        addFinding(majors, counts, {
          name, target: direct, cur: this.current(name),
          floors: advs.flatMap((x) => upperBounds(x.affectedVersions)),
          urls: advs.map((x) => x.link || (x.cve ? `https://nvd.nist.gov/vuln/detail/${x.cve}` : null)).filter(Boolean),
          severity: ["critical", "high", "medium", "low"].find((v) => advs.some((x) => x.severity === v)),
          dev: direct ? !(name in (cj.require || {})) : undefined,
        });
      }
      if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive packages — out of scope for a direct bump`);
      return majors;
    },
  },

  cargo: {
    files: ["Cargo.toml"],
    nameRe: /^[A-Za-z0-9_-]+$/,
    test: () => "cargo test",
    sync: () => "true", // Cargo.lock is the whole state; cargo rebuilds from it
    current: (pkg) => maxVer(tomlLockPkgs("Cargo.lock").filter((p) => p.name === pkg).map((p) => p.version)),
    install(pkg, ver) {
      if (ver === "latest") {
        // `cargo add pkg` leaves an existing requirement alone; name the version
        const m = run(`cargo search "${pkg}" --limit 1`).out.match(new RegExp(`^${reEsc(pkg)} = "([^"]+)"`, "m"));
        if (!m) die(`could not look up the latest ${pkg} on crates.io — pass an explicit version (${pkg}@x.y.z)`);
        ver = m[1];
      }
      const manifests = findFiles((p) => path.basename(p) === "Cargo.toml");
      const cmds = [];
      for (const m of manifests) {
        const text = readText(m);
        const sec = cargoSection(text, pkg);
        if (!sec) continue;
        if (/^workspace\./.test(sec)) {
          // [workspace.dependencies]: cargo add can't edit it; rewrite the version string in place
          const re = new RegExp(`^(\\s*["']?${reEsc(pkg)}["']?\\s*=\\s*(?:\\{[^\\n]*?version\\s*=\\s*)?")[^"]*(")`, "m");
          fs.writeFileSync(m, text.replace(re, `$1${ver}$2`)); // ponytail: one-line entries only, not [workspace.dependencies.x] tables
          continue;
        }
        const kind = sec.includes("dev-") ? " --dev" : sec.includes("build-") ? " --build" : "";
        const target = sec.startsWith("target.") ? ` --target "${sec.split(".")[1].replace(/^['"]|['"]$/g, "")}"` : "";
        cmds.push(`cargo add --manifest-path "${m}"${kind}${target} "${pkg}@${ver}"`);
      }
      // not declared anywhere: transitive, raised to the newest version its dependents allow
      return [...cmds, `cargo update -p "${pkg}"`].join(" && ");
    },
    rungs: () => [["cargo fetch --locked", "clean"], ["cargo fetch", "lockfile out of date — rewritten"]],
    audit(counts) {
      if (run("cargo audit --version").code !== 0) die("cargo-audit not installed — `cargo install cargo-audit --locked`");
      console.log("→ cargo audit --json");
      const r = run("cargo audit --json");
      const report = parseJsonOutput(r);
      if (!report || !report.vulnerabilities) { console.error(r.out.slice(-800)); die("could not parse cargo audit output — the scan did not run"); }
      const declared = new Map(); // name -> dev-only?
      for (const m of findFiles((p) => path.basename(p) === "Cargo.toml")) {
        const text = readText(m);
        for (const lp of tomlLockPkgs("Cargo.lock")) {
          const sec = cargoSection(text, lp.name);
          if (sec) declared.set(lp.name, (declared.has(lp.name) ? declared.get(lp.name) : true) && /dev-/.test(sec));
        }
      }
      const majors = new Map();
      for (const v of report.vulnerabilities.list || []) {
        const name = v.package.name;
        // patched like [">=1.2.3", "^0.9.5"]: each requirement's floor
        const floors = (v.versions.patched || []).flatMap((p) => [...p.matchAll(/(?:>=|\^|~|=)\s*(\d[\w.-]*)/g)].map((m) => m[1]));
        addFinding(majors, counts, {
          name, floors, cur: v.package.version, target: true, // cargo update -p raises transitive crates too
          urls: [v.advisory.url || `https://rustsec.org/advisories/${v.advisory.id}`],
          severity: v.advisory.cvss ? "security" : undefined,
          dev: declared.has(name) ? declared.get(name) : undefined,
        });
      }
      return majors;
    },
  },

  bundler: {
    files: ["Gemfile"],
    nameRe: /^[A-Za-z0-9_.-]+$/,
    test: () => (fs.existsSync("bin/rails") ? "bin/rails test" : fs.existsSync("spec") ? "bundle exec rspec" : "bundle exec rake test"),
    sync: () => "bundle install",
    current: (pkg) => maxVer(gemLock().filter((g) => g.name === pkg).map((g) => g.version)),
    install(pkg, ver) {
      if (ver === "latest") {
        const m = run(`gem search --remote --exact "${pkg}"`).out.match(new RegExp(`^${reEsc(pkg)} \\(([^),]+)`, "m"));
        if (!m) die(`could not look up the latest ${pkg} on rubygems — pass an explicit version (${pkg}@x.y.z)`);
        ver = m[1];
      }
      // A Gemfile constraint caps `bundle update`; move it to "~> ver" (>= ver, same minor)
      const re = new RegExp(`^(\\s*gem\\s+["']${reEsc(pkg)}["'])((?:\\s*,\\s*["'][^"']*["'])+)`, "m");
      const gf = readText("Gemfile");
      if (re.test(gf)) fs.writeFileSync("Gemfile", gf.replace(re, `$1, "~> ${ver}"`));
      // undeclared (transitive) gems move within their dependents' constraints
      return `bundle update --conservative "${pkg}"`;
    },
    rungs: () => [["bundle install", "clean"], ["bundle update --conservative", "lockfile out of date — rewritten conservatively"]],
    audit(counts) {
      const tool = run("command -v bundle-audit").code === 0 ? "bundle-audit" : run("bundle exec bundle-audit version").code === 0 ? "bundle exec bundle-audit" : null;
      if (!tool) die("bundler-audit not installed — `gem install bundler-audit`");
      console.log(`→ ${tool} check --update --format json`);
      const r = run(`${tool} check --update --format json`);
      const report = parseJsonOutput(r);
      if (!report || !report.results) { console.error(r.out.slice(-800)); die("could not parse bundle-audit output — the scan did not run"); }
      const deps = gemfileDeps(), majors = new Map();
      for (const x of report.results) {
        if (x.type !== "unpatched_gem") continue;
        const name = x.gem.name, adv = x.advisory || {};
        addFinding(majors, counts, {
          name, cur: x.gem.version, target: true, // bundle update --conservative raises transitive gems too
          floors: (adv.patched_versions || []).flatMap((p) => [...p.matchAll(/(?:>=|~>|=)\s*(\d[\w.]*)/g)].map((m) => m[1])),
          urls: [adv.url].filter(Boolean),
          severity: adv.criticality || undefined,
          dev: deps.prod.has(name) ? false : deps.dev.has(name) ? true : undefined,
        });
      }
      return majors;
    },
  },

  maven: {
    files: ["pom.xml"],
    nameRe: /^[\w.-]+:[\w.-]+$/,
    test: () => `${mvnCmd()} -B -q test`,
    sync: () => "true", // the pom is the whole state
    current: (pkg) => maxVer(pomVersions(pkg)),
    install(pkg, ver) {
      if (!pomVersions(pkg).length) die(`${pkg} has no literal or \${property} <version> in any pom.xml — transitive or BOM-managed versions are out of scope`);
      pomVersions(pkg, ver === "latest" ? mavenLatest(pkg) : ver);
      return `${mvnCmd()} -B -q dependency:resolve`; // fails fast on a version that doesn't exist
    },
    rungs: () => [[`${mvnCmd()} -B -q dependency:resolve`, "clean"], [`${mvnCmd()} -B -q -U dependency:resolve`, "stale cached metadata — needed -U"]],
    audit(counts) {
      const tmp = path.join(process.env.TMPDIR || "/tmp", `bw-mvn-${process.pid}.txt`);
      console.log(`→ ${mvnCmd()} dependency:list + OSV`);
      try { fs.unlinkSync(tmp); } catch { /* fresh */ }
      const r = run(`${mvnCmd()} -B -q dependency:list -DoutputFile="${tmp}" -DappendOutput=true -DoutputAbsoluteArtifactFilename=false`);
      const list = readText(tmp);
      if (r.code !== 0 || !list) { console.error(r.out.slice(-1500)); die("mvn dependency:list failed — the scan did not run"); }
      const declared = mavenDeclared(), seen = new Map();
      for (const line of list.split("\n")) {
        const parts = line.trim().split(/\s/)[0].split(":");
        if (parts.length < 5) continue;
        const name = `${parts[0]}:${parts[1]}`, version = parts[parts.length - 2];
        if (!seen.has(name) || isDowngrade(seen.get(name).version, version))
          seen.set(name, { name, version, direct: declared.has(name), dev: declared.has(name) ? declared.get(name) : undefined });
      }
      const majors = osvAudit("Maven", [...seen.values()], counts);
      if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive deps — out of scope for a direct bump (pin via <dependencyManagement> or upstream)`);
      return majors;
    },
  },

  gradle: {
    files: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
    nameRe: /^[\w.-]+:[\w.-]+$/,
    test: () => `${gradleCmd()} test`,
    sync: () => "true", // build files are the whole state
    current: (pkg) => maxVer(gradleVersions(pkg)),
    install(pkg, ver) {
      if (!gradleVersions(pkg).length) die(`${pkg} has no literal version in any build.gradle(.kts), gradle.properties or version catalog — transitive or platform-managed versions are out of scope`);
      gradleVersions(pkg, ver === "latest" ? mavenLatest(pkg) : ver);
      // dependency locking: the lockfiles must follow, or the next build refuses
      return findFiles((p) => path.basename(p) === "gradle.lockfile").length ? `${gradleCmd()} -q dependencies --write-locks` : "true";
    },
    rungs: () => [[`${gradleCmd()} -q assemble`, "clean"], [`${gradleCmd()} -q assemble --refresh-dependencies`, "stale dependency cache — needed --refresh-dependencies"]],
    audit(counts) {
      const g = gradleCmd();
      const projects = [...run(`${g} -q projects`).out.matchAll(/Project '(:[^']+)'/g)].map((m) => m[1]);
      const tasks = ["dependencies", ...projects.map((p) => `${p}:dependencies`)].join(" ");
      console.log(`→ ${g} -q ${tasks} + OSV`);
      const r = run(`${g} -q ${tasks}`);
      const deps = gradleResolved(r.out);
      if (r.code !== 0 || !deps.length) { console.error(r.out.slice(-1500)); die("gradle dependencies produced no resolved classpath — the scan did not run"); }
      const majors = osvAudit("Maven", deps, counts);
      if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive deps — out of scope for a direct bump (pin via constraints {} or upstream)`);
      return majors;
    },
  },
};

// The package-manager record every mode works from.
function ecoPm() {
  const e = eco();
  if (e === "python") return { install: "(py)", test: pyUsesPoetry() ? "poetry run pytest" : "pytest", sync: pySync(), py: true };
  if (e === "go") return { install: "(go)", test: "go test ./...", sync: "true", go: true };
  if (ECOS[e]) return { install: `(${e})`, test: ECOS[e].test(), sync: ECOS[e].sync(), eco: ECOS[e] };
  return detectPm();
}
// js only: no test script -> the build is the gate; CRA needs a non-watch run
function jsGate(test) {
  const pj = readJson("package.json");
  const t = pj.scripts && pj.scripts.test;
  if ((!t || /no test specified/i.test(t)) && pj.scripts && pj.scripts.build) return { test: `${test.split(" ")[0]} run build`, why: "no test script; using the build as the gate" };
  if (t && /react-scripts test/.test(t)) return { test: "CI=true npm test -- --watchAll=false", why: "react-scripts detected; using CI-safe gate" };
  return { test };
}
// Every file a dependency change lives in; agents fixing code must not touch these.
const MANIFEST_RE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.mod|go\.sum|requirements[\w.-]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|composer\.(json|lock)|Cargo\.(toml|lock)|Gemfile(\.lock)?|pom\.xml|[\w.-]+\.gradle(\.kts)?|gradle\.lockfile|[\w.-]+\.versions\.toml|gradle\.properties)$/;

function currentVersion(pkg, dir = ".") {
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    for (const k of ["dependencies", "devDependencies", "optionalDependencies"])
      if (pj[k] && pj[k][pkg]) return pj[k][pkg];
  } catch { /* fall through */ }
  return null;
}

function workspaceDirs(pkg) {
  const dirs = [];
  (function walk(d, depth) {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const sub = path.join(d, e.name);
      try {
        const pj = JSON.parse(fs.readFileSync(path.join(sub, "package.json"), "utf8"));
        if ((pj.dependencies && pj.dependencies[pkg]) || (pj.devDependencies && pj.devDependencies[pkg]))
          dirs.push(sub);
      } catch { /* no or bad package.json */ }
      walk(sub, depth + 1);
    }
  })(".", 1);
  if (currentVersion(pkg)) dirs.unshift(".");
  return dirs.length ? dirs : ["."];
}

function vtuple(v) { return String(v).replace(/^v/, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0); }
function isDowngrade(fix, cur) {
  const [a, b] = [vtuple(fix), vtuple(cur)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); }
  return false;
}
function installedVersion(name) {
  try { return JSON.parse(fs.readFileSync(path.join("node_modules", name, "package.json"), "utf8")).version; }
  catch { return null; }
}
function manifestDeps() {
  const prod = new Set(), dev = new Set();
  const read = (dir) => {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      for (const n of Object.keys(pj.dependencies || {})) prod.add(n);
      for (const n of Object.keys(pj.optionalDependencies || {})) prod.add(n);
      for (const n of Object.keys(pj.devDependencies || {})) dev.add(n);
    } catch { /* no manifest */ }
  };
  read(".");
  (function walk(d, depth) {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const sub = path.join(d, e.name);
      if (fs.existsSync(path.join(sub, "package.json"))) read(sub);
      walk(sub, depth + 1);
    }
  })(".", 1);
  return { prod, dev };
}

// Is every route from this finding to the manifest a devDependency? Then the
// vulnerable code never ships to consumers, and a fix is housekeeping.
function classifyDev(roots, deps) {
  const named = roots.filter((r) => deps.prod.has(r) || deps.dev.has(r));
  if (!named.length) return null; // can't tell
  return named.every((r) => deps.dev.has(r) && !deps.prod.has(r));
}

function addTx(counts, name, version, advisories) {
  counts.txTargets = counts.txTargets || new Map();
  const e = counts.txTargets.get(name) || { version, advisories: [] };
  if (isDowngrade(e.version, version)) e.version = version;
  e.advisories.push(...advisories);
  counts.txTargets.set(name, e);
}

function addTarget(majors, name, version, severity, advisories, counts, devOnly) {
  const cur = installedVersion(name);
  if (cur && isDowngrade(version, cur)) {
    counts.skipped = counts.skipped || new Set();
    // several advisories can name the same package; say it once
    const line = `→ skipping ${name}: proposed fix is a downgrade (${cur} -> ${version}) — no real fix published yet`;
    if (!counts.skipped.has(line)) { console.log(line); counts.skipped.add(line); }
    counts.downgrades++;
    return;
  }
  const entry = majors.get(name) || { version, severity, advisories: [], devOnly: undefined };
  if (isDowngrade(entry.version, version)) entry.version = version; // several advisories: take the highest patched version
  entry.advisories.push(...advisories);
  if (devOnly === false) entry.devOnly = false;            // any prod route wins
  else if (devOnly === true && entry.devOnly === undefined) entry.devOnly = true;
  majors.set(name, entry);
}

function collectNpmAudit(counts) {
  console.log("→ npm audit --json");
  const audit = run("npm audit --json");
  const report = parseJsonOutput(audit);
  if (!report) {
    console.error(audit.out.slice(-800));
    die(/lock/i.test(audit.out)
      ? "npm audit needs a package-lock.json — run `npm install` first"
      : "could not parse npm audit output");
  }
  const vulns = report.vulnerabilities || {};
  const advisoriesOf = (v, depth = 0) => {
    if (!v || depth > 2) return [];
    return (v.via || []).flatMap((x) =>
      typeof x === "object" ? [x.url || x.title].filter(Boolean) : advisoriesOf(vulns[x], depth + 1));
  };
  const deps = manifestDeps();
  const rootsOf = (name, seen = new Set()) => {
    if (seen.has(name)) return [];
    seen.add(name);
    if (deps.prod.has(name) || deps.dev.has(name)) return [name];
    const v = vulns[name];
    if (!v || !v.effects || !v.effects.length) return [name];
    return v.effects.flatMap((e) => rootsOf(e, seen));
  };
  const majors = new Map();
  for (const v of Object.values(vulns)) {
    const f = v.fixAvailable;
    if (!f) {
      // no computed fix: candidate for a transitive override at the patched floor
      const uppers = (v.via || []).filter((x) => typeof x === "object")
        .flatMap((x) => [...String(x.range || "").matchAll(/<\s*([\d.]+)/g)].map((m) => m[1]));
      if (uppers.length) addTx(counts, v.name, uppers.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop(), (v.via || []).filter((x) => typeof x === "object").map((x) => x.url).filter(Boolean));
      counts.transitive++;
      continue;
    }
    if (f === true || !f.isSemVerMajor) { counts.fixable++; continue; }
    addTarget(majors, f.name, f.version, v.severity, advisoriesOf(v), counts, classifyDev(rootsOf(v.name), deps));
  }
  if (counts.fixable) console.log(`→ ${counts.fixable} finding(s) fixable without a major bump — \`bumpwright fix\` applies them behind your test gate`);
  return majors;
}

function directDepDirs() {
  const map = new Map();
  const record = (dir) => {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      for (const k of ["dependencies", "devDependencies"])
        for (const [name, spec] of Object.entries(pj[k] || {}))
          if (!map.has(name)) map.set(name, { dir, spec });
    } catch { /* no manifest */ }
  };
  record(".");
  (function walk(d, depth) {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const sub = path.join(d, e.name);
      if (fs.existsSync(path.join(sub, "package.json"))) record(sub);
      walk(sub, depth + 1);
    }
  })(".", 1);
  return map;
}

function collectPnpmAudit(counts) {
  console.log("→ pnpm audit --json");
  const audit = run("pnpm audit --json");
  const report = parseJsonOutput(audit);
  if (!report) { console.error(audit.out.slice(-800)); die("could not parse pnpm audit output"); }
  const direct = directDepDirs(); // any workspace manifest counts as direct
  const deps = manifestDeps();
  const majors = new Map();
  for (const adv of Object.values(report.advisories || {})) {
    const name = adv.module_name;
    if (!direct.has(name)) {
      const fl = [...String(adv.patched_versions || "").matchAll(/>=\s*([\d.]+)/g)].map((x) => x[1]);
      if (fl.length) addTx(counts, name, fl.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop(), [adv.url].filter(Boolean));
      counts.transitive++;
      continue;
    }
    const spec = String(direct.get(name).spec || "");
    if (/^(workspace|file|link|portal|git|github):/.test(spec)) {
      // an internal workspace link or non-registry dep — only an upstream release fixes this
      console.log(`→ skipping ${name}: ${spec.split(":")[0]}: specifier, not a registry dependency`);
      counts.transitive++;
      continue;
    }
    // Ranges like ">=0.2.4 <1.0.0 || >=1.2.3" patch several lines; target the highest floor.
    const floors = [...String(adv.patched_versions || "").matchAll(/>=\s*([\d.]+)/g)].map((x) => x[1]);
    const m = floors.length ? [null, floors.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop()] : null;
    if (!m) { counts.transitive++; continue; }
    // an advisory can list several installed instances; guard against the HIGHEST,
    // or a fix for an old copy masquerades as an upgrade (Trilium: pdfjs-dist 6.3->6.2)
    const found = (adv.findings || []).map((x) => x.version).filter(Boolean)
      .sort((a, b) => (isDowngrade(a, b) ? -1 : 1));
    const cur = found.pop() || installedVersion(name);
    if (cur && isDowngrade(m[1], cur)) { counts.downgrades++; continue; }
    const roots = (adv.findings || []).flatMap((f2) => (f2.paths || []).map((pp) => String(pp).split(">")[0]));
    addTarget(majors, name, m[1], adv.severity || "security", [adv.url].filter(Boolean), counts, classifyDev(roots, deps));
    const entry = majors.get(name);
    if (entry) entry.dir = direct.get(name).dir;
  }
  if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive deps — out of scope for a direct bump (overrides or upstream)`);
  return majors;
}

function collectBunAudit(counts) {
  console.log("→ bun audit --json");
  const audit = run("bun audit --json");
  const report = parseJsonOutput(audit);
  if (!report) { console.error(audit.out.slice(-800)); die("could not parse bun audit output"); }
  const direct = directDepDirs();
  const deps = manifestDeps();
  const majors = new Map();
  // npm bulk-advisory shape: { name: [{ url, severity, vulnerable_versions }] }, no paths
  for (const [name, advs] of Object.entries(report)) {
    if (!Array.isArray(advs)) continue;
    // "<0.2.4" or ">=1.0.0 <1.2.3": strict upper bounds are the patched floors ("<=" names no fix)
    const floors = advs.flatMap((x) => [...String(x.vulnerable_versions || "").matchAll(/<(?!=)\s*(\d[\w.-]*)/g)].map((m) => m[1]));
    if (!floors.length) { counts.transitive++; continue; }
    const floor = floors.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop();
    const urls = advs.map((x) => x.url).filter(Boolean);
    const spec = direct.has(name) ? String(direct.get(name).spec || "") : "";
    if (!direct.has(name) || /^(workspace|file|link|git|github):/.test(spec)) { addTx(counts, name, floor, urls); counts.transitive++; continue; }
    const sev = ["critical", "high", "moderate", "low"].find((v) => advs.some((x) => x.severity === v)) || "security";
    addTarget(majors, name, floor, sev, urls, counts, classifyDev([name], deps));
    const entry = majors.get(name);
    if (entry) entry.dir = direct.get(name).dir;
  }
  if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive deps — out of scope for a direct bump (overrides or upstream)`);
  return majors;
}

function collectYarnBerryAudit(counts) {
  console.log("→ yarn npm audit --json --recursive");
  const audit = run("yarn npm audit --json --recursive --all");
  const deps = manifestDeps();
  const majors = new Map();
  let lines = 0;
  for (const line of audit.out.split("\n")) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const c = o && o.children;
    if (!o || !o.value || !c) continue;
    lines++;
    const name = o.value;
    // "Vulnerable Versions" like "<0.2.4" or ">=1.0.0 <1.2.3": the upper bounds are the patched floors
    const floors = [...String(c["Vulnerable Versions"] || "").matchAll(/<\s*=?\s*([\d][\w.-]*)/g)].map((x) => x[1]);
    if (!floors.length) { counts.transitive++; continue; }
    const floor = floors.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop();
    const installed = (c["Tree Versions"] || []).slice().sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop();
    if (installed && isDowngrade(floor, installed)) { counts.downgrades++; continue; }
    const direct = (c.Dependents || []).some((d) => /@workspace:/.test(d));
    const url = c.URL ? [c.URL] : [];
    if (direct) addTarget(majors, name, floor, String(c.Severity || "security"), url, counts, classifyDev([name], deps));
    else { addTx(counts, name, floor, url); counts.transitive++; }
  }
  if (!lines && audit.code !== 0) { console.error(audit.out.slice(-1200)); die("yarn npm audit produced no advisories — the scan did not run"); }
  if (counts.transitive) console.log(`→ ${counts.transitive} finding(s) in transitive deps — out of scope for a direct bump (resolutions or upstream)`);
  return majors;
}

function collectYarnAudit(counts) {
  console.log("→ yarn audit --json");
  const audit = run("yarn audit --json");
  const deps = manifestDeps();
  // yarn v1 reports a workspace-declared dep as "<workspace>>pkg": that is direct, not transitive
  const wsInfo = parseJsonOutput(run("yarn -s workspaces info")) || {};
  const wsNames = new Set(Object.keys(wsInfo));
  const majors = new Map();
  const seenDirect = new Set();
  for (const line of audit.out.split("\n")) {
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg || msg.type !== "auditAdvisory") continue;
    const a = msg.data && msg.data.advisory;
    if (!a) continue;
    const name = a.module_name;
    const floors = [...String(a.patched_versions || "").matchAll(/>=\s*([\d.]+)/g)].map((x) => x[1]);
    if (!floors.length) { counts.transitive++; continue; }
    const floor = floors.sort((x, y) => (isDowngrade(x, y) ? -1 : 1)).pop();
    const findings = a.findings || [];
    const direct = findings.some((f) => (f.paths || []).some((pth) => pth === name ||
      (pth === `${pth.split(">")[0]}>${name}` && wsNames.has(pth.split(">")[0]))));
    const cur = findings.flatMap((f) => [f.version]).filter(Boolean)
      .sort((x, y) => (isDowngrade(x, y) ? -1 : 1)).pop() || installedVersion(name);
    if (cur && isDowngrade(floor, cur)) { counts.downgrades++; continue; }
    if (direct) {
      const roots = findings.flatMap((f2) => (f2.paths || []).map((pp) => String(pp).split(">")[0]));
      addTarget(majors, name, floor, a.severity || "security", [a.url].filter(Boolean), counts, classifyDev(roots.length ? roots : [name], deps));
      seenDirect.add(name);
      // declared only in a workspace: bump it there, not at the root
      const entry = majors.get(name);
      const paths = findings.flatMap((f) => f.paths || []);
      const ws = paths.map((p) => p.split(">")).find((p) => p.length === 2 && p[1] === name && wsNames.has(p[0]));
      if (entry && !entry.dir && ws && !paths.includes(name)) entry.dir = wsInfo[ws[0]].location;
    } else if (!seenDirect.has(name)) {
      addTx(counts, name, floor, [a.url].filter(Boolean));
      counts.transitive++;
    }
  }
  return majors;
}

function jsonStream(text) {
  // govulncheck -json emits a stream of pretty-printed JSON objects
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") { if (!depth) start = i; depth++; }
    else if (c === "}") { depth--; if (!depth && start >= 0) { try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* partial */ } start = -1; } }
  }
  return out;
}

function collectGoAudit(counts) {
  const haveBin = run("command -v govulncheck").code === 0;
  const tool = haveBin ? "govulncheck" : "go run golang.org/x/vuln/cmd/govulncheck@latest";
  if (!haveBin) console.log("→ govulncheck not installed; fetching it via `go run` (slower)");
  console.log(`→ ${tool} -json ./...`);
  const audit = run(`${tool} -json ./...`);
  const objs = jsonStream(audit.out);
  // An empty scan is not a clean scan: treat "no output at all" as a failure,
  // never as "no vulnerabilities".
  if (!objs.length) {
    console.error(audit.out.slice(-1500));
    die("govulncheck produced no output — the scan did not run (timeout, fetch failure, or build error). This is not a clean result.");
  }
  const majors = new Map();
  for (const o of objs) {
    const f = o.finding;
    if (!f || !f.fixed_version || !f.trace || !f.trace.length) continue;
    const t0 = f.trace[0];
    const mod = t0.module;
    if (!mod) continue;
    // stdlib findings come from the local Go toolchain: fixed by upgrading Go, not go.mod
    if (mod === "stdlib" || mod === "toolchain") { counts.stdlib = (counts.stdlib || 0) + 1; continue; }
    // govulncheck emits module-, package-, and symbol-level findings. Only a
    // symbol-level finding (trace[0].function set) means the vulnerable code is
    // actually called. The rest are "present but not reached" — not a target.
    if (!t0.function) { counts.unreached = (counts.unreached || 0) + 1; continue; }
    const cur = t0.version;
    if (cur && isDowngrade(f.fixed_version, cur)) { counts.downgrades++; continue; }
    // Go get raises transitive deps first-class — every reachable finding is a target
    addTarget(majors, mod, f.fixed_version, "security", [`https://pkg.go.dev/vuln/${f.osv}`], counts);
  }
  if (counts.unreached) console.log(`→ ${counts.unreached} finding(s) in imported modules whose vulnerable code is never called — not targeted`);
  if (counts.stdlib) console.log(`→ ${counts.stdlib} finding(s) in the Go standard library — upgrade your Go toolchain, not a module`);
  console.log(`→ ${majors.size} reachable vulnerable module(s) with a fixed version (symbol-level govulncheck findings)`);
  return majors;
}

function collectPyAudit(counts) {
  const tools = [];
  if (run("command -v pip-audit").code === 0) tools.push("pip-audit");
  if (run("python3 -c 'import pip_audit'").code === 0) tools.push("python3 -m pip_audit");
  if (run("command -v uvx").code === 0) tools.push("uvx pip-audit");
  if (!tools.length) die("pip-audit not available — install it with `pip install pip-audit` or `uv tool install pip-audit`");
  const tool = tools[0];
  // Audit the project's own requirements, not whichever environment pip-audit runs in.
  let src = "";
  const reqCandidates = ["requirements.txt", "requirements-dev.txt", "requirements/all.txt", "requirements/base.txt", "requirements/dev.txt"];
  const found = reqCandidates.filter((f) => fs.existsSync(f));
  if (found.length) src = found.map((f) => `-r "${f}"`).join(" ");
  else if (fs.existsSync("requirements") && fs.statSync("requirements").isDirectory()) {
    const txts = fs.readdirSync("requirements").filter((f) => f.endsWith(".txt")).slice(0, 6);
    if (txts.length) src = txts.map((f) => `-r "requirements/${f}"`).join(" ");
  }
  if (!src && pyUsesPoetry()) {
    // `poetry export` pins every group, but each line carries python_version
    // markers that pip-audit evaluates against ITS interpreter: on an older python
    // every line is skipped and the scan reports a false clean. Strip the markers;
    // the pins are exact, so --no-deps audits precisely what the lockfile holds.
    const tmp = path.join(process.env.TMPDIR || "/tmp", `bw-poetry-${process.pid}.txt`);
    let pins = [];
    for (const flags of ["--all-groups", "--with dev", ""]) {
      const ex = run(`poetry export -f requirements.txt --without-hashes ${flags}`.trim());
      if (ex.code !== 0) continue;
      pins = ex.stdout.split("\n").map((l) => l.split(";")[0].trim()).filter((l) => /^[A-Za-z0-9_.-]+==\S+$/.test(l));
      if (pins.length) { console.log(`→ poetry export -f requirements.txt --without-hashes ${flags}`.trim()); break; }
    }
    if (!pins.length) {
      // Poetry 2 ships without the export plugin; poetry.lock holds the same pins
      pins = tomlLockPkgs("poetry.lock").map((p) => `${p.name}==${p.version}`);
      if (pins.length) console.log("→ poetry export unavailable (poetry-plugin-export not installed); auditing poetry.lock's pins");
    }
    if (pins.length) { fs.writeFileSync(tmp, pins.join("\n") + "\n"); src = `-r "${tmp}" --no-deps --disable-pip`; }
  }
  if (!src && pyUsesUv()) {
    const tmp = path.join(process.env.TMPDIR || "/tmp", `bw-req-${process.pid}.txt`);
    if (run(`uv export --format requirements-txt --no-emit-project -o "${tmp}"`).code === 0) src = `-r "${tmp}"`;
  }
  if (!src && fs.existsSync("pyproject.toml")) {
    // last resort: let uv resolve the project's own metadata into a requirements set
    const tmp = path.join(process.env.TMPDIR || "/tmp", `bw-pyproj-${process.pid}.txt`);
    if (run(`uv pip compile pyproject.toml -o "${tmp}" --quiet`).code === 0) src = `-r "${tmp}"`;
  }
  if (!src) die("nothing to audit against: no requirements file, uv lockfile, or resolvable pyproject — auditing an unrelated environment would report the wrong repo");
  let audit = null, report = null;
  for (const t of tools) {
    console.log(`→ ${t} -f json ${src}`.trim());
    audit = run(`${t} -f json ${src}`);
    report = parseJsonOutput(audit);
    if (report) break;
    console.error(`bumpwright: ${t} produced no usable output, trying the next available pip-audit`);
  }
  if (!report) {
    console.error(audit ? audit.out.slice(-800) : "");
    die("pip-audit could not run in this environment — install it directly (`pip install pip-audit`) and retry");
  }
  const direct = new Set();
  if (fs.existsSync("requirements.txt"))
    for (const line of fs.readFileSync("requirements.txt", "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z0-9_.-]+)/); if (m) direct.add(m[1].toLowerCase());
    }
  if (fs.existsSync("pyproject.toml"))
    for (const m of fs.readFileSync("pyproject.toml", "utf8").matchAll(/^\s*"([A-Za-z0-9_.-]+)[=<>~!;\[" ]/gm))
      direct.add(m[1].toLowerCase()); // ponytail: regex over quoted strings, close enough for dependency arrays
  for (const k of tomlDepKeys(readText("pyproject.toml")).keys()) direct.add(k);
  const majors = new Map();
  for (const dep of report.dependencies || []) {
    const vulns = (dep.vulns || []).filter((v) => (v.fix_versions || []).length);
    if (!vulns.length) continue;
    if (direct.size && !direct.has(dep.name.toLowerCase()) && !direct.has(pyNorm(dep.name))) { counts.transitive++; continue; }
    const fixes = vulns.flatMap((v) => v.fix_versions);
    const target = fixes.sort((a, b) => (isDowngrade(a, b) ? -1 : 1)).pop();
    if (isDowngrade(target, dep.version)) { counts.downgrades++; continue; }
    const urls = vulns.map((v) => `https://osv.dev/vulnerability/${v.id}`);
    addTarget(majors, dep.name, target, "security", urls, counts);
  }
  if (counts.transitive) console.log(`→ ${counts.transitive} vulnerable transitive/unlisted package(s) — out of scope for a direct bump`);
  return majors;
}

// Stale repos often fail `npm ci` outright (peer graphs that modern npm
// refuses), so nothing else can run. Walk the ladder and say which rung worked:
// needing --legacy-peer-deps is itself a finding worth reporting.
function installMode(argv) {
  for (const v of argv) if (v !== "--quiet") die(`unrecognized argument: ${v}`);
  if (!eco()) die(NO_PROJECT);

  let rungs;
  if (ECOS[eco()]) rungs = ECOS[eco()].rungs();
  else if (isGo()) rungs = [["go mod download", "clean"]];
  else if (isPython()) rungs = pyUsesPoetry()
    ? [["poetry install --sync", "clean"], ["poetry lock && poetry install --sync", "poetry.lock out of date with pyproject.toml — relocked"]]
    : pyUsesUv()
    ? [["uv sync", "clean"]]
    : [["python3 -m pip install -r requirements.txt", "clean"]];
  else if (hasBunLock())
    rungs = [["bun install --frozen-lockfile", "clean"], ["bun install", "lockfile out of date"]];
  else if (fs.existsSync("pnpm-lock.yaml"))
    rungs = [["pnpm install --frozen-lockfile", "clean"], ["pnpm install", "lockfile out of date"], ["pnpm install --no-frozen-lockfile", "lockfile rewritten"]];
  else if (fs.existsSync("yarn.lock"))
    rungs = isYarnBerry()
      ? [["yarn install --immutable", "clean"], ["yarn install --no-immutable", "lockfile rewritten"]]
      : [["yarn install --frozen-lockfile", "clean"], ["yarn install", "lockfile out of date"]];
  else
    rungs = [["npm ci", "clean"], ["npm install", "lockfile out of date"], ["npm install --legacy-peer-deps", "peer dependency graph is unsatisfiable on modern npm"]];

  for (const [cmd, note] of rungs) {
    console.log(`→ ${cmd}`);
    const r = run(cmd);
    if (r.code === 0) {
      console.log(note === "clean" ? "✓ installed cleanly" : `✓ installed, but only with \`${cmd}\` — ${note}`);
      if (note !== "clean") console.log("  (that is a real finding: a fresh clone of this repo does not install with its own lockfile)");
      process.exit(0);
    }
    console.log(`✗ ${cmd} failed`);
  }
  console.error("bumpwright: every install strategy failed — this repo cannot be built from a clean clone");
  process.exit(1);
}

function repairMode(argv) {
  const a = { test: null, agent: "claude -p --permission-mode acceptEdits", maxIters: 3, branch: true, pr: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--test") a.test = need(argv[++i], "--test");
    else if (v === "--agent") a.agent = need(argv[++i], "--agent");
    else if (v === "--max-iters") { const n = parseInt(need(argv[++i], "--max-iters"), 10); a.maxIters = Number.isNaN(n) || n < 1 ? 3 : n; }
    else if (v === "--no-branch") a.branch = false;
    else if (v === "--pr") a.pr = true;
    else die(`unrecognized argument: ${v}`);
  }
  if (run("git rev-parse --is-inside-work-tree").code !== 0) die("not a git repository");
  const dirty = run("git status --porcelain").out.split("\n").filter((l) => l.trim() && !l.startsWith("??"));
  if (dirty.length) die("tracked files modified — commit or stash first");

  if (!a.test) {
    a.test = ecoPm().test;
    if (eco() === "js") a.test = jsGate(a.test).test;
  }

  console.log(`→ gate: ${a.test}`);
  const before = run(a.test);
  if (before.code === 0) { console.log("✓ gate is already green — nothing to repair"); process.exit(0); }

  const startRef = run("git rev-parse HEAD").out.trim();
  if (a.branch) {
    if (run("git checkout -b bumpwright/repair").code !== 0) die("could not create branch bumpwright/repair (already exists?)");
    console.log("→ branch bumpwright/repair");
  }

  // Files the agent must not "fix" by deleting the evidence.
  const testish = (f) => /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[jt]sx?$|_test\.go$|test_.*\.py$/i.test(f);

  let out = before.out, result = before, rationale = "";
  for (let i = 1; i <= a.maxIters; i++) {
    console.log(`✗ gate red — repair attempt ${i}/${a.maxIters}`);
    const prompt = `The command \`${a.test}\` fails in this repository, on a clean checkout, before any dependency change.

Diagnose the root cause and fix it so the command passes.

Rules:
- Do NOT change, skip, weaken, or delete tests to make this pass. Fix the code or configuration that is actually broken.
- Do NOT change the command itself, and do not add flags that hide the failure.
- Do NOT upgrade, downgrade, add, or remove dependencies. This is a repair of existing code, not a dependency change.
- Keep the diff minimal and explain the root cause in your final message.

Failing output:
${result.out.slice(-8000)}`;
    const agent = spawnSync(a.agent, { shell: true, input: prompt, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
    if (agent.stdout) { process.stdout.write(agent.stdout); rationale = agent.stdout.trim(); }
    if ((agent.status ?? 1) !== 0) console.error("bumpwright: agent command exited non-zero, re-running the gate anyway");

    const depsTouched = run(`git diff --name-only "${startRef}"`).out.split("\n")
      .filter((f) => MANIFEST_RE.test(f.trim()));
    if (depsTouched.length) {
      console.error(`bumpwright: agent modified dependency manifests (${depsTouched.join(", ")}) — reverting those, repair must not change deps`);
      for (const f of depsTouched) run(`git checkout "${startRef}" -- "${f}"`);
    }

    console.log(`→ ${a.test}`);
    result = run(a.test);
    out = result.out;
    if (result.code === 0) break;
    if (i === a.maxIters) {
      console.error(out.slice(-3000));
      console.error(`\nbumpwright: gate still red after ${a.maxIters} repair attempts.`);
      console.error(a.branch ? "Branch bumpwright/repair left in place for manual work." : "Changes left in working tree.");
      process.exit(1);
    }
  }

  const changed = run(`git diff --name-only "${startRef}"`).out.split("\n").map((f) => f.trim()).filter(Boolean);
  const touchedTests = changed.filter(testish);
  console.log("✓ gate green");
  if (touchedTests.length) console.log(`⚠ test files changed — review these closely: ${touchedTests.join(", ")}`);
  run("git add -A");
  const msg = `Repair: make "${a.test}" pass again\n\n` +
    `The gate was failing on a clean checkout before any dependency change.\n` +
    `Files changed: ${changed.join(", ")}\n` +
    (rationale ? `\n--- agent's root-cause analysis ---\n${rationale.slice(0, 4000)}\n` : "") +
    (touchedTests.length ? `\nWARNING: test files were modified (${touchedTests.join(", ")}) — verify the fix is real.\n` : "") +
    `\nAutomated by bumpwright repair; review before merging.`;
  if (commit(msg).code !== 0) die("git commit failed");
  console.log("✓ committed repair");
  if (a.pr) {
    if (run("git push -u origin bumpwright/repair").code !== 0) die("git push failed");
    if (run("gh pr create --fill", { stdio: ["ignore", "inherit", "inherit"], encoding: undefined }).code !== 0) die("gh pr create failed");
  }
  process.exit(0);
}

function fixMode(argv) {
  if (eco() !== "js") die("`fix` wraps `npm audit fix` — for other ecosystems run `bumpwright audit`");
  if (fs.existsSync("pnpm-lock.yaml") || fs.existsSync("yarn.lock") || hasBunLock())
    die("`fix` is npm-only — for pnpm/yarn/bun run `bumpwright audit` (direct vulns get per-package branches; add --overrides for transitive)");
  const a = { test: "npm test", branch: true, pr: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--test") a.test = need(argv[++i], "--test");
    else if (v === "--no-branch") a.branch = false;
    else if (v === "--pr") a.pr = true;
  }
  if (run("git rev-parse --is-inside-work-tree").code !== 0) die("not a git repository");
  // fix only ever touches the manifests, so untracked files (someone's WIP) are fine.
  const dirty = run("git status --porcelain").out.split("\n").filter((l) => l.trim() && !l.startsWith("??"));
  if (dirty.length) die("tracked files modified — commit or stash first");
  const pj = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const t = pj.scripts && pj.scripts.test;
  if (a.test === "npm test" && (!t || /no test specified/i.test(t)) && pj.scripts && pj.scripts.build) {
    a.test = "npm run build";
    console.log(`→ no test script; using the build as the gate: ${a.test}`);
  }
  if (a.test === "npm test" && t && /react-scripts test/.test(t)) {
    a.test = "CI=true npm test -- --watchAll=false";
    console.log(`→ react-scripts detected; using CI-safe gate: ${a.test}`);
  }
  console.log(`→ baseline: ${a.test}`);
  const base = run(a.test);
  if (base.code !== 0) { console.error(base.out.slice(-2000)); die(`the gate "${a.test}" is already red — run \`bumpwright repair\` first, or pass a working --test`); }
  if (a.branch) {
    if (run("git checkout -b bumpwright/audit-fix").code !== 0) die("could not create branch bumpwright/audit-fix (already exists?)");
    console.log("→ branch bumpwright/audit-fix");
  }
  console.log("→ npm audit fix");
  run("npm audit fix");
  if (run("git status --porcelain").out.trim() === "") {
    console.log("✓ nothing npm audit fix could safely change");
    process.exit(0);
  }
  console.log(`→ ${a.test}`);
  const after = run(a.test);
  if (after.code !== 0) {
    console.error(after.out.slice(-3000));
    run("git checkout -- .");
    die("npm audit fix broke the gate — reverted, nothing shipped");
  }
  for (const f of ["package.json", "package-lock.json", "npm-shrinkwrap.json"])
    if (fs.existsSync(f)) run(`git add -- "${f}"`);
  const msg = "Apply npm audit fix (non-breaking security updates)\n\nAll changes stay within existing semver ranges; the test gate ran green.\n\nAutomated by bumpwright.";
  if (commit(msg).code !== 0) die("git commit failed");
  console.log("✓ committed npm audit fix behind a green gate");
  if (a.pr) {
    if (run("git push -u origin bumpwright/audit-fix").code !== 0) die("git push failed");
    const pr = run("gh pr create --fill", { stdio: ["ignore", "inherit", "inherit"], encoding: undefined });
    if (pr.code !== 0) die("gh pr create failed");
  }
  process.exit(0);
}

function auditMode(argv) {
  if (!eco()) die(NO_PROJECT);
  if (!process.env.BUMPWRIGHT_ECO)
    for (const other of presentEcos().slice(1))
      console.log(`→ also found a ${other} project here — \`bumpwright audit --eco ${other}\` audits it`);
  const passthrough = [], stray = [];
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (["--test", "--agent", "--max-iters"].includes(v)) passthrough.push(v, need(argv[++i], v));
    else if (["--pr", "--no-branch", "--workspaces"].includes(v)) passthrough.push(v);
    else if (v === "--overrides") { /* consumed below */ }
    else stray.push(v);
  }
  if (stray.length)
    die(`unrecognized argument(s): ${stray.join(" ")}\n` +
        `       a multi-word --agent command must be quoted, e.g. --agent "claude -p --permission-mode acceptEdits"`);
  let useOverrides = false;
  const oi = argv.indexOf("--overrides");
  if (oi >= 0) { useOverrides = true; argv.splice(oi, 1); }
  const counts = { fixable: 0, downgrades: 0, transitive: 0 };
  let majors, sync;
  if (isPython()) {
    majors = collectPyAudit(counts);
    sync = pySync();
  } else if (ECOS[eco()]) {
    majors = ECOS[eco()].audit(counts);
    sync = ECOS[eco()].sync();
  } else if (isGo()) {
    majors = collectGoAudit(counts);
    sync = "true"; // the module cache is content-addressed; restoring go.mod/go.sum restores everything
  } else if (hasBunLock()) {
    majors = collectBunAudit(counts);
    sync = "bun install --frozen-lockfile";
  } else if (fs.existsSync("pnpm-lock.yaml")) {
    majors = collectPnpmAudit(counts);
    sync = "pnpm install --frozen-lockfile";
  } else if (fs.existsSync("yarn.lock")) {
    const berry = isYarnBerry();
    majors = berry ? collectYarnBerryAudit(counts) : collectYarnAudit(counts);
    sync = berry ? "yarn install --immutable" : "yarn install --frozen-lockfile";
  } else {
    majors = collectNpmAudit(counts);
    sync = detectPm().sync;
  }
  if (counts.downgrades) console.log(`→ ${counts.downgrades} proposed fix(es) skipped as downgrades`);
  {
    const devs = [...majors.values()].filter((x) => x.devOnly === true).length;
    if (devs) console.log(`→ ${devs} of ${majors.size} target(s) are dev/build tooling only (no consumer exposure)`);
  }
  const txT = (useOverrides && counts.txTargets) || new Map();
  if (counts.transitive && !useOverrides && eco() === "js")
    console.log("→ re-run with --overrides to pin transitive patched floors behind your gate (temporary, removable)");
  if (!majors.size && !txT.size) { console.log("✓ no vulnerabilities need a breaking upgrade"); process.exit(0); }
  const start = run("git rev-parse --abbrev-ref HEAD").out.trim();
  let failed = 0;
  const blocked = [];
  for (const [name, info] of majors) {
    const scope = info.devOnly === true ? " — dev/build tooling only, does not ship to consumers"
      : info.devOnly === false ? "" : "";
    console.log(`\n=== ${name}@${info.version} — security (${info.severity})${scope} ===`);
    const urls = [...new Set(info.advisories)];
    const devNote = info.devOnly === true ? "\n\nScope: this dependency is dev/build tooling only — it does not ship to consumers of this package." : "";
    const env = { ...process.env, BUMPWRIGHT_NOTE: (urls.length ? `Security: fixes ${urls.join(", ")}` : `Security: fixes audit finding (${info.severity})`) + devNote };
    if (info.dir && info.dir !== ".") console.log(`→ in workspace ${info.dir}`);
    const r = spawnSync(process.execPath, [__filename, `${name}@${info.version}`, ...passthrough], { stdio: "inherit", env, cwd: info.dir || "." });
    if ((r.status ?? 1) !== 0) failed++;
    // A blocked target's report is untracked: left in place it dirties the tree
    // and every later target dies on the clean-tree check. Collect it instead.
    const rep = path.join(info.dir || ".", "BUMPWRIGHT-BLOCKED.md");
    if (fs.existsSync(rep)) { blocked.push(fs.readFileSync(rep, "utf8")); fs.unlinkSync(rep); }
    run(`git checkout -f "${start}"`);
    run("git checkout -- .");
    console.log("→ resyncing installed packages to the lockfile");
    run(sync);
  }
  if (blocked.length) {
    fs.writeFileSync("BUMPWRIGHT-BLOCKED.md", blocked.join("\n---\n\n"));
    console.error(`\n→ wrote BUMPWRIGHT-BLOCKED.md — ${blocked.length} blocked upgrade(s)`);
  }
  if (txT.size) {
    const isBun = hasBunLock();
    const isPnpm = !isBun && fs.existsSync("pnpm-lock.yaml");
    const isYarn = !isBun && !isPnpm && fs.existsSync("yarn.lock");
    const pmName = isBun ? "bun" : isPnpm ? "pnpm" : isYarn ? "yarn" : "npm";
    console.log(`\n=== security overrides for ${txT.size} transitive dep(s) ===`);
    let testCmd = null;
    const ti = argv.indexOf("--test");
    if (ti >= 0) testCmd = argv[ti + 1];
    if (!testCmd) {
      const pj0 = JSON.parse(fs.readFileSync("package.json", "utf8"));
      const t0 = pj0.scripts && pj0.scripts.test;
      testCmd = (!t0 || /no test specified/i.test(t0)) && pj0.scripts && pj0.scripts.build
        ? `${pmName} run build` : isBun ? "bun run test" : `${pmName} test`;
    }
    console.log(`→ baseline: ${testCmd}`);
    const base = run(testCmd);
    if (base.code !== 0) { console.error(base.out.slice(-1500)); console.error("bumpwright: gate already red — overrides not attempted"); failed++; }
    else if (run("git checkout -b bumpwright/security-overrides").code !== 0) { console.error("bumpwright: branch bumpwright/security-overrides already exists"); failed++; }
    else {
      const pj = JSON.parse(fs.readFileSync("package.json", "utf8"));
      const dest = isPnpm ? ((pj.pnpm = pj.pnpm || {}), (pj.pnpm.overrides = pj.pnpm.overrides || {}), pj.pnpm.overrides)
        : isYarn ? (pj.resolutions = pj.resolutions || {})
        : (pj.overrides = pj.overrides || {});
      const lines = [];
      for (const [n, info] of txT) { dest[n] = `^${info.version}`; lines.push(`- ${n} -> ^${info.version} (${[...new Set(info.advisories)].join(", ") || "audit finding"})`); }
      fs.writeFileSync("package.json", JSON.stringify(pj, null, 2) + "\n");
      // berry forces --immutable under CI; writing overrides is a deliberate lockfile change
      const inst = run(isBun ? "bun install" : isPnpm ? "pnpm install" : isYarn ? "yarn install --no-immutable" : "npm install");
      const after = inst.code === 0 ? run(testCmd) : inst;
      if (after.code !== 0) {
        console.error(after.out.slice(-2500));
        run(`git checkout -f "${start}"`); run("git checkout -- ."); run(sync);
        // nothing shipped, so don't leave the branch behind: its own existence
        // makes the next --overrides run abort at the checkout -b above.
        run("git branch -D bumpwright/security-overrides");
        console.error("bumpwright: overrides broke the gate — reverted, nothing shipped");
        failed++;
      } else {
        run("git add -A");
        const msg = `Security overrides (TEMPORARY) for vulnerable transitive deps\n\n${lines.join("\n")}\n\nThese pins force patched versions that the direct parents do not yet require. Remove each override once its parent updates. Gate '${testCmd}' ran green with the pins applied.\n\nAutomated by bumpwright.`;
        if (commit(msg).code !== 0) { console.error("bumpwright: commit failed"); failed++; }
        else {
          console.log(`✓ committed ${txT.size} security override(s) behind a green gate`);
          if (argv.includes("--pr")) {
            if (run("git push -u origin bumpwright/security-overrides").code !== 0) { console.error("bumpwright: push failed"); failed++; }
            else if (run("gh pr create --fill", { stdio: ["ignore", "inherit", "inherit"], encoding: undefined }).code !== 0) { console.error("bumpwright: gh pr create failed"); failed++; }
          }
        }
      }
    }
  }
  const total = majors.size + (txT.size ? 1 : 0);
  console.log(failed ? `\n✗ ${failed}/${total} security upgrades did not reach green` : `\n✓ all ${total} security upgrades green`);
  process.exit(failed ? 1 : 0);
}

function writeBlockedReport(info) {
  const file = "BUMPWRIGHT-BLOCKED.md";
  const tail = String(info.output || "").slice(-3000);
  const body = `# Blocked upgrade: ${info.pkg} ${info.from} -> ${info.to}\n\n` +
    `The upgrade installed cleanly, but \`${info.gate}\` could not be brought back to green ` +
    `after ${info.iters} automated attempt(s).\n\n` +
    (info.branch ? `Branch with the attempt: \`${info.branch}\`\n\n` : "") +
    `## What this means\n\n` +
    `This upgrade needs a human decision, not a version bump: the calling code depends on ` +
    `behaviour the new version changed or removed.\n\n` +
    `## Failing output (tail)\n\n\`\`\`\n${tail}\n\`\`\`\n\n` +
    `_Generated by bumpwright. Attach this to an issue or a comment when reporting upstream._\n`;
  try {
    fs.writeFileSync(file, body);
    console.error(`\n→ wrote ${file} — a report you can paste into an issue`);
  } catch { /* read-only checkout */ }
}

// Run the gate; while red, hand its output to the agent and re-run. afterAgent
// can undo what the agent must not touch. Returns { ok, out } of the last run.
function fixLoop({ test, agent, maxIters, prompt, afterAgent = () => {} }) {
  for (let i = 0; ; i++) {
    console.log(`→ ${test}${i ? ` (after fix attempt ${i})` : ""}`);
    const r = run(test);
    if (r.code === 0) return { ok: true, out: r.out };
    if (i >= maxIters) return { ok: false, out: r.out };
    console.log(`✗ tests failing — fix attempt ${i + 1}/${maxIters}`);
    const ag = spawnSync(agent, { shell: true, input: prompt(r.out), stdio: ["pipe", "inherit", "inherit"] });
    if ((ag.status ?? 1) !== 0) console.error("bumpwright: agent command exited non-zero, re-running tests anyway");
    afterAgent();
  }
}

// Dependabot/Renovate PR titles: "Bump x from 1 to 2", "chore(deps): bump x from 1 to 2 in /web",
// "Update dependency x to v2", "fix(deps): update rust crate serde to 1.0.200"
function parsePrTitle(title) {
  const m = title.match(/\bbump (\S+) from (\S+) to (\S+)/i) ||
    title.match(/\bupdate (?:[\w-]+ )*?(?:dependency|dependencies|module|crate|gem|package|plugin|action|image|docker tag) (\S+) (?:from (\S+) )?to (\S+)/i);
  return m ? { pkg: m[1].replace(/^`|`$/g, ""), from: m[2] || null, to: m[3].replace(/^v(?=\d)/, "") } : null;
}

// Take over a dependency PR whose checks went red: check it out, install what
// it pins, and drive the agent until the gate is green — on the PR's own branch.
// The PR's dependency change is the fixed point: the agent adapts code, never versions.
function prMode(argv) {
  const a = { ref: null, test: null, agent: "claude -p --permission-mode acceptEdits", maxIters: 3, push: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--test") a.test = need(argv[++i], "--test");
    else if (v === "--agent") a.agent = need(argv[++i], "--agent");
    else if (v === "--max-iters") { const n = parseInt(need(argv[++i], "--max-iters"), 10); a.maxIters = Number.isNaN(n) || n < 1 ? 3 : n; }
    else if (v === "--push") a.push = true;
    else if (!a.ref && !v.startsWith("--")) a.ref = v;
    else die(`unrecognized argument: ${v}`);
  }
  if (!a.ref) die("usage: bumpwright pr <number|url|branch> [--push]");
  if (!/^[\w#:./@-]+$/.test(a.ref)) die(`invalid PR reference: ${a.ref}`);
  if (run("git rev-parse --is-inside-work-tree").code !== 0) die("not a git repository");
  if (run("git status --porcelain").out.split("\n").some((l) => l.trim() && !l.startsWith("??"))) die("tracked files modified — commit or stash first");
  if (run("command -v gh").code !== 0) die("`pr` needs the GitHub CLI (gh), authenticated");

  const view = run(`gh pr view "${a.ref}" --json number,title,headRefName,baseRefName,author,url,state`);
  const pr = parseJsonOutput(view);
  if (!pr || !pr.headRefName) { console.error(view.out.slice(-800)); die(`could not read PR ${a.ref}`); }
  if (pr.state && pr.state !== "OPEN") die(`PR #${pr.number} is ${String(pr.state).toLowerCase()}`);
  const login = (pr.author && pr.author.login) || "unknown";
  console.log(`→ PR #${pr.number}: ${pr.title} (by ${login})`);
  if (!/dependabot|renovate/i.test(login)) console.log("  (not opened by Dependabot/Renovate — treating it as a dependency PR anyway)");
  const dep = parsePrTitle(pr.title);
  // the PR may touch a subdirectory ("in /web"); --eco or cwd decides the ecosystem
  if (!dep) console.log("→ could not read a single package from the title (grouped update?) — the agent gets the manifest diff instead");

  const co = run(`gh pr checkout "${pr.number}"`);
  if (co.code !== 0) { console.error(co.out.slice(-800)); die(`gh pr checkout ${pr.number} failed`); }
  const head = run("git rev-parse HEAD").out.trim();
  if (!eco()) die(NO_PROJECT);
  const pm = ecoPm();
  if (!a.test) a.test = eco() === "js" ? jsGate(pm.test).test : pm.test;

  console.log(`→ installing what the PR pins: ${pm.sync}`);
  const sync = run(pm.sync);
  if (sync.code !== 0) { console.error(sync.out.slice(-2000)); die(`\`${pm.sync}\` failed on the PR branch — the PR's lockfile does not install (try \`bumpwright install\`)`); }

  // what the PR changed, so the agent knows which upgrade it is adapting to
  let diff = "";
  if (run(`git fetch -q origin "${pr.baseRefName}"`).code === 0) {
    const base = run(`git merge-base HEAD "origin/${pr.baseRefName}"`).out.trim();
    if (base) diff = run(`git diff "${base}" HEAD --stat && git diff "${base}" HEAD -- ${["package.json", "pyproject.toml", "requirements*.txt", "go.mod", "composer.json", "Cargo.toml", "Gemfile", "pom.xml", "*.gradle", "*.gradle.kts", "*.versions.toml"].map((g) => `':(glob)**/${g}'`).join(" ")}`).out.slice(0, 6000);
  }

  const what = dep ? `"${dep.pkg}" ${dep.from ? `from ${dep.from} ` : ""}to ${dep.to}` : "the dependencies listed in the diff below";
  const result = fixLoop({
    test: a.test, agent: a.agent, maxIters: a.maxIters,
    prompt: (out) => `This branch is a dependency-update pull request: "${pr.title}" (${pr.url || `#${pr.number}`}).
It upgrades ${what}, and the test command \`${a.test}\` now fails.

Fix this repository's source code so it works with the upgraded dependencies.
Rules:
- Do NOT change dependency versions, manifests or lockfiles: the upgrade is the point of the PR. Adapt the calling code instead.
- Do NOT weaken, skip, or delete tests to make them pass; change them only where they exercise a genuinely removed/renamed API.
- Consult the upgraded package's changelog or release notes for the breaking changes if useful.
- Keep the diff minimal.
${diff ? `\nWhat the PR changed:\n${diff}\n` : ""}
Failing test output:
${out.slice(-8000)}`,
    afterAgent: () => {
      const touched = run(`git diff --name-only "${head}"`).out.split("\n").map((f) => f.trim()).filter((f) => MANIFEST_RE.test(f));
      if (!touched.length) return;
      console.error(`bumpwright: agent modified dependency files (${touched.join(", ")}) — reverting those, the PR's versions are fixed`);
      for (const f of touched) run(`git checkout "${head}" -- "${f}"`);
      run(pm.sync);
    },
  });

  if (!result.ok) {
    console.error(result.out.slice(-4000));
    writeBlockedReport({ pkg: dep ? dep.pkg : `PR #${pr.number}`, from: (dep && dep.from) || "?", to: dep ? dep.to : "?", gate: a.test, iters: a.maxIters, output: result.out, branch: pr.headRefName });
    console.error(`\nbumpwright: gate still red after ${a.maxIters} fix attempts — nothing committed or pushed; attempts left in the working tree.`);
    process.exit(1);
  }
  if (run("git status --porcelain").out.trim() === "") { console.log(`✓ PR #${pr.number} is already green under \`${a.test}\` — nothing to migrate`); process.exit(0); }
  run("git add -A");
  run("git reset -q -- BUMPWRIGHT-BLOCKED.md");
  const changed = run("git diff --cached --name-only").out.trim().split("\n").filter(Boolean);
  const msg = `Migrate code for ${dep ? `${dep.pkg} ${dep.to}` : "the dependency update"}\n\n` +
    `${pr.title} (#${pr.number}) left \`${a.test}\` red; this adapts the calling code so it passes.\n` +
    `Files changed: ${changed.join(", ")}\n\nAutomated by bumpwright.`;
  if (commit(msg).code !== 0) die("git commit failed");
  console.log(`✓ committed the migration on ${pr.headRefName}`);
  if (a.push) {
    // gh pr checkout set the upstream to the PR's head (fork included, when maintainers can push)
    if (run("git push").code !== 0) die("git push failed — for a fork PR, the author must allow edits from maintainers");
    console.log(`✓ pushed to PR #${pr.number}`);
    console.log("  note: Dependabot/Renovate stop rebasing a PR once someone else pushes to it");
  } else console.log(`Review with \`git show\`, then \`git push\` to update PR #${pr.number} (or re-run with --push)`);
  process.exit(0);
}

function main() {
  // --eco works with every mode; the env var reaches audit's per-target children
  const ei = process.argv.indexOf("--eco");
  if (ei > 1) {
    const v = need(process.argv[ei + 1], "--eco");
    if (!ECO_NAMES.includes(v)) die(`--eco must be one of: ${ECO_NAMES.join(", ")}`);
    process.env.BUMPWRIGHT_ECO = v;
    process.argv.splice(ei, 2);
  }
  if (process.argv[2] === "pr") return prMode(process.argv.slice(3));
  if (process.argv[2] === "audit") return auditMode(process.argv.slice(3));
  if (process.argv[2] === "fix") return fixMode(process.argv.slice(3));
  if (process.argv[2] === "repair") return repairMode(process.argv.slice(3));
  if (process.argv[2] === "install") return installMode(process.argv.slice(3));
  const a = parseArgs(process.argv.slice(2));

  if (!eco()) die(NO_PROJECT);
  if (run("git rev-parse --is-inside-work-tree").code !== 0) die("not a git repository");
  if (run("git status --porcelain").out.trim() !== "") die("working tree not clean — commit or stash first");

  if (!a.testExplicit && eco() === "js") {
    const g = jsGate(a.pm.test);
    if (g.why) { a.test = g.test; console.log(`→ ${g.why}: ${a.test}`); }
  }

  console.log(`→ baseline: ${a.test}`);
  const baseline = run(a.test);
  if (baseline.code !== 0) {
    console.error(baseline.out.slice(-2000));
    die(`the gate "${a.test}" is already red before any upgrade — run \`bumpwright repair\` first, or pass a working --test`);
  }

  const js = !a.pm.py && !a.pm.go && !a.pm.eco;
  const targets = a.workspaces && js ? workspaceDirs(a.pkg) : ["."];
  if (a.workspaces && js) console.log(`→ workspaces declaring ${a.pkg}: ${targets.join(", ")}`);
  const versionNow = () => (a.pm.py ? pyCurrentVersion(a.pkg) : a.pm.go ? goCurrentVersion(a.pkg) : a.pm.eco ? a.pm.eco.current(a.pkg) : currentVersion(a.pkg, targets[0]));
  const oldVersion = versionNow() || "(not yet a dependency)";
  const branch = "bumpwright/" + `${a.pkg}-${a.version}`.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+/, "");
  if (a.branch) {
    if (run(`git checkout -b "${branch}"`).code !== 0) die(`could not create branch ${branch} (already exists?)`);
    console.log(`→ branch ${branch}`);
  }

  const specs = [`${a.pkg}@${a.version}`];
  if (a.pm.eco) {
    const cmd = a.pm.eco.install(a.pkg, a.version);
    console.log(`→ ${cmd}`);
    const inst = run(cmd);
    if (inst.code !== 0) { console.error(inst.out.slice(-3000)); die("install failed"); }
    // constrained updaters (cargo update -p, bundle update --conservative, composer
    // update) succeed quietly when a dependent holds the package back
    const now = versionNow();
    if (/^\d[\d.]*$/.test(a.version) && now && isDowngrade(now, a.version))
      die(`${a.pkg} only reached ${now}, not ${a.version} — something that depends on it holds it back`);
  } else if (a.pm.go) {
    const cmd = `go get "${a.pkg}@${goVersionSpec(a.version)}" && go mod tidy`;
    console.log(`→ ${cmd}`);
    const inst = run(cmd);
    if (inst.code !== 0) { console.error(inst.out.slice(-3000)); die("install failed"); }
  } else if (a.pm.py) {
    const cmd = pyInstallCmd(a.pkg, a.version);
    console.log(`→ ${cmd}`);
    const inst = run(cmd);
    if (inst.code !== 0) { console.error(inst.out.slice(-3000)); die("install failed"); }
    pyRecordRequirement(a.pkg, pyCurrentVersion(a.pkg) || a.version);
  } else
  for (const dir of targets) {
    for (;;) {
      // A devDependency must stay one: a bare `yarn add` writes a second, runtime
      // entry, which then ships to every consumer of the package.
      let dev = false;
      try { const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); dev = !!(pj.devDependencies && pj.devDependencies[a.pkg]) && !(pj.dependencies && pj.dependencies[a.pkg]); } catch { /* no package.json */ }
      const cmd = (dir === "." ? a.pm.install : a.pm.install.replace(/ -w$/, "")) + (dev ? " -D" : "");
      console.log(`→ ${cmd} ${specs.join(" ")}${dir === "." ? "" : ` (in ${dir})`}`);
      const inst = run(`${cmd} ${specs.map((x) => `"${x}"`).join(" ")}`, { cwd: dir });
      if (inst.code === 0) break;
      // Peer conflict: bump the blocking companion alongside the target and retry.
      const m = inst.out.match(/Conflicting peer dependency: (@?[\w./-]+)@(\d+)/);
      const okName = m && /^(@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i.test(m[1]);
      const companion = okName ? `${m[1]}@^${m[2]}` : null;
      if (!companion || specs.includes(companion)) {
        console.error(inst.out.slice(-3000));
        die(`install failed${dir === "." ? "" : ` in ${dir}`}`);
      }
      console.log(`→ peer conflict with ${m[1]}; retrying with companion ${companion}`);
      specs.push(companion);
    }
  }
  if (run("git status --porcelain").out.trim() === "") die(`installing ${a.pkg}@${a.version} changed nothing — already at that version?`);
  const newVersion = versionNow() || a.version;

  const result = fixLoop({ test: a.test, agent: a.agent, maxIters: a.maxIters, prompt: (out) => `The dependency "${a.pkg}" in this repository was just upgraded from ${oldVersion} to ${newVersion}.
The test command \`${a.test}\` now fails with the output below.

Fix this repository's source code so it works with ${a.pkg}@${newVersion}.
Rules:
- Do NOT downgrade, pin, or remove ${a.pkg}. Adapt the calling code instead.
- Do NOT weaken, skip, or delete tests to make them pass; change them only where they exercise a genuinely removed/renamed API.
- Consult ${a.pkg}'s changelog or release notes for the breaking changes if useful.
- Keep the diff minimal.

Failing test output:
${out.slice(-8000)}` });
  if (!result.ok) {
    console.error(result.out.slice(-4000));
    writeBlockedReport({ pkg: a.pkg, from: oldVersion, to: newVersion, gate: a.test, iters: a.maxIters, output: result.out, branch: a.branch ? branch : null });
    console.error(`\nbumpwright: tests still failing after ${a.maxIters} fix attempts.`);
    console.error(a.branch ? `Branch ${branch} left in place for manual work.` : "Changes left in working tree.");
    process.exit(1);
  }

  console.log("✓ tests passing");
  run("git add -A");
  const note = process.env.BUMPWRIGHT_NOTE ? `${process.env.BUMPWRIGHT_NOTE}\n\n` : "";
  const msg = `Upgrade ${a.pkg} ${oldVersion} -> ${newVersion} and migrate breaking changes\n\n${note}Automated by bumpwright.`;
  if (commit(msg).code !== 0) die("git commit failed");
  console.log(`✓ committed upgrade of ${a.pkg} to ${newVersion}`);

  if (a.pr) {
    if (run(`git push -u origin "${branch}"`).code !== 0) die("git push failed");
    const pr = run(`gh pr create --fill`, { stdio: ["ignore", "inherit", "inherit"], encoding: undefined });
    if (pr.code !== 0) die("gh pr create failed");
  } else if (a.branch) {
    console.log(`Review with: git diff main...${branch}`);
  }
}

main();
