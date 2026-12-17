const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const { registerChatTerminals } = require("../src/main/chat-terminals");
const { ENGINE_CWD } = require("../src/main/paths");
const { resolvePythonAsync } = require("../src/main/engine");
const { chatsDir } = require("../src/shared/project-layout");

const win = process.platform === "win32";
const userChat = "chat-pty", otherChat = "chat-other";
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "yaam-terminal-")));
  const projectPage = path.join(root, "project.html");
  const frame = { url: pathToFileURL(projectPage).href };
  const notices = [], workers = [], exits = [];
  for (const id of [userChat, otherChat]) {
    const folder = path.join(chatsDir(root), id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, id + ".json"), JSON.stringify({ id, messages: [] }));
  }
  const sender = { mainFrame: frame, isDestroyed: () => false, send(name, data) {
    assert.equal(name, "chat:terminal-changed");
    notices.push(data);
  } };
  const origin = { senderFrame: frame, sender };
  let handle, current = root;
  const adapter = registerChatTerminals({
    ipcMain: { handle(name, fn) { assert.equal(name, "chat:terminal"); handle = fn; } },
    projectPage, getRoot: () => current, pages: () => [sender],
    spawn: async () => {
      const env = { ...process.env, HOME: root, USERPROFILE: root, ZDOTDIR: root, YAAM_TEST_PRIVATE: "hidden" };
      if (!win) env.SHELL = "/bin/sh";
      const child = spawn(await resolvePythonAsync(), ["-B", "-u", "-m", "engine.pty_service"],
        { cwd: ENGINE_CWD, windowsHide: true, env, stdio: ["pipe", "pipe", "inherit"] });
      workers.push(child);
      exits.push(once(child, "close"));
      return child;
    },
  });
  t.after(async () => {
    await adapter.close();
    await Promise.all(exits);
    await fs.rm(root, { force: true, recursive: true, maxRetries: 4 });
  });
  const user = (op, fields = {}, id = userChat, event = origin) => handle(event, id, op, fields);
  const model = (op, fields = {}, id = userChat, project = root) =>
    adapter.managed({ actor_project_root: project, actor_chat_id: id, op, fields }, project);
  return { adapter, root, frame, origin, model, notices, workers, user, leave: () => { current = null; } };
}

async function untilOutput(model, target, pattern, after = 0) {
  const events = [];
  for (let reads = 0; reads < 100; reads++) {
    const result = await model("read_terminal", { ...target, after, wait_ms: 500 });
    assert.ok(result.ok, result.error);
    events.push(...result.events);
    after = result.cursor;
    const output = events.filter(e => e.kind === "output").map(e => e.data).join("");
    if (pattern.test(output)) return { ...result, events, output };
    if (!result.terminal.running || reads >= 12 && !result.hasMore) break;
  }
  assert.fail("Missing output " + pattern + " " + JSON.stringify(events).slice(-600));
}

test("untrusted frames, forged project, injected fields and idle chats start no worker", async t => {
  const { user, origin, frame, model, workers, leave } = await fixture(t);
  assert.deepEqual(await user("list_terminals"), { ok: true, terminals: [] });
  const foreign = { ...origin, senderFrame: { ...frame } };
  assert.equal((await user("create_terminal", {}, userChat, foreign)).ok, false);
  assert.equal((await user("rename_terminal", { terminal_id: "term-" + "0".repeat(24), title: "Test" }, userChat, foreign)).ok, false);
  assert.equal((await user("create_terminal", {}, userChat, { ...origin, sender: { ...origin.sender } })).ok, false);
  assert.equal((await user("probe")).ok, false);
  assert.equal((await user("release")).ok, false);
  assert.equal((await user("create_terminal", { cwd: ".." })).ok, false);
  assert.equal((await user("create_terminal", {}, "../x")).ok, false);
  assert.equal((await user("write_terminal", { text: "a", version: "1" })).ok, false);
  assert.equal((await model("resize")).ok, false);
  assert.equal((await model("rename_terminal", { terminal_id: "term-" + "0".repeat(24), title: "Test" })).ok, false);
  assert.equal((await user("create_terminal", { prefix: "Forged" })).ok, false);
  assert.equal((await model("create_terminal", {}, userChat, "elsewhere")).ok, false);
  leave();
  assert.equal((await user("shells")).ok, false);
  assert.equal(workers.length, 0);
});

test("names follow the PTY across UI, MCP, stop and reload and are unique within each chat", { timeout: 30000 }, async t => {
  const { user, model, notices, adapter, root } = await fixture(t);
  const shell = win ? "cmd" : "sh";
  const a = await user("create_terminal", { shell });
  const b = await model("create_terminal", { shell });
  assert.equal(a.terminal.title, "Terminal 1");
  assert.equal(b.terminal.title, "Terminal 2");
  const first = { terminal_id: a.terminal.id }, second = { terminal_id: b.terminal.id };
  const rename = (target, title, chat) => user("rename_terminal", { ...target, title }, chat);
  const find = async (title, chat) => {
    const listing = await model("list_terminals", { title }, chat);
    assert.ok(listing.ok, listing.error);
    return listing.terminals.map(item => item.id);
  };
  const competing = await Promise.all([rename(first, " Demo   YAAM "), rename(second, "demo yaam")]);
  assert.equal(competing.filter(r => r.ok).length, 1);
  assert.match(competing.find(r => !r.ok).error, /already has this name/);
  const winner = competing[0].ok ? first : second, other = competing[0].ok ? second : first;
  assert.deepEqual(await find("DEMO yaam"), [winner.terminal_id]);
  assert.ok((await rename(winner, "Demo YAAM")).ok);
  assert.ok(notices.some(e => e.terminalId === winner.terminal_id && e.terminal?.running && e.terminal.title === "Demo YAAM"));
  assert.equal((await rename(winner, "Other", otherChat)).ok, false);
  assert.equal((await rename(winner, " ")).ok, false);
  assert.equal((await model("create_terminal", { shell, title: "DEMO YAAM" })).ok, false);
  assert.equal((await user("list_terminals")).terminals.length, 2);
  const separate = await user("create_terminal", { shell, title: "Demo YAAM" }, otherChat);
  assert.deepEqual(await find("Demo YAAM", otherChat), [separate.terminal.id]);
  if (!win) {
    // Renaming alone is not output. A model waiting at the current cursor
    // should stay attached to the same job until more input/output arrives.
    await user("write_terminal", { ...winner, text: "printf 'WAIT_%d\\n' 472; read -r line\r" });
    const paused = await untilOutput(model, winner, /WAIT_472/);
    const pending = model("read_terminal", { ...winner, after: paused.cursor, wait_ms: 3000 });
    assert.ok((await rename(winner, "Demo Yaam")).ok);
    await user("write_terminal", { ...winner, text: "continue\r" });
    assert.ok((await pending).events.length);
    assert.ok((await rename(winner, "Demo YAAM")).ok);
  }
  assert.ok((await user("write_terminal", { ...winner, text: "echo RENAMED_472\r" })).ok);
  await untilOutput(model, winner, /RENAMED_472.*RENAMED_472/s);
  await adapter.close(root, [userChat]);
  const before = await user("read_terminal", winner);
  assert.equal(before.terminal.title, "Demo YAAM");
  assert.equal(before.terminal.running, false);
  assert.equal((await rename(other, "DEMO YAAM")).ok, false);
  const stopped = await rename(winner, "Server locale");
  assert.equal(stopped.terminal.running, false);
  assert.equal(stopped.terminal.last, before.cursor);
  assert.deepEqual(adapter.conversations(), [otherChat]);
  assert.deepEqual(await find("Demo YAAM"), []);
  await adapter.close();
  assert.deepEqual(await find("Server locale"), [winner.terminal_id]);
  assert.deepEqual((await model("read_terminal", winner)).events, before.events);
  const restarted = await model("restart_terminal", winner);
  assert.equal(restarted.terminal.title, "Server locale");
  assert.equal(restarted.terminal.id, winner.terminal_id);
  assert.ok(restarted.terminal.running);
});

test("the shell picker retires the idle worker and each installed shell starts on demand",
  { timeout: 30000 }, async t => {
    const { user, model, workers, adapter } = await fixture(t);
    const listing = await user("shells");
    assert.ok(listing.ok, listing.error);
    assert.equal(listing.shells[0].id, listing.default);
    assert.equal(workers.length, 1);
    const first = workers[0];
    if (first.exitCode === null) await once(first, "close");
    assert.equal(first.exitCode, 0);
    assert.deepEqual(adapter.conversations(), []);
    const ids = listing.shells.map(shell => shell.id);
    if (win) assert.ok(ids.includes("cmd") && ids.includes("powershell"));
    for (const shell of ids.filter(id => ["cmd", "powershell", "pwsh", "zsh", "bash", "sh"].includes(id))) {
      const made = await user("create_terminal", { shell });
      assert.ok(made.ok, made.error);
      assert.equal(made.terminal.shell, shell);
      const target = { terminal_id: made.terminal.id };
      const text = shell === "cmd" ? "set /a 46200+79\r" : win ? "Write-Output (46200+79)\r" : "echo $((46200+79))\r";
      assert.ok((await user("write_terminal", { ...target, text })).ok);
      await untilOutput(model, target, /46279/);
      assert.ok((await user("close_terminal", target)).ok);
    }
    assert.equal(workers.length, 2);
  });

test("one real PTY worker shares keyboard, model, cursors and independent chat lifetimes", { timeout: 30000 }, async t => {
  const { user, model, root, adapter, notices, workers } = await fixture(t);
  const choices = await model("list_terminals");
  assert.ok(choices.ok, choices.error);
  assert.deepEqual(choices.terminals, []);
  assert.ok(choices.shells.some(item => item.id === choices.default));
  assert.equal((await model("create_terminal", { shell: "missing" })).ok, false);
  const made = await model("create_terminal", { title: "Test", entry: "stable-entry" });
  assert.ok(made.ok, made.error);
  const target = { terminal_id: made.terminal.id };
  assert.equal(made.terminal.shell, choices.default);
  assert.equal(made.terminal.entry, "stable-entry");
  assert.equal(made.terminal.cwd, path.join(chatsDir(root), userChat, "output"));
  assert.equal((await user("read_terminal", target, otherChat)).ok, false);
  assert.equal((await model("write_terminal", { ...target, text: "echo unverified\r" })).ok, false);
  assert.ok((await user("resize", { ...target, cols: 99, rows: 22 })).ok);
  const probe = await model("probe", target);
  assert.equal(probe.cwd, made.terminal.cwd);
  const send = (text, { version, cwd }) => model("write_terminal", { ...target, text, version, cwd });
  const payload = win ? "echo SHARED_321\r" : "printf 'SHARED_%s\\n' 321; stty size; echo env=$YAAM_TEST_PRIVATE\r";
  const written = await send(payload, probe);
  assert.ok(written.ok, written.error);
  const first = await untilOutput(model, target, win ? /SHARED_321.*SHARED_321/s : /SHARED_321.*22 99.*env=\r?\n/s, written.cursor);
  assert.doesNotMatch(first.output, /hidden/);
  const stale = await model("probe", target);
  const reading = model("read_terminal", { ...target, after: first.cursor, wait_ms: 5000 });
  assert.ok((await user("write_terminal", { ...target, text: "echo KEYBOARD_OK\r" })).ok);
  assert.ok((await reading).events.length);
  assert.equal((await send("echo obsolete\r", stale)).ok, false);
  const second = await untilOutput(model, target, /KEYBOARD_OK.*KEYBOARD_OK/s, first.cursor);
  assert.ok(second.events.some(e => e.kind === "user" && e.data === ""));
  const tail = await user("read_terminal", target);
  assert.ok(tail.events.some(e => e.kind === "model" && e.data === payload));
  assert.ok(notices.every(e => !e.events && !e.data && !e.text));
  const other = await user("create_terminal", {}, otherChat);
  assert.ok(other.ok, other.error);
  assert.equal(workers.length, 1);
  assert.deepEqual(adapter.conversations().sort(), [otherChat, userChat].sort());
  await adapter.close(root, [userChat]);
  assert.deepEqual(adapter.conversations(), [otherChat]);
  assert.equal((await user("read_terminal", target)).terminal.running, false);
  assert.equal((await user("list_terminals", {}, otherChat)).terminals[0].running, true);
  await adapter.close();
  assert.deepEqual(adapter.conversations(), []);
  const restored = await model("list_terminals");
  assert.equal(restored.terminals[0].running, false);
  assert.equal(workers.length, 2);
  assert.ok((await user("read_terminal", target)).events.some(e => e.kind === "exit"));
  const again = await model("restart_terminal", target);
  assert.equal(again.terminal.id, target.terminal_id);
  assert.equal(again.terminal.running, true);
  assert.equal((await user("restart_terminal", target)).ok, false);
  assert.equal((await user("read_terminal", target)).events.filter(e => e.kind === "model").length, 1);
});

test("losing the desktop closes and records every shell even when notifications have no reader",
  { timeout: 20000 }, async t => {
    const { user, workers } = await fixture(t);
    const ids = [];
    for (const chat of [userChat, otherChat, userChat]) {
      const made = await user("create_terminal", { shell: win ? "cmd" : "sh" }, chat);
      assert.ok(made.ok, made.error);
      ids.push([chat, made.terminal.id]);
    }
    const closed = once(workers[0], "close");
    workers[0].stdout.destroy(new Error("desktop disconnected"));
    workers[0].stdin.end();
    assert.equal((await closed)[0], 0);
    for (const [chat, terminal_id] of ids) {
      const saved = await user("read_terminal", { terminal_id }, chat);
      assert.ok(saved.ok, saved.error);
      assert.equal(saved.terminal.running, false);
      assert.equal(saved.events.at(-1).kind, "exit");
    }
  });

test("after a worker crash, a fresh reader recovers the committed stream without executing it",
  { timeout: 20000 }, async t => {
    const { user, model, notices, workers } = await fixture(t);
    const created = await user("create_terminal", { shell: win ? "cmd" : "sh" });
    assert.ok(created.ok, created.error);
    const target = { terminal_id: created.terminal.id };
    const stamp = path.join(created.terminal.cwd, "once.txt");
    const text = win ? "echo ONCE>>once.txt & echo COMPLETE_362\r" :
      "echo ONCE >>once.txt; printf 'COMPLETE_%s\\n' 362\r";
    assert.ok((await user("write_terminal", { ...target, text })).ok);
    const before = await untilOutput(model, target, win ? /COMPLETE_362.*COMPLETE_362/s : /COMPLETE_362/);
    const closed = once(workers[0], "close");
    workers[0].kill("SIGKILL");
    await closed;
    assert.ok(notices.some(e => e.terminalId === target.terminal_id && e.error));
    const recovered = await model("read_terminal", { ...target, after: 0 });
    assert.equal(recovered.terminal.running, false);
    assert.ok(recovered.cursor >= before.cursor);
    assert.match(recovered.events.filter(e => e.kind === "output").map(e => e.data).join(""), /COMPLETE_362/);
    assert.equal((await user("write_terminal", { ...target, text })).ok, false);
    assert.ok((await model("restart_terminal", target)).ok);
    assert.ok((await user("write_terminal", { ...target, text: "echo NEW_518\r" })).ok);
    await untilOutput(model, target, /NEW_518.*NEW_518/s, recovered.cursor);
    assert.equal((await fs.readFile(stamp, "utf8")).trim(), "ONCE");
    assert.equal(workers.length, 2);
  });

test("no key log when echo is off, Ctrl+C interrupts a foreground job and the shell stays usable",
  { skip: win, timeout: 20000 }, async t => {
    const { user, model } = await fixture(t);
    const made = await user("create_terminal", { shell: "bash" });
    assert.ok(made.ok, made.error);
    const target = { terminal_id: made.terminal.id };
    const type = text => user("write_terminal", { ...target, text });
    await type("stty -echo; printf 'NO%s\\n' ECHO; read -r value; stty echo; echo READY_$((4+3))\r");
    const prompt = await untilOutput(model, target, /NOECHO/);
    await type("PRIVATE_INPUT_523\r");
    await untilOutput(model, target, /READY_7/, prompt.cursor);
    // Signal readiness from the foreground job after bash has handed it the PTY.
    await type("PS1='READY> '; sh -c 'printf \"LONG_%s\\n\" JOB; exec sleep 40'\r");
    const busy = await untilOutput(model, target, /LONG_JOB/);
    await type("\x03");
    const ready = await untilOutput(model, target, /READY> /, busy.cursor);
    await type("echo RECOVER_$((40+2))\r");
    const after = await untilOutput(model, target, /RECOVER_42/, ready.cursor);
    assert.ok(after.terminal.running);
    const all = await user("read_terminal", target);
    assert.doesNotMatch(JSON.stringify(all), /PRIVATE_INPUT_523/);
    const transcript = await user("read_terminal", { ...target, transcript: true });
    assert.ok(transcript.events.some(e => e.kind === "user" && e.action === "interrupt"));
  });

test("a hidden chat can finish a large stream without any renderer acknowledgement or lost pages",
  { skip: win, timeout: 30000 }, async t => {
    const { user, model, notices } = await fixture(t);
    const made = await user("create_terminal", { shell: "sh" });
    const target = { terminal_id: made.terminal.id };
    const text = "awk 'BEGIN { for (i=0;i<22000;i++) printf \"ROW%05d %-52s\\n\",i,\"x\" }'; exit 17\r";
    assert.ok((await user("write_terminal", { ...target, text })).ok);
    for (let i = 0; i < 400 && !notices.some(e => e.terminal?.running === false); i++) await delay(25);
    const tail = await model("read_terminal", target);
    assert.equal(tail.terminal.exitCode, 17);
    assert.equal(tail.events.at(-1).kind, "exit");
    assert.equal(tail.hasEarlier, true);
    assert.equal(tail.hasMore, false);
    let data = "", after = 0;
    for (;;) {
      const page = await model("read_terminal", { ...target, after });
      assert.equal(page.first, after + 1);
      assert.ok(page.cursor > after);
      assert.ok(page.events.reduce((n, e) => n + e.data.length, 0) <= 32768);
      after = page.cursor;
      data += page.events.filter(e => e.kind === "output").map(e => e.data).join("");
      if (!page.hasMore) break;
    }
    const rows = [...data.matchAll(/ROW(\d{5}) x/g)];
    assert.equal(rows.length, 22000);
    assert.ok(rows.every((match, index) => Number(match[1]) === index));
    assert.ok(notices.length < 200, "notifications follow output batches, not individual lines");
  });

test("closing the terminal reaps a foreground job even if it ignores SIGHUP",
  { skip: win, timeout: 20000 }, async t => {
    const { user, model, notices } = await fixture(t);
    const made = await user("create_terminal", { shell: "bash" });
    const target = { terminal_id: made.terminal.id };
    await user("write_terminal", { ...target, text: "sh -c 'trap \"\" HUP; echo JOB_PID_$$; exec sleep 12'\r" });
    const started = await untilOutput(model, target, /JOB_PID_\d+/);
    const pid = Number(started.output.match(/JOB_PID_(\d+)/)[1]);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert.ok(alive());
    assert.ok((await user("close_terminal", target)).ok);
    for (let i = 0; i < 160 && (alive() || !notices.some(e => e.terminal && !e.terminal.running && !e.terminal.stopping)); i++)
      await delay(25);
    assert.equal(alive(), false);
    const final = await user("read_terminal", target);
    assert.equal(final.terminal.stopping, false);
    assert.equal(final.events.at(-1).kind, "exit");
  });
