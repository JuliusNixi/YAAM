const test = require("node:test");
const assert = require("node:assert/strict");
const { normalize, merge, collect, dismiss, displayTitle, normalizeSavedTitles } = require("../src/renderer/js/chat-subagents");

test("legacy duplicated naming ACKs are cleared on reopen while the recorded result remains", () => {
  const title = "Attendere e salutare";
  const ack = JSON.stringify({ accepted: true, matched: true, pending: false, agentId: "child-alias", title });
  const raw = { id: "spawn-call", aliases: ["child-alias"], title, titleSource: "reported", status: "completed",
    output: ack + "\n" + ack, answerText: ack + "\n" + ack, resultSummary: "Attesa riuscita; invio rifiutato." };
  const normalized = normalize(raw);
  assert.equal(normalized.output, "");
  assert.equal(normalized.answerText, undefined);
  assert.equal(normalized.resultSummary, raw.resultSummary);
  assert.equal(raw.output, ack + "\n" + ack);
  const records = [{ role: "assistant", subagents: [{ ...raw }] }];
  normalizeSavedTitles(records, () => assert.fail("Reported titles need no engine round trip"));
  assert.equal(records[0].subagents[0].output, "");
  assert.equal(records[0].subagents[0].answerText, "");
  assert.equal(records[0].subagents[0].resultSummary, raw.resultSummary);
  assert.equal(collect(records)[0].output, "");
  assert.equal(merge([raw], { id: "spawn-call", status: "completed", output: "" })[0].output, "");
});

test("legacy ACK cleanup preserves other identities, JSON content and mixed prose", () => {
  const title = 'Attendere { e } "salutare"';
  const ack = JSON.stringify({ accepted: true, matched: true, pending: false, agentId: "child-alias", title });
  const base = { id: "spawn-call", aliases: ["child-alias"], title, titleSource: "reported", status: "completed" };
  assert.equal(normalize({ ...base, output: ack + "\n" + ack }).output, "");
  for (const value of [ack + "\nCiao!", ack.replace("child-alias", "other-child"),
    ack.replace("Attendere", "Altra attività"), '{"accepted": true, "output":"Ciao"}', ack + " invalid"])
    assert.equal(normalize({ ...base, output: value, answerText: value }).output, value);
  assert.equal(normalize({ ...base, titleSource: "task", output: ack }).output, ack);
});

test("normalize keeps a compact subagent record and drops empty ids", () => {
  assert.equal(normalize(null), null);
  assert.equal(normalize({ title: "Explore" }), null);
  const item = normalize({ id: "agent-1", title: "  Find auth  ", type: "Explore", status: "running",
    input: "Search middleware", output: "auth.py" });
  assert.deepEqual(item, { id: "agent-1", title: "Find auth", type: "Explore", status: "running",
    input: "Search middleware", output: "auth.py" });
  assert.equal(normalize({ id: "x", status: "nope" }).status, "running");
});

test("a compacted logical child keeps current native routing across save and late old events", () => {
  const original = { id: "logical-child", title: "Controllare dati", status: "waiting", aliases: ["original-native"] };
  const first = { ...original, nativeActiveId: "generation-one", nativeGeneration: 1,
    retiredNativeIds: ["original-native"], contextUpdating: true, status: "completed", answerText: "OLD_RESULT",
    resolution: { source: "llm", summary: "Old task verified", previousStatus: "completed", resolvedAt: "2026-09-27T10:00:00Z" } };
  const second = { ...original, nativeActiveId: "generation-two", nativeGeneration: 2,
    retiredNativeIds: ["original-native", "generation-one"], contextUpdating: false, status: "running", resolution: null,
    input: "CURRENT_TASK", answerText: "CURRENT_PROGRESS" };
  let records = merge([first], second);
  records = merge(records, first);
  const saved = collect([{ role: "assistant", subagents: JSON.parse(JSON.stringify(records)) }]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, original.id);
  assert.equal(saved[0].nativeActiveId, "generation-two");
  assert.equal(saved[0].nativeGeneration, 2);
  assert.deepEqual(saved[0].retiredNativeIds, ["original-native", "generation-one"]);
  assert.equal(saved[0].contextUpdating, false);
  assert.equal(saved[0].status, "running");
  assert.equal(saved[0].resolution, null);
  assert.equal(saved[0].input, "CURRENT_TASK");
  assert.equal(saved[0].answerText, "CURRENT_PROGRESS");
  assert.equal(normalize({ ...second, nativeActiveId: "original-native" }).nativeActiveId, undefined);
});

test("merge updates by id or alias without duplicating chips", () => {
  let list = merge([], { id: "child", title: "Explore", status: "running", output: "Looking" });
  list = merge(list, { id: "spawn-1", aliases: ["child"], title: "Explore repo", status: "completed", output: "Done" });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "child");
  assert.equal(list[0].title, "Explore repo");
  assert.equal(list[0].status, "waiting");
  assert.equal(list[0].output, "Done");
});

test("merge collapses two live ids when a later payload aliases them", () => {
  let list = merge([], { id: "spawn-1", title: "Explore", status: "running", input: "Look around" });
  list = merge(list, { id: "child", title: "Explore", status: "running", output: "Looking" });
  assert.equal(list.length, 2);
  list = merge(list, { id: "spawn-1", aliases: ["child"], status: "completed", output: "Done" });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "spawn-1");
  assert.equal(list[0].input, "Look around");
  assert.equal(list[0].output, "Done");
  assert.equal(list[0].status, "waiting");
});

test("merge does not blank existing input or output with empty fields", () => {
  let list = merge([], { id: "a", title: "Review", input: "Check tests", output: "Still running", status: "running" });
  list = merge(list, { id: "a", title: "Review", input: "", output: "", status: "completed" });
  assert.equal(list[0].input, "Check tests");
  assert.equal(list[0].output, "Still running");
  assert.equal(list[0].status, "waiting");
});

test("collect walks assistant messages and live updates, latest id wins", () => {
  const messages = [
    { role: "user", content: "Go" },
    { role: "assistant", subagents: [{ id: "a", title: "Old", status: "completed", input: "one", output: "done" }] },
    { role: "assistant", subagents: [{ id: "b", title: "Review", status: "running", input: "two", output: "" }] },
  ];
  const items = collect(messages, [{ id: "b", title: "Review tests", status: "completed", output: "ok" }]);
  assert.deepEqual(items.map(item => item.id), ["a", "b"]);
  assert.equal(items[1].title, "Review tests");
  assert.equal(items[1].status, "waiting");
  assert.equal(items[1].output, "ok");
});

test("a grok spawn receipt and its child session collapse to one chip", () => {
  const child = {
    id: "01a0b3bb-53d7-7443-8c1e-9cf4d65d80ce", title: "Subagent", status: "completed",
    output: "The 120-second wait finished successfully. Actual elapsed time: 120.010s.",
  };
  const spawn = {
    id: "call-b9536965-9ada-49a1-9895-96b13e586886-1", title: "Wait 120 seconds",
    type: "general-purpose", status: "completed", input: "You are a timer subagent.",
    output: "{\n  \"type\": \"Text\",\n  \"text\": \"Subagent started in background.\\nsubagent_id: 01a0b3bb-53d7-7443-8c1e-9cf4d65d80ce\\ntype: general-purpose\\ndescription: Wait 120 seconds\"\n}",
  };
  for (const records of [[child, spawn], [spawn, child]]) {
    const items = collect([{ role: "assistant", subagents: records }]);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "Wait 120 seconds");
    assert.equal(items[0].type, "general-purpose");
    assert.equal(items[0].input, "You are a timer subagent.");
    assert.match(items[0].output, /120-second wait finished/);
    assert.doesNotMatch(items[0].output, /started in background/);
  }
});

test("empty collabAgentToolCall chips are spawn calls, not agents", () => {
  const items = collect([{ role: "assistant", subagents: [
    { id: "call_509JajqTYC4DBLw1ftPIv2Kw", title: "collabAgentToolCall", status: "completed", input: "", output: "" },
    { id: "01a0b3bf-704d-7b11-87f2-43964d9f8a7c", title: "Subagent", status: "completed", input: "", output: "ciao" },
    { id: "call_OBvmFd73Oosv1b1duAB5kI6p", title: "collabAgentToolCall", status: "completed", input: "", output: "{}" },
  ] }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "01a0b3bf-704d-7b11-87f2-43964d9f8a7c");
  assert.equal(items[0].title, "Subagent");
  assert.equal(items[0].output, "ciao");
});

test("collect folds aliased history and live records into one chip", () => {
  const messages = [{ role: "assistant", subagents: [{ id: "spawn-1", title: "Explore", input: "Find it", status: "running" }] }];
  const items = collect(messages, [{ id: "child", aliases: ["spawn-1"], output: "Found", status: "completed" }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "spawn-1");
  assert.equal(items[0].input, "Find it");
  assert.equal(items[0].output, "Found");
  assert.equal(items[0].status, "waiting");
});

test("old unnamed agents get distinct localized labels without changing saved records", () => {
  const messages = [{ role: "assistant", subagents: [
    { id: "legacy-a", title: "Subagent", status: "completed", output: "First result" },
    { id: "legacy-b", title: "Subagent", status: "completed", output: "Second result" },
    { id: "legacy-c", title: "Subagent", status: "completed", output: "Third result" },
  ] }];
  const saved = JSON.stringify(messages);
  const t = key => key === "Subagent" ? "Subagente" : key;
  const labels = records => collect(records).map(item => displayTitle(item, t));
  assert.deepEqual(labels(messages), ["Subagente 1", "Subagente 2", "Subagente 3"]);
  assert.deepEqual(labels(JSON.parse(saved)), labels(messages));
  assert.equal(JSON.stringify(messages), saved);
});

test("tool progress heartbeats are not named or left active beside the real agent", () => {
  const real = { id: "toolu_agent", title: "Aspettatore e Salutatore", titleSource: "reported", status: "completed", output: "Fatto" };
  const beats = [0, 1].map((index) => ({ id: `toolu_agent-heartbeat-${index}`, title: "tool_progress", titleSource: "role",
    type: "tool_progress", status: "running", output: "", input: "" }));
  const messages = [{ role: "assistant", subagents: [real, ...beats] }];
  assert.deepEqual(collect(messages).map((item) => item.id), ["toolu_agent"]);
  assert.deepEqual(merge([real], beats[0]).map((item) => item.id), ["toolu_agent"]);
  const t = (key) => key === "Subagent" ? "Subagente" : key;
  assert.equal(displayTitle(collect(messages)[0], t), "Aspettatore e Salutatore");
});

test("streaming and alias updates keep agent order and fallback numbers stable", () => {
  let records = [];
  for (const id of ["first", "second", "third"]) {
    records = merge(records, { id, title: "Subagent", output: "Working", status: "running" });
  }
  records = merge(records, { id: "first", output: "More work" });
  records = merge(records, { id: "second-child", aliases: ["second"], output: "Done", status: "completed" });
  assert.deepEqual(records.map(item => item.id), ["first", "second", "third"]);
  const messages = [{ role: "assistant", subagents: records }];
  const items = collect(messages, [{ id: "first", output: "Done", status: "completed" }]);
  assert.deepEqual(items.map(item => item.id), ["first", "second", "third"]);
  assert.deepEqual(items.map(item => displayTitle(item)), ["Subagent 1", "Subagent 2", "Subagent 3"]);
});

test("agents with the same task title remain distinguishable during updates", () => {
  const messages = [{ role: "assistant", subagents: [
    { id: "review-a", title: "Review parser", input: "Check Claude" },
    { id: "review-b", title: "Review parser", input: "Check Codex" },
    { id: "ui", title: "Verify interface" },
  ] }];
  const items = collect(messages, [{ id: "review-a", title: "Review parser", status: "completed" }]);
  assert.deepEqual(items.map(item => displayTitle(item)), ["Review parser · 1", "Review parser · 2", "Verify interface"]);
});

test("generic completion metadata never replaces the task name", () => {
  for (const payload of [
    { title: "Subagent" },
    { title: "Explore", type: "Explore" },
    { title: "collaboration.spawn_agent" },
  ]) {
    const records = merge([{ id: "worker", title: "Verify interface", type: "Explore", input: "Test the UI", status: "running" }],
      { id: "worker", ...payload, status: "completed", output: "Done" });
    assert.equal(records[0].title, "Verify interface");
    assert.equal(records[0].status, "waiting");
  }
});

test("a fallback prompt excerpt cannot overwrite a provider name when alias records merge", () => {
  const named = { id: "child", title: "Ada", status: "running" };
  const spawn = { id: "spawn", aliases: ["child"], title: "Find and check the parser", input: "Find and check the parser" };
  for (const records of [[named, spawn], [spawn, named]]) {
    const items = collect([{ role: "assistant", subagents: records }]);
    assert.equal(items.length, 1);
    assert.equal(displayTitle(items[0]), "Ada");
    assert.equal(items[0].input, "Find and check the parser");
  }
});

test("Python task naming provenance survives aliases and generic completion metadata", () => {
  let records = merge([], { id: "child", title: "Ada", titleSource: "nickname", status: "running" });
  records = merge(records, { id: "spawn", aliases: ["child"], title: "Review parser", titleSource: "prompt" });
  records = merge(records, { id: "child", title: "Ada", titleSource: "nickname", status: "completed" });
  assert.equal(records[0].title, "Review parser");
  assert.equal(records[0].titleSource, "prompt");
  records = merge(records, { id: "spawn", title: "Audit middleware", titleSource: "task" });
  records = merge(records, { id: "child", title: "Subagent", titleSource: "generic", status: "completed" });
  assert.equal(records[0].title, "Audit middleware");
  assert.equal(records[0].titleSource, "task");
  assert.equal(normalize({ id: "bad", titleSource: "unknown" }).titleSource, undefined);
});

test("only completed subagents can be dismissed and hidden aliases stay hidden after reload and updates", () => {
  const messages = [{ role: "assistant", subagents: [
    { id: "first", title: "Subagent", status: "completed", input: "First task", output: "First result" },
    { id: "second", aliases: ["child-second"], title: "Subagent", status: "completed", output: "Second result" },
    { id: "third", title: "Subagent", status: "running" },
  ] }];
  const saved = JSON.stringify(messages);
  const items = collect(messages);
  assert.deepEqual(dismiss([], items[2]), []);
  assert.deepEqual(dismiss([], { ...items[2], status: "failed" }), []);
  const hidden = dismiss([], { ...items[1], status: "completed", resolution: { source: "llm", summary: "Verified", resolvedAt: "2026-09-27T09:00:00Z" } });
  assert.deepEqual(hidden, ["second", "child-second"]);
  assert.deepEqual(collect(messages, [], hidden).map(item => displayTitle(item)), ["Subagent 1", "Subagent 3"]);
  const reopened = collect(JSON.parse(saved), [{ id: "child-second", output: "Late update", status: "completed" }], hidden);
  assert.deepEqual(reopened.map(item => item.id), ["first", "third"]);
  assert.equal(JSON.stringify(messages), saved, "dismissal keeps every transcript record intact");
  assert.equal(collect(messages).length, 3, "dismissals remain scoped to the owning conversation");
});

test("legacy naming sends bounded metadata batches to Python and preserves transcript bodies", () => {
  const input = "x".repeat(200001), output = "Full transcript ".repeat(100000);
  const records = Array.from({ length: 40 }, (_, index) => ({
    id: `legacy-${index}`, title: "Subagent", input, output, description: `Review area ${index}`,
  }));
  const messages = [{ role: "assistant", subagents: records }];
  const requests = [];
  const request = source => {
    assert.ok(source.length < 8 * 1024 * 1024);
    const metadata = JSON.parse(source);
    requests.push(metadata);
    assert.ok(metadata.every(item => !Object.hasOwn(item, "output") && item.input.length === 200000));
    return metadata.map(item => ({ ...item, title: item.description, titleSource: "task" }));
  };
  normalizeSavedTitles(messages, request);
  assert.equal(requests.length, 2);
  assert.equal(requests.flat().length, 40);
  for (const [index, record] of records.entries()) {
    assert.equal(record.title, `Review area ${index}`);
    assert.equal(record.titleSource, "task");
    assert.equal(record.input, input);
    assert.equal(record.output, output);
  }
  normalizeSavedTitles(messages, () => assert.fail("already normalized names must not be requested again"));
});

test("subagent task, result and final answer survive streaming, aliases and JSON reload", () => {
  let records = merge([], { id: "native-child", title: "Verificare i percorsi", titleSource: "reported",
    taskSummary: "Verificare i permessi dei file allegati.", status: "running" });
  records = merge(records, { id: "/root/verificare_percorsi", aliases: ["native-child"], status: "completed",
    resultSummary: "Corretti due controlli; passano i test.", answerText: "Risultato finale senza log." });
  records = merge(records, { id: "native-child", status: "completed", title: "Subagent", titleSource: "generic",
    taskSummary: "", resultSummary: "", answerText: "" });
  const [saved] = collect([{ role: "assistant", subagents: JSON.parse(JSON.stringify(records)) }]);
  assert.equal(saved.title, "Verificare i percorsi");
  assert.equal(saved.taskSummary, "Verificare i permessi dei file allegati.");
  assert.equal(saved.resultSummary, "Corretti due controlli; passano i test.");
  assert.equal(saved.answerText, "Risultato finale senza log.");
  assert.equal(records.length, 1);
});

test("observed subagent activity survives alias updates and reload without becoming a final result", () => {
  let records = merge([], { id: "tool-child", title: "Verificare il parser", status: "running",
    taskSummary: "Verificare la gestione degli input.", activitySummary: "" });
  records = merge(records, { id: "/root/parser", aliases: ["tool-child"], status: "completed",
    activitySummary: "Observed: read parser.py; test command completed with exit code 0.",
    output: "<<<YAAM_TOOL:Command>>>private arguments<<<END_YAAM_TOOL>>>" });
  records = merge(records, { id: "tool-child", status: "completed" });
  const [restored] = collect([{ role: "assistant", subagents: JSON.parse(JSON.stringify(records)) }]);
  assert.equal(restored.activitySummary, records[0].activitySummary);
  assert.equal(restored.resultSummary, undefined);
  assert.equal(restored.answerText, undefined);
  assert.ok(normalize({ id: "long", activitySummary: "x".repeat(10000) }).activitySummary.length <= 2000);
  records = merge(records, { id: "tool-child", status: "running", taskSummary: "Controllare un nuovo caso." });
  assert.equal(records[0].activitySummary, "");
  assert.equal(records[0].output, "");
  records = merge(records, { id: "tool-child", status: "completed", activitySummary: "" });
  assert.equal(records[0].activitySummary, "", "empty means the current assignment has no captured activity");
});

test("late output invalidates an older activity digest unless Python supplies the current digest", () => {
  const old = { id: "child", status: "completed", activitySummary: "First operation.", output: "First transcript." };
  assert.equal(merge([old], { id: "child", status: "completed", output: "More operations." })[0].activitySummary, undefined);
  assert.equal(merge([old], { id: "child", status: "completed", output: "More operations.", activitySummary: "New operation." })[0].activitySummary, "New operation.");
  assert.equal(merge([old], { id: "child", status: "completed", activitySummary: "" })[0].activitySummary, "");
  const recovered = collect([{ role: "assistant", subagents: [{ id: "only-metadata", title: "collabAgentToolCall",
    status: "completed", activitySummary: "Observed file validation." }] }]);
  assert.equal(recovered.length, 1, "captured activity identifies more than an empty spawn receipt");
});

test("a previously normalized generic title can recover its task on reopening", () => {
  const original = { id: "child", title: "Subagent", titleSource: "generic", taskSummary: "Controllare i documenti", output: "Log intatto" };
  const messages = [{ role: "assistant", subagents: [original] }];
  normalizeSavedTitles(messages, source => JSON.parse(source).map(item => {
    assert.equal(item.titleSource, "generic");
    assert.equal(item.taskSummary, "Controllare i documenti");
    return { ...item, title: item.taskSummary, titleSource: "task" };
  }));
  assert.equal(displayTitle(original), "Controllare i documenti");
  assert.equal(original.output, "Log intatto");
  normalizeSavedTitles(messages, () => assert.fail("a recovered task title is stable"));
});

test("canonical task paths reused in a new CLI session do not merge or dismiss distinct native agents", () => {
  const previous = {id:"first-uuid",aliases:["/root/review"],title:"Controllare i test",titleSource:"reported",status:"completed",output:"Primo risultato"};
  const current = {id:"second-uuid",aliases:["/root/review"],title:"Controllare i test",titleSource:"reported",status:"completed",output:"Secondo risultato"};
  const messages = [{role:"assistant",subagents:[previous]}, {role:"assistant",subagents:[current]}];
  assert.equal(collect(messages).length,2);
  const hidden = dismiss([],previous);
  assert.deepEqual(hidden,["first-uuid"]);
  assert.deepEqual(collect(messages,[],hidden).map(item=>item.id),["second-uuid"]);
  assert.deepEqual(collect(messages,[],["first-uuid","/root/review"]).map(item=>item.id),["second-uuid"]);
  // A path-only event still resolves through an explicit UUID alias.
  let live = merge([],{id:"/root/review",title:"Controllare i test"});
  live = merge(live,current);
  assert.equal(live.length,1);
  const legacy={role:"assistant",subagents:[{id:"/root/review",title:"Verifica precedente",status:"completed"}]};
  assert.equal(collect([legacy,{role:"assistant",subagents:[current]}]).length,2);
  assert.equal(collect([{role:"assistant",subagents:[legacy.subagents[0],current]}]).length,1);
});

test("followup results do not inherit the previous completion summary", () => {
  const old={id:"same-child",title:"Controllare i dati",status:"completed",taskSummary:"Prima richiesta",resultSummary:"Vecchio risultato",answerText:"Prima risposta"};
  let items=merge([old],{id:"same-child",title:"Nuovo controllo",status:"running",taskSummary:"Seconda richiesta",answerText:""});
  assert.equal(items[0].resultSummary,undefined);
  assert.equal(items[0].answerText,undefined);
  items=merge(items,{id:"same-child",status:"completed",answerText:"Nuova risposta"});
  assert.equal(items[0].answerText,"Nuova risposta");
  assert.equal(items[0].resultSummary,undefined);
  const updated=merge([old],{id:"same-child",status:"completed",answerText:"Risultato aggiornato"});
  assert.equal(updated[0].resultSummary,undefined);
});

test("failure diagnostics survive updates, aliases and reload and clear on restart", () => {
  let records = merge([], { id: "native-child", title: "Read report", status: "running" });
  records = merge(records, { id: "/root/report", aliases: ["native-child"], status: "failed",
    failureReason: "FileNotFoundError: /project/report.pdf" });
  records = merge(records, { id: "native-child", status: "failed", failureReason: "" });
  const reloaded = collect([{ role: "assistant", subagents: JSON.parse(JSON.stringify(records)) }]);
  assert.equal(reloaded[0].failureReason, "FileNotFoundError: /project/report.pdf");
  records = merge(reloaded, { id: "native-child", status: "running" });
  assert.equal(records[0].failureReason, undefined);
  records = merge(records, { id: "native-child", status: "failed", failureReason: "New error" });
  assert.equal(records[0].failureReason, "New error");
  assert.equal(merge(records, { id: "native-child", status: "completed" })[0].failureReason, undefined);
});

test("late generic failure updates cannot erase an acquired cause or its uncertainty", () => {
  const { SUBAGENT_FAILURE_UNKNOWN, SUBAGENT_FAILURE_OUTPUT_PREFIX } = require("../src/renderer/js/chat-context");
  let records = merge([], { id: "child", status: "failed", failureReason: "Connection reset: request timed out" });
  records = merge(records, { id: "child", status: "failed", failureReason: SUBAGENT_FAILURE_UNKNOWN });
  records = merge(records, { id: "child", status: "failed", failureReason: SUBAGENT_FAILURE_OUTPUT_PREFIX + "Last progress" });
  assert.equal(records[0].failureReason, "Connection reset: request timed out");
  const bounded = normalize({ id: "legacy", status: "failed", failureReason: SUBAGENT_FAILURE_OUTPUT_PREFIX + "Progress ".repeat(1000) + "Last output" });
  assert.ok(bounded.failureReason.startsWith(SUBAGENT_FAILURE_OUTPUT_PREFIX));
  assert.ok(bounded.failureReason.endsWith("Last output"));
  assert.ok(bounded.failureReason.length <= 1600);
});

test("main-session root identities are not child agents, independently of title and status", () => {
  for (const identity of [
    { id: "/root" }, { id: "parent-uuid", aliases: [" /root/ "] },
    { id: "parent-uuid", agentPath: "/root" }, { id: "parent-uuid", agent_path: "/root/" },
  ]) {
    assert.equal(normalize({ ...identity, title: "Leggere allegati", titleSource: "reported", status: "failed" }), null);
  }
  for (const identity of [
    { id: "actual-child" }, { id: "actual-child", aliases: ["/root/root"] },
    { id: "/root/review", agentPath: "/root/review" },
    { id: "nested-child", agent_path: "/root/review/nested" },
  ]) {
    const item = normalize({ ...identity, title: "root", status: "failed", failureReason: "Child error" });
    assert.equal(item.id, identity.id);
    assert.equal(item.failureReason, "Child error");
  }
});

test("a late parent identity removes its live UUID record while preserving actual children", () => {
  let records = merge([], { id: "parent-uuid", title: "Subagent", status: "running" });
  records = merge(records, { id: "actual-child", aliases: ["/root/review"], title: "Verificare i test" });
  records = merge(records, { id: "parent-uuid", aliases: ["/root"], title: "root", type: "subAgentActivity" });
  assert.deepEqual(records.map((item) => item.id), ["actual-child"]);
  const legacy = [{ id: "parent-uuid", aliases: ["/root"], title: "root" }, ...records];
  assert.deepEqual(merge(legacy, null).map((item) => item.id), ["actual-child"]);
});

test("reopening excludes legacy parent chips and their partial updates without mutating stored history", () => {
  const messages = [{ role: "assistant", subagents: [
    { id: "parent-uuid", title: "root", type: "subAgentActivity", aliases: ["/root"],
      status: "failed", titleSource: "nickname", input: "", output: "" },
    { id: "child-uuid", title: "Controllare il layout", aliases: ["/root/layout"], status: "completed" },
    { id: "nested-uuid", title: "Controllare i margini", aliases: ["/root/layout/margini"], status: "completed" },
    { id: "named-root", title: "root", aliases: ["/root/root"], status: "completed" },
  ] }];
  const saved = JSON.stringify(messages);
  const live = [{ id: "parent-uuid", title: "root", status: "failed" }];
  for (const history of [messages, JSON.parse(saved)]) {
    assert.deepEqual(collect(history, live).map((item) => item.id), ["child-uuid", "nested-uuid", "named-root"]);
  }
  assert.equal(JSON.stringify(messages), saved);
  const untypedHistory = [{ role: "assistant", subagents: [{ id: "parent-uuid", title: "root" }] }];
  assert.deepEqual(collect(untypedHistory, [messages[0].subagents[0]]), []);
});

test("legacy title recovery skips root and matches returned records by identity after omission", () => {
  const parent = { id: "parent-uuid", aliases: ["/root"], title: "root" };
  const omitted = { id: "obsolete-wrapper", title: "Subagent" };
  const first = { id: "child-a", title: "Subagent", input: "Verificare i dati" };
  const second = { id: "child-b", title: "Subagent", input: "Controllare i test" };
  const messages = [{ role: "assistant", subagents: [parent, omitted, first, second] }];
  normalizeSavedTitles(messages, (source) => {
    const records = JSON.parse(source);
    assert.deepEqual(records.map((item) => item.id), ["obsolete-wrapper", "child-a", "child-b"]);
    return records.slice(1).reverse().map((item) => ({ id: item.id, title: item.input, titleSource: "task" }));
  });
  assert.equal(first.title, "Verificare i dati");
  assert.equal(second.title, "Controllare i test");
  assert.equal(parent.title, "root");
  assert.equal(omitted.title, "Subagent");
});
