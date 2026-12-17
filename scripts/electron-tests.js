#!/usr/bin/env node
// Runs the Electron harnesses in tests/ one after another and prints a summary.
// Usage: node scripts/electron-tests.js [harness ...]   (default: every tests/*.electron.cjs)
// Each harness is self-contained (its own profile and scratch folder); build the
// CSS first, as the test:* npm scripts do.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const electron = require("electron");

const root = path.resolve(__dirname, "..");
const suffix = ".electron.cjs";
const names = process.argv.length > 2 ? process.argv.slice(2)
  : fs.readdirSync(path.join(root, "tests")).filter(name => name.endsWith(suffix)).map(name => name.slice(0, -suffix.length)).sort();
const failed = [];
for (const name of names) {
  const started = Date.now();
  const result = spawnSync(electron, [path.join("tests", name + suffix)], { cwd: root, stdio: "inherit", timeout: 15 * 60 * 1000 });
  const ok = result.status === 0;
  if (!ok) failed.push(name);
  console.log(`${ok ? "ok" : "not ok"} ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}
console.log(`${names.length - failed.length}/${names.length} Electron harnesses passed` + (failed.length ? `; failed: ${failed.join(", ")}` : ""));
process.exit(failed.length ? 1 : 0);
