const assert = require("node:assert/strict");
const { test } = require("node:test");
const { terminateTree } = require("../src/main/chat-process-tree");

const row = (pid, parent, group = pid, started = `start-${pid}`, state = "S") => ({ pid, parent, group, started, state });
const denied = (code = "EPERM") => Object.assign(new Error(`kill ${code}`), { code });

function simulation(initial, signal) {
  let time = 0;
  let entries = initial;
  let inspected = 0;
  const signals = [];
  const child = { pid: 100, exitCode: null, signalCode: null };
  const sim = {
    child, signals,
    get entries() { return entries; },
    set entries(value) { entries = value; },
    get time() { return time; },
    get inspected() { return inspected; },
    remove(pid) { entries = entries.filter((entry) => entry.pid !== pid); },
  };
  sim.deps = {
    platform: "darwin", killWaitMs: 90,
    now: () => time,
    delay: async (ms) => { time += ms; },
    processTable: async () => { inspected += 1; return entries.map((entry) => ({ ...entry })); },
    kill: (pid, name) => { signals.push([pid, name]); signal?.(sim, pid, name); },
  };
  return sim;
}

test("group EPERM falls back to individual PIDs and does not skip other groups", async () => {
  const sim = simulation([row(100, 1), row(101, 100, 100), row(102, 100)], (state, pid) => {
    if (pid < 0) throw denied();
    state.remove(pid);
  });
  await terminateTree(sim.child, 30, sim.deps);
  assert.ok(sim.signals.some(([pid]) => pid === -102));
  assert.ok(sim.signals.some(([pid]) => pid === 100));
  assert.ok(sim.signals.some(([pid]) => pid === 101));
  assert.ok(sim.signals.some(([pid]) => pid === 102));
  assert.equal(sim.entries.length, 0);
});

test("EPERM from a process that exits in the signal race is recovered", async () => {
  const sim = simulation([row(100, 1)], (state, pid) => {
    if (pid < 0) throw denied();
    state.remove(pid);
    throw denied();
  });
  await terminateTree(sim.child, 30, sim.deps);
  assert.equal(sim.entries.length, 0);
});

test("persistent EPERM is bounded and names the actual survivors while other children stop", async () => {
  const sim = simulation([row(100, 1), row(101, 100)], (state, pid) => {
    if (Math.abs(pid) === 100) throw denied();
    state.remove(Math.abs(pid));
  });
  await assert.rejects(terminateTree(sim.child, 30, sim.deps), (error) => {
    assert.equal(error.code, "CHAT_STOP_TIMEOUT");
    assert.deepEqual(error.survivors, [{ pid: 100, code: "EPERM" }]);
    assert.match(error.message, /PID 100 \(EPERM\)/);
    return true;
  });
  assert.equal(sim.time, 120);
  assert.ok(sim.signals.some(([pid, signal]) => pid === 100 && signal === "SIGKILL"));
  assert.equal(sim.entries.length, 1);
});

test("ESRCH races succeed once the process table confirms the target is absent", async () => {
  const sim = simulation([row(100, 1)], (state, pid) => {
    state.remove(Math.abs(pid));
    throw denied("ESRCH");
  });
  await terminateTree(sim.child, 30, sim.deps);
  assert.deepEqual(sim.signals, [[-100, "SIGTERM"]]);
});

test("never signals a stale PID or its recycled group after a group exit", async () => {
  const sim = simulation([row(100, 1), row(101, 100)], (state, pid) => {
    if (pid === -100) state.entries = [row(100, 1, 100, "unrelated-new-start"), row(101, 1)];
    if (pid === -101) state.remove(101);
  });
  await terminateTree(sim.child, 30, sim.deps);
  assert.equal(sim.signals.filter(([pid]) => Math.abs(pid) === 100).length, 1);
  assert.ok(sim.entries.some((entry) => entry.pid === 100 && entry.started === "unrelated-new-start"));
});

test("does not signal a remembered descendant after its PID is recycled", async () => {
  const sim = simulation([row(100, 1), row(101, 100)], (state, pid) => {
    if (pid === -100) {
      state.entries = [row(101, 1, 101, "another-process")];
    }
  });
  await terminateTree(sim.child, 30, sim.deps);
  assert.deepEqual(sim.signals, [[-100, "SIGTERM"]]);
});

test("retry retains a detached descendant after root exit and reparenting", async () => {
  let allowStop = false;
  const sim = simulation([row(100, 1), row(101, 100)], (state, pid) => {
    if (Math.abs(pid) === 100) {
      state.remove(100);
      state.child.exitCode = 0;
      state.entries = state.entries.map((entry) => ({ ...entry, parent: 1 }));
    } else if (!allowStop) throw denied();
    else state.remove(Math.abs(pid));
  });
  await assert.rejects(terminateTree(sim.child, 30, sim.deps), { code: "CHAT_STOP_TIMEOUT" });
  assert.deepEqual(sim.entries.map((entry) => entry.pid), [101]);
  allowStop = true;
  await terminateTree(sim.child, 30, sim.deps);
  assert.equal(sim.entries.length, 0);
});

test("inventory failures are explicit and cannot turn into an endless wait", async () => {
  const sim = simulation([row(100, 1)]);
  sim.deps.processTable = async () => { throw Object.assign(new Error("ps denied"), { code: "EACCES" }); };
  await assert.rejects(terminateTree(sim.child, 30, sim.deps), (error) => {
    assert.equal(error.code, "CHAT_PROCESS_INSPECTION_FAILED");
    assert.match(error.message, /EACCES.*ps denied/);
    return true;
  });
  assert.deepEqual(sim.signals, []);
});

test("zombies and an already exited root do not receive signals", async () => {
  const sim = simulation([row(100, 1, 100, "start-100", "Z")]);
  await terminateTree(sim.child, 30, sim.deps);
  assert.deepEqual(sim.signals, []);
  sim.child.exitCode = 0;
  sim.entries = [row(100, 1, 100, "reused")];
  await terminateTree(sim.child, 30, sim.deps);
  assert.deepEqual(sim.signals, []);
});

test("Windows uses bounded taskkill with the process tree flag", async () => {
  const calls = [];
  await terminateTree({ pid: 100, exitCode: null, signalCode: null }, 30, {
    platform: "win32", killWaitMs: 90,
    execFile: async (...args) => { calls.push(args); },
  });
  assert.deepEqual(calls, [["taskkill", ["/PID", "100", "/T", "/F"], { windowsHide: true, timeout: 120 }]]);
});


test("first inspection after root exit still stops observed children and group members", async () => {
  const sim = simulation([row(101, 100), row(102, 1, 100)], (state, pid) => {
    if (pid < 0) state.entries = state.entries.filter((entry) => entry.group !== -pid);
    else state.remove(pid);
  });
  sim.child.exitCode = 0;
  await terminateTree(sim.child, 30, sim.deps);
  assert.equal(sim.entries.length, 0);
  assert.ok(!sim.signals.some(([pid]) => pid === 100));
  assert.ok(sim.signals.some(([pid]) => pid === -101));
  assert.ok(sim.signals.some(([pid]) => pid === -100));
});

test("first inspection does not adopt children of an unrelated reused root PID", async () => {
  const sim = simulation([row(100, 1, 100, "unrelated"), row(101, 100)]);
  sim.child.exitCode = 0;
  await terminateTree(sim.child, 30, sim.deps);
  assert.deepEqual(sim.signals, []);
});

test("a hung process inventory is bounded even when its promise never settles", async () => {
  const child = { pid: 100, exitCode: null, signalCode: null };
  await assert.rejects(terminateTree(child, 0, {
    platform: "darwin", killWaitMs: 5,
    processTable: () => new Promise(() => {}),
  }), (error) => {
    assert.equal(error.code, "CHAT_PROCESS_INSPECTION_FAILED");
    assert.match(error.message, /ETIMEDOUT/);
    return true;
  });
});
