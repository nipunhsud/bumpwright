// Version comparison shared by the CLI and the hard rules. Zero dependencies.
"use strict";

function vtuple(v) { return String(v).replace(/^v/, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0); }

// True when `fix` is lower than `cur` ("is applying fix a downgrade from cur?").
function isDowngrade(fix, cur) {
  const [a, b] = [vtuple(fix), vtuple(cur)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); }
  return false;
}

// Lowest version a declared range allows ("^3.26.3" -> "3.26.3"); null for "*", "workspace:*", git URLs.
function rangeFloor(range) { return (String(range).match(/\d+(\.\d+)*/) || [])[0] || null; }

module.exports = { isDowngrade, rangeFloor };
