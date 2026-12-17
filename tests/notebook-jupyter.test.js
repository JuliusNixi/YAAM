const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { normalizeServer, JupyterServer, JupyterKernel } = require("../src/main/notebook-jupyter");
const { createNotebookKernels } = require("../src/main/notebook-kernels");
const settings = require("../src/main/notebook-settings");
const NB = require("../src/shared/notebook");

async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out waiting for the notebook fixture");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t, { token = "", response } = {}) {
  const calls = [], sockets = [], deleted = [];
  let sequence = 0;
  const server = http.createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const call = { method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : null }; calls.push(call);
    if (response && await response(call, res)) return;
    if (req.url === "/base/tree") { res.setHeader("Set-Cookie", "_xsrf=test-xsrf; Path=/base/"); res.end("tree"); return; }
    if (token && req.headers.authorization !== `token ${token}` || !token && req.method !== "GET" && (req.headers.cookie !== "_xsrf=test-xsrf" || req.headers["x-xsrftoken"] !== "test-xsrf")) { res.writeHead(403); res.end("denied"); return; }
    if (req.url === "/base/api/kernelspecs") { res.end(JSON.stringify({ kernelspecs: { ocaml: { spec: { display_name: "OCaml", language: "OCaml" } } } })); return; }
    if (req.url.startsWith("/base/api/contents/")) { res.end(JSON.stringify({ type: "directory" })); return; }
    if (req.url === "/base/api/sessions" && req.method === "POST") { res.writeHead(201); res.end(JSON.stringify({ id: `session-${++sequence}`, kernel: { id: `kernel-${sequence}` } })); return; }
    if (req.method === "DELETE") deleted.push(req.url.split("/").at(-1));
    res.writeHead(204); res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // Exercise the actual WebSocket transport, including binary Jupyter frames.
  let child, socketPort, exited;
  server.on("upgrade", (req, socket, head) => {
    const upstream = require("node:net").connect(socketPort, "127.0.0.1", () => {
      const lines = [`GET ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1]);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  async function enableSocket() {
    const python = await require("../src/main/engine").resolvePythonAsync();
    child = require("node:child_process").spawn(python, ["-u", path.join(__dirname, "fixtures", "notebook-websocket.py")],
      {stdio: ["pipe", "pipe", "inherit"]});
    exited = new Promise(resolve => child.once("close", resolve));
    const send = cmd => child.stdin.write(JSON.stringify(cmd) + "\n");
    require("node:readline").createInterface({input: child.stdout}).on("line", text => {
      const data = JSON.parse(text);
      if (data.port) socketPort = data.port;
      if (data.open) sockets.push({url: new URL(data.open, "ws://localhost"), sent: [],
        close: () => send({close:true}),
        reply: (parent, kind, content, binary = false) => send({binary, message: {header: {msg_type: kind, msg_id:"reply"},
          parent_header: parent.header, content, channel: "iopub"}})});
      if (data.sent) sockets.at(-1).sent.push(data.sent);
    });
    await until(() => socketPort);
  }
  t.after(async () => { if (child) { child.stdin.end(); await exited; } });
  return { config: { serverUrl: `http://127.0.0.1:${server.address().port}/base/`, token, remotePath: "ocaml" }, calls, sockets, deleted, enableSocket };
}

test("server URLs accept notebook/lab links, tokens and base paths without treating a notebook as an API root", () => {
  assert.deepEqual(normalizeServer({ serverUrl: "http://localhost:8888/notebooks/ocaml/01_OCaml%20-%20Primo%20Sguardo.ipynb?token=abc#cell" }), { mode: "remote", serverUrl: "http://localhost:8888/", token: "abc", remotePath: "ocaml" });
  assert.equal(normalizeServer({ serverUrl: "https://example.test/user/me/lab/tree/caf%C3%A9/test.ipynb" }).remotePath, "café");
  assert.equal(normalizeServer({ serverUrl: "https://example.test/user/me/lab/tree/demo.ipynb" }).serverUrl, "https://example.test/user/me/");
  for (const serverUrl of ["file:///tmp/notebook", "ws://localhost/", "http://user:password@localhost/", "invalid"]) assert.throws(() => normalizeServer({ serverUrl }));
  for (const remotePath of ["../escape", "/absolute", "a/../b", "a\\b", "a\0b"]) assert.throws(() => normalizeServer({ serverUrl: "http://localhost", remotePath }));
});

test("remote transport discovers kernels, handles XSRF, preserves parent IDs/input/binary MIME and deletes only its own kernel", async t => {
  const f = await fixture(t), messages = [];
  const kernel = new JupyterKernel(f.config, m => messages.push(m));
  t.after(() => kernel.stop());
  await f.enableSocket();
  assert.deepEqual(await new JupyterServer(f.config).kernels(), [{ name: "ocaml", display_name: "OCaml", language: "OCaml" }]);
  await kernel.start("ocaml");
  const created = f.calls.find(c => c.method === "POST").body;
  assert.deepEqual(created.kernel, { name: "ocaml" }); assert.match(created.path, /^ocaml\/YAAM-[\w-]+\.ipynb$/);
  await kernel.command({ op: "execute", run: "run-1", code: "let n = 42;;" });
  const socket = f.sockets[0];
  await until(() => socket.sent.some(m => m.header.msg_type === "execute_request"));
  const execute = socket.sent.at(-1);
  socket.reply({ header: { msg_id: "foreign" } }, "stream", { text: "ignored" });
  socket.reply(execute, "execute_input", { execution_count: 1 });
  socket.reply(execute, "display_data", { data: { "text/html": "<b>42</b>" }, metadata: {} }, true);
  socket.reply(execute, "input_request", { prompt: "Value:", password: true });
  await until(() => messages.some(m => m.kind === "input_request"));
  await kernel.command({ op: "input", run: "run-1", value: "answer" });
  await until(() => socket.sent.at(-1).channel === "stdin");
  assert.equal(socket.sent.at(-1).channel, "stdin");
  assert.equal(socket.sent.at(-1).parent_header.msg_id, "reply");
  socket.reply(execute, "execute_reply", { status: "ok" });
  socket.reply(execute, "status", { execution_state: "idle" });
  await until(() => messages.length === 5);
  assert.equal(messages.length, 5); assert.ok(messages.every(m => m.run === "run-1"));
  assert.equal(messages[1].content.data["text/html"], "<b>42</b>");
  await kernel.command({ op: "interrupt" });
  assert.ok(f.calls.some(c => c.url.endsWith("/interrupt")));
  await Promise.all([kernel.stop(), kernel.stop()]);
  assert.deepEqual(f.deleted, ["session-1"]);
});

test("token authentication stays in headers/WebSocket parameters and errors never echo secrets or follow redirects", async t => {
  const f = await fixture(t, { token: "test-secret" });
  const kernel = new JupyterKernel(f.config, () => {});
  t.after(() => kernel.stop());
  await f.enableSocket();
  await kernel.start("ocaml");
  assert.equal(f.sockets[0].url.searchParams.get("token"), "test-secret");
  assert.ok(f.calls.every(c => !c.url.includes("test-secret")));
  await assert.rejects(new JupyterServer({ ...f.config, token: "wrong-secret" }).kernels(), error => !error.message.includes("secret") && /token/.test(error.message));
  const redirect = await fixture(t, { response: (call, res) => { res.writeHead(302, { Location: "http://example.invalid/?token=test-secret" }); res.end(); return true; } });
  await assert.rejects(new JupyterServer(redirect.config).kernels(), /refused access/);
  assert.equal(redirect.calls.length, 1);
});

test("connection loss and excessive output stop a remote kernel without forwarding the oversized output", async t => {
  for (const limit of [false, true]) {
    const f = await fixture(t), messages = [];
    const kernel = new JupyterKernel(f.config, m => messages.push(m));
    t.after(() => kernel.stop());
  await f.enableSocket();
    await kernel.start("ocaml"); await kernel.command({ op: "execute", run: "run", code: "print" });
    await until(() => f.sockets[0].sent.at(-1)?.header.msg_type === "execute_request");
    if (limit) f.sockets[0].reply(f.sockets[0].sent.at(-1), "stream", { text: "x".repeat(16 * 1024 * 1024) });
    else f.sockets[0].close();
    await until(() => messages.some(m => m.type === "fatal"));
    await kernel.stop();
    assert.ok(messages.some(m => m.type === "fatal"));
    assert.equal(messages.some(m => m.kind === "stream"), false);
    assert.equal(messages.some(m => m.type === "output_limit"), limit);
    assert.deepEqual(f.deleted, ["session-1"]);
  }
});

test("closing while server startup is pending cleans up the late kernel and never resolves as ready", async t => {
  let release, began;
  const gate = new Promise(resolve => release = resolve), entered = new Promise(resolve => began = resolve);
  const f = await fixture(t, { response: async call => { if (call.method === "POST") { began(); await gate; } return false; } });

  const project = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-remote-cancel-"));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  await fs.mkdir(path.join(project, "codebase")); await fs.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  await fs.writeFile(path.join(project, "codebase", "test.ipynb"), NB.serialize(NB.empty()));
  await settings.save(project, "test.ipynb", { mode: "remote", ...f.config });
  const manager = createNotebookKernels({ getProjectRoot: () => project, python: () => { throw new Error("remote kernels must not require local Python"); } });
  t.after(() => manager.closeAll());
  const pending = manager.start(42, { path: "test.ipynb", kernel: "ocaml" }, () => {});
  await entered;
  const closing = manager.closeAll(42); release(); await closing;
  assert.equal((await pending).ok, false); assert.equal(manager.size, 0);
  assert.deepEqual(f.deleted, ["session-1"]); assert.equal(f.sockets.length, 0);
});

test("saved server tokens are encrypted and never enter the URL or notebook document", async t => {
  const Module = require("node:module"), load = Module._load;
  const vault = new Map(); let available = true;
  t.mock.method(Module, "_load", function (name, ...args) {
    if (name === "electron") return { safeStorage: {
      isEncryptionAvailable: () => available,
      encryptString(value) { const key = `cipher-${vault.size}`; vault.set(key, value); return Buffer.from(key); },
      decryptString(value) { return vault.get(value.toString()); }
    } };
    return load.call(this, name, ...args);
  });
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-remote-token-"));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  await fs.mkdir(path.join(project, "codebase")); await fs.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  const document = NB.serialize(NB.empty()); await fs.writeFile(path.join(project, "codebase", "test.ipynb"), document);
  await settings.save(project, "test.ipynb", { mode: "remote", serverUrl: "http://localhost:8888/notebooks/ocaml/test.ipynb?token=secret-for-test" });
  const stored = await fs.readFile(path.join(project, "YAAM-data", "editor", "notebook-settings.json"), "utf8");
  assert.ok(!stored.includes("secret-for-test")); assert.ok(stored.includes("encryptedToken"));
  const loaded = await settings.load(project, "test.ipynb");
  assert.equal(loaded.token, "secret-for-test"); assert.equal(loaded.serverUrl, "http://localhost:8888/");
  assert.equal(await fs.readFile(path.join(project, "codebase", "test.ipynb"), "utf8"), document);
  available = false;
  await assert.rejects(settings.save(project, "test.ipynb", loaded), /Secure token storage/);
});

test("a missing remote working folder never silently starts a kernel in another directory", async t => {
  const f = await fixture(t, { response: (call, res) => {
    if (call.url.includes("/contents/")) { res.end(JSON.stringify({ type: "file" })); return true; } return false;
  } });
  const kernel = new JupyterKernel(f.config, () => {});
  await assert.rejects(kernel.start("ocaml"), /working folder/);
  assert.equal(f.calls.some(c => c.method === "POST"), false);
});
