// A private loopback capability for the study window's laser trace. The
// detached pywebview process asks the chat that opened it to explain what the
// human traced; the picture of the page becomes an ordinary chat attachment.
// One token per chat: a process can only reach the conversation it belongs to.
const http = require("node:http");
const { randomBytes, createHmac } = require("node:crypto");

const ENV_URL = "YAAM_STUDY_DOCS_URL";
const ENV_TOKEN = "YAAM_STUDY_DOCS_TOKEN";
const engine = require("./engine-service");
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024;
const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const bridges = new Set();
const failure = (error = "Could not ask the chat to explain the trace.") => ({ ok: false, error: String(error || "").slice(0, 400) || "Could not ask the chat to explain the trace." });

function imageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return "";
  try {
    const format = engine.repeatedSync("media.format", {header: bytes.subarray(0, 8).toString("hex")});
    return format === "jpg" ? "image/jpeg" : format === "png" && bytes.length > 8 ? "image/png" : "";
  } catch { return ""; }
}

async function createStudyDocsBridge({ onExplain } = {}) {
  if (typeof onExplain !== "function") throw new TypeError("createStudyDocsBridge requires onExplain");
  const secret = randomBytes(32);
  const tokenFor = chatId => createHmac("sha256", secret).update(String(chatId)).digest("hex");
  function reply(response, status, value) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Connection": "close" });
    response.end(JSON.stringify(value));
  }
  let closing = false;
  const pending = new Set();
  const server = http.createServer((request, response) => {
    if (closing) { reply(response, 410, failure("The project is closing.")); request.resume(); return; }
    if (request.method !== "POST" || request.url !== "/explain" || request.headers.origin) {
      reply(response, 403, failure("This study request is not authorized."));
      request.resume();
      return;
    }
    let size = 0, rejected = false;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true; chunks.length = 0;
        reply(response, 413, failure("The picture of the trace is too large."));
      } else if (!rejected) chunks.push(chunk);
    });
    request.on("error", () => {});
    request.on("end", () => {
      if (rejected) return;
      if (closing) { reply(response, 410, failure("The project is closing.")); return; }
      const operation = engine.call("study.trace", {body: Buffer.concat(chunks), secret: secret.toString("hex"),
        authorization: request.headers.authorization || ""}).then(async decoded => {
        if (!decoded.ok) { reply(response, decoded.status, failure(decoded.error)); return; }
        const result = await onExplain({ ...decoded.request, image: decoded.bytes });
        reply(response, result?.ok ? 200 : 409, result?.ok ? {ok: true} : failure(result?.error));
      }).catch(error => reply(response, 500, failure(error?.message)))
        .finally(() => pending.delete(operation));
      pending.add(operation);
    });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 20000;
  server.keepAliveTimeout = 1;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const url = `http://127.0.0.1:${server.address().port}/explain`;
  const bridge = {
    url,
    envFor(chatId) {
      const id = String(chatId || "");
      return CHAT_ID.test(id) ? { [ENV_URL]: url, [ENV_TOKEN]: tokenFor(id) } : { [ENV_URL]: "", [ENV_TOKEN]: "" };
    },
    close() {
      closing = true;
      bridges.delete(bridge);
      const stopped = new Promise(resolve => server.close(() => resolve()));
      server.closeIdleConnections?.();
      return Promise.allSettled([...pending]).then(() => { server.closeAllConnections?.(); return stopped; });
    },
  };
  bridges.add(bridge);
  return bridge;
}

// Only tests enumerate the live bridges; the application keeps its own handle.
const activeStudyDocsBridges = () => [...bridges];

module.exports = { createStudyDocsBridge, activeStudyDocsBridges, imageMime, ENV_URL, ENV_TOKEN, MAX_IMAGE_BYTES };
