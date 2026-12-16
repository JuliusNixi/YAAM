const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const engine = require("./engine-service");

const MAX_MESSAGE_BYTES = 64 * 1024;
const ENV_URL = "YAAM_CHAT_MESSAGE_URL";
const ENV_TOKEN = "YAAM_CHAT_MESSAGE_TOKEN";
const ENV_TARGETS_FILE = "YAAM_CHAT_MESSAGE_TARGETS_FILE";
const ENV_CHILD_TOKEN = "YAAM_CHAT_CHILD_MESSAGE_TOKEN";
const failure = (error = "Could not send the chat message.") => ({ ok: false, error });

function authorizedTargets(targets, sourceId) {
  return targets?.length ? engine.repeatedSync("messaging.targets", {items: targets, sourceId}) : [];
}

// A private per-turn capability, never a public application HTTP endpoint.
// Only the owning runner supplies the source/project and durable commit callback.
async function createChatMessageBridge({ targets, sourceId, sendMessage, onMessage, directory, requiresExplicitTag, requireHostAuthorization = false }) {
  if (typeof sendMessage !== "function") return null;
  let preparedKey, preparedTargets;
  async function prepareTargets(items) {
    const key = JSON.stringify(items || []);
    if (preparedKey === key) return preparedTargets;
    const result = items?.length ? await engine.call("messaging.targets", {items, sourceId}) : [];
    preparedKey = key;
    preparedTargets = result;
    return result;
  }
  let allowed = await prepareTargets(targets);
  let generation = 0;
  const token = randomBytes(32).toString("hex");
  const childToken = randomBytes(32).toString("hex");
  const ownDirectory = !directory;
  const folder = directory || fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-chat-contacts-"));
  const targetsFile = path.join(folder, "chat-message-contacts.json");
  fs.writeFileSync(targetsFile, JSON.stringify(allowed), { encoding: "utf8", flag: "wx", mode: 0o600 });
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  const deliveries = new Map();
  const pending = new Set();
  let closing = false;
  let closed;

  function authorized(value) {
    if (typeof value !== "string") return false;
    const input = Buffer.from(value);
    return input.length === expectedAuthorization.length && timingSafeEqual(input, expectedAuthorization);
  }
  function reply(response, status, value) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Connection": "close" });
    response.end(JSON.stringify(value));
  }
  const server = http.createServer((request, response) => {
    if (closing) { reply(response, 410, failure("This chat turn has ended.")); return; }
    if (request.method !== "POST" || request.url !== "/send" || request.headers.origin
        || !authorized(request.headers.authorization)) {
      reply(response, 403, failure("This chat message request is not authorized."));
      request.resume();
      return;
    }
    let size = 0, rejected = false;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES * 6 + 4096) {
        rejected = true; chunks.length = 0;
        reply(response, 413, failure("Chat messages are limited to 64 KiB."));
      } else if (!rejected) chunks.push(chunk);
    });
    request.on("error", () => {});
    request.on("end", async () => {
      if (rejected) return;
      if (closing) { reply(response, 410, failure("This chat turn has ended.")); return; }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
        reply(response, 400, failure("Pass a valid target and message.")); return;
      }
      const turn = generation;
      let checked;
      try {
        checked = await engine.call("messaging.authorize", {sourceId, items: allowed, body, secret: childToken,
          tag: request.headers["x-yaam-user-tag"], childCapability: request.headers["x-yaam-child-capability"],
          requireHostAuthorization});
      } catch { reply(response, 403, failure("Could not verify chat ownership.")); return; }
      if (!checked.ok) { reply(response, checked.status, failure(checked.error)); return; }
      if (checked.checkOwner && typeof requiresExplicitTag === "function") {
        try {
          if (await requiresExplicitTag(checked.delivery.targetId)) {
            reply(response, 403, failure("Ask the user to authorize your creating chat with an explicit @ tag.")); return;
          }
        } catch { reply(response, 403, failure("Could not verify chat ownership.")); return; }
      }
      if (closing || turn !== generation) { reply(response, 410, failure("This chat turn has ended.")); return; }
      const {key: deliveryKey, fingerprint, delivery} = checked;
      const previous = deliveries.get(deliveryKey);
      if (previous && previous.fingerprint !== fingerprint) {
        reply(response, 409, failure("A message has already been sent to this chat in this turn.")); return;
      }
      let operation = previous?.operation;
      if (!operation) {
        const deliver = sendMessage, report = onMessage;
        const turnDeliveries = deliveries;
        // Register synchronously, before invoking user code, to deduplicate
        // simultaneous MCP calls as well as a retry after a lost HTTP reply.
        operation = Promise.resolve().then(() => deliver(delivery)).then(result => {
          if (!result?.ok || !result.transfer || typeof result.transfer !== "object") {
            if (turnDeliveries.get(deliveryKey)?.operation === operation) turnDeliveries.delete(deliveryKey);
            return failure(result?.error || result?.errorKey);
          }
          try { report?.(result.transfer); } catch { /* persistence remains authoritative */ }
          return { ok: true, transfer: result.transfer };
        }, () => {
          if (turnDeliveries.get(deliveryKey)?.operation === operation) turnDeliveries.delete(deliveryKey);
          return failure();
        }).finally(() => pending.delete(operation));
        deliveries.set(deliveryKey, { fingerprint, operation });
        pending.add(operation);
      }
      void operation.then(result => reply(response, result.ok ? 200 : 409, result));
    });
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  }).catch(error => {
    if (ownDirectory) fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  });
  const env = {
    [ENV_URL]: `http://127.0.0.1:${server.address().port}/send`,
    [ENV_TOKEN]: token,
    [ENV_CHILD_TOKEN]: childToken,
    [ENV_TARGETS_FILE]: targetsFile,
  };
  return { env, prepareTargets, get targets() { return allowed; },
    updateTurn(next) {
      if (closing) return false;
      const nextAllowed = JSON.stringify(next.targets || []) === preparedKey ? preparedTargets : authorizedTargets(next.targets, sourceId);
      const nextFile = targetsFile + ".next";
      fs.writeFileSync(nextFile, JSON.stringify(nextAllowed), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(nextFile, targetsFile);
      allowed = nextAllowed;
      generation++;
      sendMessage = next.sendMessage;
      onMessage = next.onMessage;
      deliveries.clear();
      return true;
    },
    close() {
      if (closed) return closed;
      closing = true;
      // Revoke immediately, then let already accepted commits finish. No
      // delivery waits for another LLM, so closing never awaits a recipient run.
      const stopped = new Promise(resolve => server.close(resolve));
      closed = Promise.allSettled([...pending]).then(() => {
        server.closeIdleConnections?.();
        // Let committed HTTP acknowledgements flush before dropping any
        // incomplete/stalled request which would otherwise keep Stop waiting.
        const deadline = setTimeout(() => server.closeAllConnections?.(), 250);
        deadline.unref?.();
        return stopped.finally(() => {
          clearTimeout(deadline);
          if (ownDirectory) fs.rmSync(folder, { recursive: true, force: true });
        });
      });
      return closed;
    },
  };
}

module.exports = { createChatMessageBridge, authorizedTargets, MAX_MESSAGE_BYTES, ENV_URL, ENV_TOKEN, ENV_TARGETS_FILE, ENV_CHILD_TOKEN };
