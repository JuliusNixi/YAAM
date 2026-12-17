const test = require("node:test");
const assert = require("node:assert/strict");
const { createAppProcesses, settleCleanup, OWNER_ENV } = require("../src/main/app-processes");

function simulation(initial) {
  let rows = initial;
  const signals = [], commands = [], env = {};
  const owner = "test-owner";
  const api = createAppProcesses({ pid: 100, platform: "darwin", token: owner, env,
    command: async (file, args, options) => {
      commands.push({ file, args, options });
      return { stdout: rows.map(row => `${row.pid} ${row.parent} ${row.group || row.pid} S Sat Nov 14 12:00:${row.second || '00'} 2026 node${row.owned ? ` ${OWNER_ENV}=${owner}` : ''}`).join('\n') };
    },
    kill: (pid, signal) => { signals.push([pid, signal]); rows = rows.filter(row => row.pid !== pid); },
  });
  return { api, signals, commands, env, set rows(value) { rows = value; }, get rows() { return rows; } };
}

test("quitting kills descendants and marked orphans, preserves the app and unrelated processes", async () => {
  const sim = simulation([{ pid: 100, parent: 10 }, { pid: 101, parent: 100, group: 10 },
    { pid: 102, parent: 1, owned: true }, { pid: 103, parent: 102 }, { pid: 200, parent: 1 }]);
  await sim.api.stop();
  assert.deepEqual(sim.rows.map(row => row.pid), [100, 200]);
  assert.ok(sim.signals.every(([pid]) => pid > 0 && pid !== 100), "no group or self kill");
  assert.equal(sim.env[OWNER_ENV], sim.api.token);
  assert.ok(sim.commands.every(call => !(OWNER_ENV in call.options.env)));
});

test("capture retains an unmarked detached child orphaned during graceful shutdown", async () => {
  const sim = simulation([{ pid: 100, parent: 10 }, { pid: 101, parent: 100 }]);
  await sim.api.capture();
  sim.rows = [{ pid: 100, parent: 10 }, { pid: 101, parent: 1 }];
  await sim.api.stop();
  assert.deepEqual(sim.signals, [[101, "SIGTERM"]]);
});

test("a reused PID is not killed after capture", async () => {
  const sim = simulation([{ pid: 100, parent: 10 }, { pid: 101, parent: 100 }]);
  await sim.api.capture();
  sim.rows = [{ pid: 100, parent: 10 }, { pid: 101, parent: 1, second: '01' }];
  await sim.api.stop();
  assert.deepEqual(sim.signals, []);
});

test("each app launch replaces an inherited ownership marker without background polling", () => {
  const env = { [OWNER_ENV]: "another-instance" };
  const api = createAppProcesses({ env, command: () => { throw new Error("must not inspect on startup"); } });
  assert.notEqual(api.token, "another-instance");
  assert.equal(env[OWNER_ENV], api.token);
});

test("an invalid inventory fails closed", async () => {
  const sim = simulation([]);
  await assert.rejects(sim.api.stop(), /application is missing/);
  assert.deepEqual(sim.signals, []);
});

test("bounded cleanup tolerates rejection and a stalled provider", async () => {
  let stopped = false;
  assert.equal(await settleCleanup([() => { throw new Error("failed"); },
    () => new Promise(() => {}), () => { stopped = true; }], 20), null);
  assert.equal(stopped, true);
});

test("Windows inventories children then taskkills only their trees, never the app", async () => {
  let rows = [{ ProcessId: 100, ParentProcessId: 1, CreationDate: 'app' },
    { ProcessId: 101, ParentProcessId: 100, CreationDate: 'child' },
    { ProcessId: 200, ParentProcessId: 1, CreationDate: 'foreign' }];
  const killed = [];
  const api = createAppProcesses({ pid: 100, platform: 'win32', env: {}, command: async (file, args) => {
    if (file === 'taskkill') { killed.push(args); rows = rows.filter(row => row.ProcessId !== Number(args[1])); }
    return { stdout: JSON.stringify(rows) };
  } });
  await api.capture();
  await api.stop();
  assert.deepEqual(killed, [['/PID', '101', '/T', '/F']]);
});
