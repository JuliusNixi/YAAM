const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {withRecoveredSubagents} = require("../src/main/chat-subagent-recovery");

test("la lettura del worker sostituisce le vecchie schede della madre con il riepilogo del ramo", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "rewind-figlio-"));
  t.after(() => fs.rm(temp, {recursive:true, force:true}));
  const store = path.join(await fs.realpath(temp), "YAAM-data", "chats");
  const owner = "chat-owner", agent = "child";
  const linked = "subchat-" + crypto.createHash("sha256").update(JSON.stringify([owner,agent])).digest("hex").slice(0,40);
  const target = path.join(store, linked);
  await fs.mkdir(path.join(target,"tmp"), {recursive:true});
  await fs.writeFile(path.join(target, "tmp", ".subagent-rewind.tmp"),
    JSON.stringify({version:1, chatId:linked, parentId:owner, agentId:agent}));
  await fs.writeFile(path.join(target, linked+".json"), JSON.stringify({id:linked,
    subagentOrigin:{id:agent, chatId:owner, title:"Figlio", status:"waiting"},
    messages:[{role:"user", content:"Prefisso"}, {role:"assistant", content:"Risposta valida", status:"complete"}]}));
  const stale = {id:agent, status:"completed", input:"CODA", output:"CODA", resolution:{summary:"CODA"}};
  const source = {id:owner, subagents:[stale], messages:[{role:"assistant", subagents:[stale]}]};
  const result = await withRecoveredSubagents(path.join(store,owner,owner+".json"), source);
  assert.equal(result.subagents[0].resultSummary, "Risposta valida");
  assert.equal(result.messages[0].subagents[0].taskSummary, "Prefisso");
  assert.doesNotMatch(JSON.stringify(result), /CODA/);
  assert.equal(source.subagents[0].input, "CODA");
});
