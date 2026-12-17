const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const engine = require("../src/main/engine");

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-run-schedule-"));
  fs.mkdirSync(path.join(root, "YAAM-data", "workflow", "runs"), { recursive: true });
  return root;
}

function record(root, id, data) {
  fs.writeFileSync(
    path.join(root, "YAAM-data", "workflow", "runs", `${id}.json`),
    `${JSON.stringify({ id, ...data }, null, 2)}\n`
  );
}

test("the engine command carries the start time only when one was chosen", () => {
  const base = ["-m", "engine", "run", "--project", "/p", "--run-id", "Run1"];
  assert.deepEqual(engine.workflowRunArgs("/p", "Run1", "#abcdef", ""), [...base, "--color", "#abcdef"]);
  assert.deepEqual(engine.workflowRunArgs("/p", "Run1", undefined, undefined), base);
  assert.deepEqual(
    engine.workflowRunArgs("/p", "Run1", "#abcdef", "2026-09-22T15:00:00Z"),
    [...base, "--color", "#abcdef", "--start-at", "2026-09-22T15:00:00Z"]
  );
});

test("start times pass through as ISO 8601 text and anything else is refused before spawning", () => {
  assert.equal(engine.normalizeStartAt(undefined), "");
  assert.equal(engine.normalizeStartAt(null), "");
  assert.equal(engine.normalizeStartAt(""), "");
  assert.equal(engine.normalizeStartAt(" 2026-09-22T15:00:00Z "), "2026-09-22T15:00:00Z");
  assert.equal(engine.normalizeStartAt("2026-09-22T15:00:00.250+02:00"), "2026-09-22T15:00:00.250+02:00");
  for (const bad of ["tomorrow", "2026-09-22", "2026-13-40T15:00:00Z", "2026-09-22T15:00:00", "2026-09-22T15:00Z", 12, {}, []]) {
    assert.equal(engine.normalizeStartAt(bad), null, String(bad));
  }
  assert.deepEqual(engine.spawnWorkflow("/p", "Run1", "#abcdef", "tomorrow"), {
    ok: false,
    errorKey: "Choose a valid start time.",
  });
});

test("scheduled records list their start time, survive Clean and become errors once their process is gone", () => {
  const root = project();
  const probe = spawnSync(process.execPath, ["-e", "0"]);
  assert.equal(probe.status, 0);
  record(root, "Alive", { status: "scheduled", pid: process.pid, color: "#112233", start_at: "2030-01-01T00:00:00Z", agents: {} });
  record(root, "Ghost", { status: "scheduled", pid: probe.pid, color: "#445566", start_at: "2030-01-01T00:00:00Z" });
  record(root, "Active", { status: "running", pid: process.pid, color: "#778899", node: "Text" });
  record(root, "Done", { status: "ok", pid: probe.pid, color: "#aabbcc" });
  const oldRuns = path.join(root, "YAAM-data", "runs");
  fs.mkdirSync(oldRuns);
  const oldRecord = JSON.stringify({ id: "Old", status: "ok" });
  fs.writeFileSync(path.join(oldRuns, "Old.json"), oldRecord);
  const byId = Object.fromEntries(engine.listRuns(root).runs.map((run) => [run.id, run]));
  assert.equal(byId.Old, undefined);
  assert.equal(byId.Alive.status, "scheduled");
  assert.equal(byId.Alive.start_at, "2030-01-01T00:00:00Z");
  assert.equal(byId.Ghost.status, "error");
  assert.equal(byId.Ghost.error, "Process ended unexpectedly.");
  assert.equal(byId.Ghost.start_at, "2030-01-01T00:00:00Z");
  assert.equal(byId.Done.start_at, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "YAAM-data", "workflow", "runs", "Ghost.json"), "utf8")).status, "error");
  assert.deepEqual(engine.clearFinishedRuns(root), { ok: true, removed: 2 });
  assert.deepEqual(fs.readdirSync(path.join(root, "YAAM-data", "workflow", "runs")).sort(), ["Active.json", "Alive.json"]);
  assert.equal(fs.readFileSync(path.join(oldRuns, "Old.json"), "utf8"), oldRecord);
  fs.rmSync(root, { recursive: true, force: true });
});
