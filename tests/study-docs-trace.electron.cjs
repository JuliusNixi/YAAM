/* End-to-end tests of the study window's laser trace.
 * 1. The real window page (engine/study_docs.py) runs in a hidden Electron
 *    window with a fake pywebview API: drawing, the composed picture, the
 *    status texts, the fade after the visible time, no change to the page.
 * 2. The real application (main, preload, IPC, renderer) receives a POST on
 *    its live study bridge and queues the explanation request in the chat.
 * Run: node_modules/.bin/electron tests/study-docs-trace.electron.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { launch } = require("./code-editor-app.cjs");
const { chatsDir, chatFile: chatPath, attachmentsDir } = require("../src/shared/project-layout");
const electron = require("electron");
const { nativeImage } = electron;

const root = path.resolve(__dirname, "..");
const python = fs.existsSync(path.join(root, "engine", ".venv", "bin", "python")) ? path.join(root, "engine", ".venv", "bin", "python") : "python3";
const CHAT_ID = "chat-study-trace";
const app = launch({ connectors: { claude: "connected" } });
const { native } = app;
const failures = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

function pageJpeg(width = 320, height = 220) {
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let y = 60; y < 150; y += 1) for (let x = 40; x < 260; x += 1) {
    const offset = (y * width + x) * 4;
    pixels[offset] = 180; pixels[offset + 1] = 110; pixels[offset + 2] = 40; // BGRA: a blue-ish block of text
  }
  return nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(90);
}

function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const request = http.request(url, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), Authorization: `Bearer ${token}` } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* text */ } resolve({ status: response.statusCode, json }); });
    });
    request.on("error", reject);
    request.end(data);
  });
}

async function windowPageTests() {
  const image = `data:image/jpeg;base64,${pageJpeg().toString("base64")}`;
  const script = `import sys; sys.path.insert(0, ${JSON.stringify(root)}); from engine.study_docs import _html; sys.stdout.write(_html("Study test"))`;
  let html = execFileSync(python, ["-c", script], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // Test hooks only: a short trace lifetime and a fake pywebview bridge.
  html = html.replace("<head>", `<head><script>
    window.__YAAMTraceTiming = { visible: 400, fade: 200, settle: 150 };
    window.__fake = { explain: [], mode: "ok", image: ${JSON.stringify(image)} };
    window.pywebview = { api: {
      state: async () => JSON.stringify({ ok: true, page: 1, pages: 2, name: "deck.pdf", image: window.__fake.image }),
      page: async (n) => JSON.stringify({ ok: true, page: Number(n), pages: 2, name: "deck.pdf", image: window.__fake.image }),
      pull: async () => "[]",
      ack: async () => true,
      explain: async (page, picture, meta) => { window.__fake.explain.push({ page, picture, meta }); return JSON.stringify(window.__fake.mode === "ok" ? { ok: true } : { ok: false, error: "The chat is not reachable." }); },
    } };
  </script>`);
  const file = path.join(app.scratch, "study-window.html");
  fs.writeFileSync(file, html);
  const win = new electron.BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { backgroundThrottling: false, contextIsolation: false } });
  const page = code => win.webContents.executeJavaScript(code, true);
  await win.loadFile(file);
  await page('window.dispatchEvent(new Event("pywebviewready")); 0');
  await app.until(() => page('document.getElementById("view").complete && document.getElementById("view").naturalWidth > 0 && !document.getElementById("trace").disabled'), "the page picture");
  const drawStroke = (points) => page(`(() => {
    const layer = document.getElementById("trace-layer"), box = document.getElementById("view").getBoundingClientRect();
    const at = ([fx, fy]) => ({ clientX: box.left + box.width * fx, clientY: box.top + box.height * fy });
    const fire = (type, point, extra = {}) => layer.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1, ...point, ...extra }));
    const points = ${JSON.stringify(points)};
    fire("pointerdown", at(points[0]));
    for (const point of points.slice(1, -1)) fire("pointermove", at(point));
    fire("pointerup", at(points[points.length - 1]), { buttons: 0 });
    return { width: box.width, height: box.height };
  })()`);
  const pixelAt = (fx, fy) => page(`(() => {
    const layer = document.getElementById("trace-layer"), box = document.getElementById("view").getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    const data = layer.getContext("2d").getImageData(Math.round(box.width * ${fx} * scale), Math.round(box.height * ${fy} * scale), 1, 1).data;
    return { r: data[0], g: data[1], b: data[2], a: data[3] };
  })()`);

  await test("the window offers the laser tool with the Icons8 glyph and it is off by default", async () => {
    const result = await page(`(() => { const button = document.getElementById("trace"); const glyph = button.querySelector(".glyph");
      return { pressed: button.getAttribute("aria-pressed"), disabled: button.disabled, mask: getComputedStyle(glyph).getPropertyValue("--icon").slice(0, 30),
        events: getComputedStyle(document.getElementById("trace-layer")).pointerEvents, title: button.title }; })()`);
    assert.equal(result.pressed, "false"); assert.equal(result.disabled, false);
    assert.match(result.mask, /^url\("?data:image\/png;base64/); assert.equal(result.events, "none");
    assert.match(result.title, /never changes the document/);
  });

  await test("a stroke draws a red laser trace over the page and asks the chat with a picture of the page and the trace", async () => {
    await page('document.getElementById("trace").click(); 0');
    assert.equal(await page('document.getElementById("trace").getAttribute("aria-pressed")'), "true");
    assert.equal(await page('getComputedStyle(document.getElementById("trace-layer")).pointerEvents'), "auto");
    const box = await drawStroke([[0.2, 0.3], [0.35, 0.36], [0.5, 0.42], [0.65, 0.5]]);
    assert.ok(box.width > 100 && box.height > 50, `page box ${JSON.stringify(box)}`);
    await wait(30);
    const onLine = await pixelAt(0.35, 0.36);
    assert.ok(onLine.r > 150 && onLine.a > 100 && onLine.g < 120, `laser pixel ${JSON.stringify(onLine)}`);
    const offLine = await pixelAt(0.85, 0.9);
    assert.equal(offLine.a, 0, `clean pixel ${JSON.stringify(offLine)}`);
    await app.until(() => page("window.__fake.explain.length"), "the explanation request", 5000);
    const request = await page("({ page: window.__fake.explain[0].page, meta: JSON.parse(window.__fake.explain[0].meta), size: window.__fake.explain[0].picture.length })");
    assert.equal(request.page, 1);
    assert.equal(request.meta.strokes, 1);
    assert.ok(request.meta.bounds.left >= 0.19 && request.meta.bounds.right <= 0.66 && request.meta.bounds.top >= 0.29 && request.meta.bounds.bottom <= 0.51, JSON.stringify(request.meta));
    const picture = nativeImage.createFromBuffer(Buffer.from(await page("window.__fake.explain[0].picture"), "base64"));
    assert.deepEqual(picture.getSize(), { width: 320, height: 220 }, "the picture has the page's natural size");
    const bitmap = picture.toBitmap();
    let red = 0, blue = 0;
    for (let offset = 0; offset < bitmap.length; offset += 4) {
      if (bitmap[offset + 2] > 180 && bitmap[offset + 1] < 110 && bitmap[offset] < 110) red += 1;
      if (bitmap[offset] > 150 && bitmap[offset + 2] < 90) blue += 1;
    }
    assert.ok(red > 40, `red trace pixels in the picture: ${red}`);
    assert.ok(blue > 1000, `page content kept in the picture: ${blue}`);
    assert.equal(await page('document.getElementById("view").src === window.__fake.image'), true, "the page picture itself is untouched");
    assert.equal(await page('document.getElementById("trace-status").textContent'), "The chat is explaining the traced part.");
  });

  await test("the trace fades away after the visible time and never persists", async () => {
    await wait(400 + 200 + 400);
    const faded = await pixelAt(0.35, 0.36);
    assert.equal(faded.a, 0, `faded pixel ${JSON.stringify(faded)}`);
    assert.equal(await page("window.__fake.explain.length"), 1, "fading asks nothing more");
  });

  await test("a page change keeps traces per page and a refused request shows its reason", async () => {
    await page('window.__fake.mode = "error"; 0');
    await drawStroke([[0.3, 0.7], [0.5, 0.75], [0.7, 0.8]]);
    await wait(30);
    assert.ok((await pixelAt(0.5, 0.75)).a > 0);
    await page('document.getElementById("next").click(); 0');
    await app.until(() => page('document.getElementById("label").textContent === "Page 2 of 2"'), "page two");
    await wait(50);
    assert.equal((await pixelAt(0.5, 0.75)).a, 0, "page two shows no trace of page one");
    await app.until(() => page("window.__fake.explain.length === 2"), "the second request", 5000);
    assert.equal(await page("window.__fake.explain[1].page"), 1, "the request names the page that was traced");
    assert.equal(await page('document.getElementById("trace-status").textContent'), "The chat is not reachable.");
    await page('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 0');
    assert.equal(await page('document.getElementById("trace").getAttribute("aria-pressed")'), "false");
    assert.equal(await page('getComputedStyle(document.getElementById("trace-layer")).pointerEvents'), "none");
  });
  win.destroy();
}

async function applicationTests() {
  const chatFile = chatPath(chatsDir(app.project), CHAT_ID), attachments = attachmentsDir(chatsDir(app.project));
  fs.mkdirSync(path.dirname(chatFile), { recursive: true });
  const now = new Date().toISOString();
  // A held queue needs a pending entry to preserve its pause across reload.
  const draft = { text: "", quotes: [], attachments: [], kb: [], provider: "claude", model: "", effort: "", permissionMode: "ask" };
  const pending = { ...draft, id: "earlier", text: "Earlier queued question" };
  fs.writeFileSync(chatFile, JSON.stringify({ id: CHAT_ID, title: "Study session", createdAt: now, updatedAt: now, provider: "claude", model: "", effort: "", permissionMode: "ask",
    messages: [], composerState: { version: 1, draft, queue: { paused: true, held: true, pending: [pending] } } }, null, 2));
  await app.start();
  const { activeStudyDocsBridges } = require("../src/main/study-docs-bridge");
  const bridge = await app.until(() => activeStudyDocsBridges()[0], "the study bridge");
  const env = bridge.envFor(CHAT_ID);
  const picture = pageJpeg(300, 200).toString("base64");

  await test("a trace posted to the live bridge becomes a queued chat message with the picture attached", async () => {
    const reply = await post(env.YAAM_STUDY_DOCS_URL, env.YAAM_STUDY_DOCS_TOKEN, { chatId: CHAT_ID, page: 2, pages: 5, name: "deck.pdf", path: "/tmp/deck.pdf", image: picture });
    assert.deepEqual(reply, { status: 200, json: { ok: true } });
    await app.until(() => app.page(`document.querySelectorAll('[data-chat-pane-id="${CHAT_ID}"] .chat-queue-item').length === 2`), "the queued message", 15000);
    const shown = await app.page(`(() => { const pane = document.querySelector('[data-chat-pane-id="${CHAT_ID}"]');
      return { text: pane.querySelectorAll(".chat-queue-item .chat-queue-text")[1].textContent, items: pane.querySelectorAll(".chat-queue-item").length,
        section: document.getElementById("nav-chat")?.getAttribute("aria-current") || document.getElementById("nav-chat")?.className }; })()`);
    assert.match(shown.text, /Explain the part of the document I traced in red on the attached picture \(page 2 of 5 of “deck\.pdf”\)\./);
    assert.equal(shown.items, 2);
    const pictures = fs.readdirSync(attachments).filter(name => name.endsWith(".png"));
    assert.equal(pictures.length, 1);
    const stored = fs.readFileSync(path.join(attachments, pictures[0]));
    assert.equal(stored.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "the picture is kept as a PNG attachment of the chat");
    const saved = await app.until(() => {
      const chat = JSON.parse(fs.readFileSync(chatFile, "utf8"));
      return chat.composerState?.queue?.pending?.length === 2 ? chat : null;
    }, "the persisted queue", 15000);
    const [earlier, entry] = saved.composerState.queue.pending;
    assert.equal(earlier.id, pending.id);
    assert.match(entry.text, /page 2 of 5/);
    assert.deepEqual(entry.attachments.map(item => ({ name: item.name, path: item.path })), [{ name: "trace-page-2.png", path: path.join(attachments, pictures[0]) }]);
    assert.ok(entry.kb.some(item => item.kind === "mcp" && item.server === "YAAM_help_studying_docs"), JSON.stringify(entry.kb));
    assert.equal(saved.composerState.queue.held, true, "the paused queue stays paused");
    assert.equal(saved.messages.length, 0, "nothing was sent to a provider");
  });

  await test("another chat's token, a missing chat and a broken picture are refused", async () => {
    const foreign = bridge.envFor("chat-other");
    const stolen = await post(env.YAAM_STUDY_DOCS_URL, foreign.YAAM_STUDY_DOCS_TOKEN, { chatId: CHAT_ID, page: 1, image: picture });
    assert.equal(stolen.status, 403);
    const missing = await post(env.YAAM_STUDY_DOCS_URL, foreign.YAAM_STUDY_DOCS_TOKEN, { chatId: "chat-other", page: 1, image: picture });
    assert.deepEqual(missing, { status: 409, json: { ok: false, error: "This chat no longer exists." } });
    const broken = await post(env.YAAM_STUDY_DOCS_URL, env.YAAM_STUDY_DOCS_TOKEN, { chatId: CHAT_ID, page: 1, image: Buffer.from("not a picture").toString("base64") });
    assert.equal(broken.status, 400);
    await wait(300);
    assert.equal(await app.page(`document.querySelectorAll('[data-chat-pane-id="${CHAT_ID}"] .chat-queue-item').length`), 2, "the queue did not grow");
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

async function main() {
  await electron.app.whenReady();
  await windowPageTests();
  await applicationTests();
}

main().catch(error => { failures.push("harness"); process.stderr.write(`${error.stack}\n`); }).finally(() => {
  process.stdout.write(`${failures.length ? `FAILED ${failures.length}` : "ALL PASSED"}\n`);
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
