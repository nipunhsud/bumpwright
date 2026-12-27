// Hard rules for what an upgrade may write into package.json manifests.
// They are code, not prompt text: a green gate never ships a commit that breaks one.
//
//   NO_DOWNGRADE   a declared version never moves backwards (rollup ^3.26.3 must not
//                  become ^2.80.0 because the advisory's fix is 2.80.0 on the 2.x line)
//   DEV_STAYS_DEV  a devDependency never becomes a runtime dependency (yarn v1 `add`
//                  without -D adds a second, runtime entry that ships to consumers)
"use strict";
const fs = require("fs");
const path = require("path");
const { isDowngrade, rangeFloor } = require("../version");

const RULES = { NO_DOWNGRADE: "NO_DOWNGRADE", DEV_STAYS_DEV: "DEV_STAYS_DEV" };

// NO_DOWNGRADE, checked before installing into a workspace: the reason to skip it, or null.
function downgradeSkipReason(pkg, declaredRange, targetVersion) {
  const floor = declaredRange && rangeFloor(declaredRange);
  if (!floor || !/^\d/.test(String(targetVersion)) || !isDowngrade(targetVersion, floor)) return null;
  return `${RULES.NO_DOWNGRADE}: declares ${pkg} ${declaredRange}, newer than ${targetVersion} — its own release line has its own patched version`;
}

// Every manifest's declared deps under `root`: "file\tname" -> { dev, range }.
function snapshotManifests(root = ".") {
  const out = new Map();
  const read = (f) => {
    let pj; try { pj = JSON.parse(fs.readFileSync(f, "utf8")); } catch { return; }
    for (const [sec, dev] of [["dependencies", false], ["optionalDependencies", false], ["devDependencies", true]])
      for (const [name, range] of Object.entries(pj[sec] || {})) {
        const k = `${path.relative(root, f)}\t${name}`, e = out.get(k);
        out.set(k, { dev: e ? e.dev && dev : dev, range: e && !e.dev ? e.range : range });
      }
  };
  read(path.join(root, "package.json"));
  (function walk(d, depth) {
    if (depth > 4) return;
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const sub = path.join(d, e.name);
      read(path.join(sub, "package.json"));
      walk(sub, depth + 1);
    }
  })(root, 1);
  return out;
}

// Both rules, checked before committing, whatever made the change (install, companion bump, agent).
function manifestViolations(before, root = ".") {
  const out = [];
  for (const [k, now] of snapshotManifests(root)) {
    const was = before.get(k);
    if (!was) continue;
    const [file, name] = k.split("\t");
    const a = rangeFloor(was.range), b = rangeFloor(now.range);
    if (a && b && isDowngrade(b, a)) out.push(`${RULES.NO_DOWNGRADE}: ${file}: ${name} ${was.range} -> ${now.range}`);
    if (was.dev && !now.dev) out.push(`${RULES.DEV_STAYS_DEV}: ${file}: ${name} moved from devDependencies into runtime dependencies`);
  }
  return out;
}

module.exports = { RULES, downgradeSkipReason, snapshotManifests, manifestViolations };
