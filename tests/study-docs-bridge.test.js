// The main process's loopback capability for the study window's laser trace.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const http = require("node:http");
const { createStudyDocsBridge, activeStudyDocsBridges, imageMime, ENV_URL, ENV_TOKEN, MAX_IMAGE_BYTES } = require("../src/main/study-docs-bridge");

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64), Buffer.from([0xff, 0xd9])]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function post(url, { body, headers = {}, method = "POST" } = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === "string" ? body : JSON.stringify(body ?? {});
    const request = http.request(url, { method, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(text); } catch { /* keep text */ }
        resolve({ status: response.statusCode, json, text });
      });
    });
    request.on("error", reject);
    request.end(data);
  });
}

async function bridgeFor(t, onExplain) {
  const calls = [];
  const bridge = await createStudyDocsBridge({ onExplain: onExplain || (async request => { calls.push(request); return { ok: true }; }) });
  t.after(() => bridge.close());
  const env = bridge.envFor("chat-abc");
  return { bridge, calls, env, auth: { Authorization: `Bearer ${env[ENV_TOKEN]}` } };
}

test("a valid trace request reaches the host with its picture and page", async t => {
  const { bridge, calls, env, auth } = await bridgeFor(t);
  assert.ok(activeStudyDocsBridges().includes(bridge));
  assert.equal(env[ENV_URL], bridge.url);
  assert.match(env[ENV_TOKEN], /^[0-9a-f]{64}$/);
  const reply = await post(env[ENV_URL], { headers: auth, body: { chatId: "chat-abc", page: 3, pages: 12, name: "deck.pdf", path: "/tmp/deck.pdf", image: JPEG.toString("base64"), meta: { strokes: 1 } } });
  assert.deepEqual(reply, { status: 200, json: { ok: true }, text: '{"ok":true}' });
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0], image: calls[0].image.equals(JPEG) }, { chatId: "chat-abc", page: 3, pages: 12, name: "deck.pdf", path: "/tmp/deck.pdf", image: true, mime: "image/jpeg" });
  const png = await post(env[ENV_URL], { headers: auth, body: { chatId: "chat-abc", page: 0, pages: -4, name: 42, image: PNG.toString("base64") } });
  assert.equal(png.status, 200);
  assert.deepEqual({ page: calls[1].page, pages: calls[1].pages, name: calls[1].name, mime: calls[1].mime }, { page: 1, pages: 1, name: "", mime: "image/png" });
});

test("the token of one chat cannot reach another chat, and nothing else is accepted", async t => {
  const { calls, env, auth } = await bridgeFor(t);
  const image = JPEG.toString("base64");
  const other = (await post(env[ENV_URL], { headers: auth, body: { chatId: "chat-other", page: 1, image } }));
  assert.equal(other.status, 403);
  const wrong = await post(env[ENV_URL], { headers: { Authorization: `Bearer ${"0".repeat(64)}` }, body: { chatId: "chat-abc", page: 1, image } });
  assert.equal(wrong.status, 403);
  const missing = await post(env[ENV_URL], { body: { chatId: "chat-abc", page: 1, image } });
  assert.equal(missing.status, 403);
  const browser = await post(env[ENV_URL], { headers: { ...auth, Origin: "http://localhost" }, body: { chatId: "chat-abc", page: 1, image } });
  assert.equal(browser.status, 403);
  const get = await post(env[ENV_URL], { headers: auth, method: "GET" });
  assert.equal(get.status, 403);
  const path = await post(env[ENV_URL].replace("/explain", "/send"), { headers: auth, body: { chatId: "chat-abc", page: 1, image } });
  assert.equal(path.status, 403);
  const broken = await post(env[ENV_URL], { headers: auth, body: "{not json" });
  assert.equal(broken.status, 400);
  const text = await post(env[ENV_URL], { headers: auth, body: { chatId: "chat-abc", page: 1, image: Buffer.from("plain text").toString("base64") } });
  assert.equal(text.status, 400);
  const huge = await post(env[ENV_URL], { headers: auth, body: { chatId: "chat-abc", page: 1, image: Buffer.concat([JPEG, Buffer.alloc(MAX_IMAGE_BYTES)]).toString("base64") } });
  assert.equal(huge.status, 413);
  assert.equal(calls.length, 0);
  assert.deepEqual(activeStudyDocsBridges()[0].envFor("../bad id"), { [ENV_URL]: "", [ENV_TOKEN]: "" });
});

test("the host's refusal and failures are reported to the window", async t => {
  let mode = "refuse";
  const { env, auth } = await bridgeFor(t, async () => {
    if (mode === "throw") throw new Error("disk full");
    return { ok: false, error: "This chat no longer exists." };
  });
  const body = { chatId: "chat-abc", page: 1, image: JPEG.toString("base64") };
  const refused = await post(env[ENV_URL], { headers: auth, body });
  assert.deepEqual(refused, { status: 409, json: { ok: false, error: "This chat no longer exists." }, text: refused.text });
  mode = "throw";
  const failed = await post(env[ENV_URL], { headers: auth, body });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error, "disk full");
});

test("a closed bridge stops answering and leaves the registry", async () => {
  const bridge = await createStudyDocsBridge({ onExplain: async () => ({ ok: true }) });
  const env = bridge.envFor("chat-abc");
  await bridge.close();
  assert.ok(!activeStudyDocsBridges().includes(bridge));
  await assert.rejects(post(env[ENV_URL], { headers: { Authorization: `Bearer ${env[ENV_TOKEN]}` }, body: { chatId: "chat-abc", page: 1, image: JPEG.toString("base64") } }));
  assert.equal(imageMime(Buffer.from("nope")), "");
});
