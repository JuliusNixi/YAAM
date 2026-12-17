const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { readFrames } = require("../src/main/engine-frames");
const { resolvePython } = require("../src/main/engine");
const { ENGINE_CWD } = require("../src/main/paths");
const { createArchiveSearch } = require("../src/main/chat-subagent-search");
const { continuationId } = require("../src/main/chat-subagent-delete");

function createFixture(scratch) {
  const folder = path.join(scratch, "chats");
  const items = [
    { id: "early", title: "Esamina documenti", status: "completed" },
    { id: "slow", title: "Esamina verbali", status: "completed" },
    { id: "new", title: "Nuova verifica", status: "completed",
      output: "<<<YAAM_THINK>>>\nriflessione-privata\n<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:mcp__soloArchivio>>>\nargomento-archivio\n<<<END_YAAM_TOOL>>>\nrisposta-pubblica" },
    { id: "alias", aliases: ["old-alias"], title: "Esamina storico", status: "completed" },
    { id: "live", title: "Fuori archivio", status: "completed", output: "zaffiro" },
  ];
  const parent = { id: "parent", messages: [{ role: "assistant", subagents: items }],
    dismissedSubagents: items.slice(0, 4).map(item => item.id) };
  const write = (id, value, name = id + ".json") => {
    fs.mkdirSync(path.join(folder, id), { recursive: true });
    fs.writeFileSync(path.join(folder, id, name), JSON.stringify(value));
  };
  write(parent.id, parent);
  write(continuationId(parent.id, "early"), { messages: [
    { role: "user", sender: "parent", content: "Incarico iniziale Opàle" },
    { role: "user", sender: "parent", content: "Istruzione successiva tormalina" },
    { role: "assistant", content: "La paraiba è visibile", tool_calls: [{ function: { name: "interno-call", arguments: "interno-arg" } }] },
    { role: "system", content: "interno-sistema" },
    { role: "assistant", recipient: "mcp__test__tool", content: "interno-recipient" },
    { role: "assistant", content: "Risposta intermedia senza match" },
    { role: "user", content: "ZAFFIRO soltanto nel seguito" },
    { role: "assistant", content: [{ type: "reasoning", text: "riflessione-privata" }, { type: "text", text: "testo-strutturato" }] },
    { role: "tool", content: "risultato-archivio" },
    { role: "user", content: [{ type: "tool_result", content: "blocco-archivio" }] },
    { role: "assistant", subagentSeed: "result", answerText: "Testo\n\n[YAAM subagent context]\nmetadato-interno" },
    { role: "user", content: "<<<YAAM_THINK>>>\nesempio-letterale\n<<<END_YAAM_THINK>>>" },
  ] });
  const slowId = continuationId(parent.id, "slow");
  write(slowId, { messages: [] });
  write(slowId, { messages: [{ role: "user", content: "Nel messaggio nativo: zaffiro" },
    { role: "assistant", content: "<<<BDNF_THINK>>>\nriflessione-privata\n<<<END_BDNF_THINK>>>\nrisposta-nativa\n\u001eBDNF:TOOL:Result · Shell\nlegacy-archivio" }] }, "native.json");
  write(continuationId(parent.id, "old-alias"), { messages: [{ role: "assistant", content: "ametista nel seguito alias" }] });
  const earlyId = continuationId(parent.id, "early");
  const earlyFile = path.join(folder, earlyId, earlyId + ".json");
  const slowFile = path.join(folder, slowId, "native.json");
  const blocked = path.join(scratch, "worker-blocked"), proceed = path.join(scratch, "release-worker");
  // Exercise the real history service and its cache. Gate one specific file at
  // lookup (including warm queries), without changing the app or its interpreter.
  const source = `
import sys, time
from pathlib import Path
from engine import history_index, service
early, slow, blocked, proceed = map(Path, sys.argv[1:])
lookup = history_index._cache.get
def gated(path, mode, project):
    # The first tiny file can otherwise finish before the second thread
    # starts. Ensure both reads overlap when testing progressive results.
    if path in (early, slow) and not proceed.exists():
        if path == slow:
            blocked.touch()
        deadline = time.monotonic() + 8
        while not proceed.exists() and (path == slow or not blocked.exists()):
            if time.monotonic() > deadline:
                raise TimeoutError("Archive fixture gate timed out")
            time.sleep(.005)
    return lookup(path, mode, project)
history_index._cache.get = gated
service.serve_frames(sys.stdin.buffer, sys.stdout.buffer)
`;
  const child = spawn(resolvePython(), ["-u", "-c", source, fs.realpathSync(earlyFile), fs.realpathSync(slowFile), blocked, proceed],
    { cwd: ENGINE_CWD, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close"), pending = new Map();
  let sequence = 0, peak = 0;
  const fail = error => { for (const {reject} of pending.values()) reject(error); pending.clear(); };
  child.on("close", () => fail(new Error("Fixture engine closed")));
  readFrames(child.stdout, reply => {
    const job = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error) job.reject(new Error(reply.error));
    else { peak = Math.max(peak, reply.result.threads || 0); job.resolve(reply.result); }
  }, fail);
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, {resolve, reject});
    child.stdin.write(JSON.stringify({id, method, params}) + "\n");
  });
  const service = () => createArchiveSearch({call});
  const release = () => fs.writeFileSync(proceed, "");
  return {folder, items, parent, slowFile, write, service, call,
    search: (...args) => service().search(...args),
    workers: () => peak, gated: () => fs.existsSync(blocked), release,
    reset() { fs.rmSync(blocked, {force: true}); fs.rmSync(proceed, {force: true}); },
    async dispose() { release(); child.stdin.end(); await closed; },
  };
}
async function until(predicate, message = "condition", timeout = 5000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("Timed out waiting for " + message);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
module.exports = { createFixture, until };
