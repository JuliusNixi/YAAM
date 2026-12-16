// Prefer the dedicated test environment when available. A prerelease system
// Python can lack binary wheels for the application's audio dependencies.
// Otherwise use the same virtual environment as the app, never a bare Python
// chosen independently of src/main/engine.js.
const { spawnSync } = require("child_process");
const fs = require("node:fs");
const path = require("path");
const { resolvePython } = require("../src/main/engine");

const testPython = path.join(__dirname, '..', 'engine', '.venv-tests',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const python = fs.existsSync(testPython) ? testPython : resolvePython();
if (!python) {
  console.error("Python 3 was not found.");
  process.exit(1);
}
// PyMuPDF's SWIG extension emits these three type-metadata warnings on import
// (and sometimes at shutdown). Keep all other warnings visible. Explicit -W
// options disable unittest's default warning policy, so preserve it unless the
// caller supplied PYTHONWARNINGS.
const warningArgs = process.env.PYTHONWARNINGS ? [] : ["-W", "default"];
for (const type of ["SwigPyPacked", "SwigPyObject", "swigvarlink"]) {
  warningArgs.push("-W", `ignore:builtin type ${type} has no __module__ attribute:DeprecationWarning`);
}
const liveAudit = process.argv.includes('--antigravity-slash-live');
const suiteArgs = liveAudit
  ? ['-v', 'tests.test_antigravity_slash.AntigravitySlashLiveTests']
  : ['discover', '-s', 'tests', '-p', 'test_*.py'];
const env = { ...process.env };
if (liveAudit) env.YAAM_RUN_ANTIGRAVITY_SLASH_LIVE = '1';
const result = spawnSync(python, ["-B", ...warningArgs, "-m", "unittest", ...suiteArgs], {
  env,
  cwd: path.join(__dirname, ".."), stdio: "inherit",
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
