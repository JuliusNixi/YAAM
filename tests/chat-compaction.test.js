const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPrompt, buildCompactionPrompt, buildCompactionPlan, buildCompactionStepPrompt, validCompaction, promptSize,
  compactionReferences, collectSubagentSummaries, plainCompactionSummary,
  usageFill, usageTone, CONTEXT_WARN_FRACTION, CONTEXT_ALERT_FRACTION,
  MAX_COMPACTION_CHUNK_CHARS, MAX_COMPACTION_SUMMARY_CHARS, MAX_COMPACTION_PROMPT_CHARS } = require("../src/renderer/js/chat-context");

test("compaction planning recovers visible answers when stored answerText is empty", () => {
  const messages = [
    { role: "user", content: "Mi chiamo Luca" },
    { role: "assistant", content: "Ciao Luca!", answerText: "", status: "complete" },
  ];
  const plan = buildCompactionPlan(messages);
  assert.deepEqual(plan.chunks.flat().map(record => [record.role, record.content]), [
    ["user", "Mi chiamo Luca"],
    ["assistant", "Ciao Luca!"],
  ]);
});

test("compacted prompts keep the summary, original archive and subsequent messages without changing history", () => {
  const messages = [
    { role: "user", content: "Old request", attachments: [{ name: "design.png", path: "/project/design.png" }] },
    { role: "assistant", content: "Tool log", answerText: "Original detailed answer", status: "complete" },
    { role: "user", content: "Latest clarification", kb: [{ kind: "file", name: "notes.md", path: "notes.md" }] },
    { role: "assistant", content: "Partial next answer", status: "cancelled" },
  ];
  const original = structuredClone(messages);
  const compact = { summary: "Use /project/design.png; preserve the agreed design.", through: 2, sourcePath: "chats/chat-test.json" };
  const prompt = buildPrompt(messages, { text: "Continue" }, undefined, compact);
  assert.match(prompt, /agreed design/);
  assert.match(prompt, /chats\/chat-test.json/);
  assert.match(prompt, /Latest clarification|notes.md/);
  assert.match(prompt, /"interrupted": true/);
  assert.doesNotMatch(prompt, /Old request|Original detailed answer|Tool log/);
  assert.match(prompt, /"content": "Continue"/);
  assert.deepEqual(messages, original);
});

test("invalid compaction checkpoints retain all previous conversation messages", () => {
  const messages = [{ role: "user", content: "Must retain me" }];
  for (const through of [-1, 0, 2, 0.5, NaN, "1"]) {
    assert.equal(Boolean(validCompaction(messages, { through, summary: "summary" })), false);
    assert.match(buildPrompt(messages, { text: "Next" }, undefined, { through, summary: "summary" }), /Must retain me/);
  }
  assert.match(buildPrompt(messages, { text: "Next" }, undefined, { through: 1, summary: " " }), /Must retain me/);
});

test("tagged attachment snapshots retain exact names and paths after their original turns are compacted", () => {
  const oldFile = { name: "caffè del delfino.pdf", path: "/project/notes/caffè del delfino.pdf" };
  const firstReport = { name: "report.pdf", path: "/project/first/report.pdf" };
  const secondReport = { name: "report.pdf", path: "/project/second/report.pdf" };
  const messages = [
    { role: "user", content: "Original upload", attachments: [oldFile, firstReport] },
    { role: "assistant", content: "Original answer" },
  ];
  const entry = {
    text: "Confronta @caffè del delfino.pdf, @/project/first/report.pdf e @/project/second/report.pdf",
    attachments: [oldFile, firstReport, secondReport],
  };
  const original = structuredClone({ messages, entry });
  const prompt = buildPrompt(messages, entry, undefined, { through: 2, summary: "Compare the uploaded documents." });
  const request = JSON.parse(prompt.split("Current user message (JSON):\n\n")[1]);
  // Each @ tag reaches the model as the attachment's full path, even after compaction.
  assert.equal(request.content, "Confronta `/project/notes/caffè del delfino.pdf`, `/project/first/report.pdf` e `/project/second/report.pdf`");
  assert.deepEqual(request.attachments, entry.attachments);
  assert.match(prompt, /An @ tag written by the user appears in the text as the attachment's full path/);
  assert.doesNotMatch(prompt, /Original upload|Original answer/);
  assert.deepEqual({ messages, entry }, original);
});

test("successive compaction uses the previous summary plus new turns and asks only for a summary", () => {
  const messages = [{ role: "user", content: "Old details" }, { role: "assistant", content: "Recent facts" }];
  const prompt = buildCompactionPrompt(messages, { through: 1, summary: "Earlier decisions" });
  assert.match(prompt, /Earlier decisions/);
  assert.match(prompt, /Recent facts/);
  assert.doesNotMatch(prompt, /Old details/);
  assert.match(prompt, /do not perform actions, call tools, execute commands/);
  assert.match(prompt, /exact local paths\/URLs/);
});

test("media payload size does not make an unnecessarily long summary appear useful", () => {
  const uri = "data:image/png;base64," + "A".repeat(3000000);
  assert.ok(promptSize(`![Generated image](${uri})`) < 100);
  assert.ok(promptSize("Long repeated summary ".repeat(100)) > promptSize(`Original answer ![](${uri})`));
});

test("summary planning omits binary literals of every MIME without changing chat or normal prompts", () => {
  const blob = "A".repeat(3000000);
  const sources = [
    `![Generated image](data:image/png;base64,${blob})`,
    `\`\`\`html\n<img src="data:image/png;base64,${blob}">\n<p>Keep this exact decision.</p>\n\`\`\``,
    `Inline literal \`data:application/pdf;base64,${blob}\` plus /project/report.pdf`,
    `$$\text{data:audio/wav;base64,${blob}}$$`,
    `<a href="data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${blob}">Download</a>`,
  ];
  const messages = sources.map(content => ({ role: "assistant", content, status: "complete" }));
  const before = structuredClone(messages);
  const plan = buildCompactionPlan(messages);
  assert.equal(plan.through, messages.length);
  assert.equal(plan.total, 1);
  const encoded = JSON.stringify(plan.chunks);
  assert.ok(encoded.length < 3000);
  assert.doesNotMatch(encoded, /A{100}/);
  assert.match(encoded, /Keep this exact decision/);
  assert.match(encoded, /\/project\/report.pdf/);
  for (let i = 0; i < messages.length; i++) assert.match(encoded, new RegExp(`original message ${i + 1}`));
  assert.deepEqual(messages, before);
  assert.match(buildPrompt(messages.slice(1, 2), { text: "Continue" }), /A{1000}/,
    "normal requests retain their existing shared media-normalization semantics");
});

test("long nonbinary HTML and source code are fully preserved in ordered bounded chunks", () => {
  const html = '<div class="result">Preserve this calculation & its requirements.</div>\n'.repeat(6000);
  const code = "const decision = 'Keep exact filenames';\n".repeat(3000);
  const messages = [{ role: "user", content: "Do not lose my first constraint." },
    { role: "assistant", content: html, status: "complete" }, { role: "user", content: code }];
  const plan = buildCompactionPlan(messages);
  assert.ok(plan.total > 5);
  assert.equal(plan.total, plan.chunks.length);
  const records = plan.chunks.flat();
  for (const [i, message] of messages.entries()) {
    assert.equal(records.filter(record => record.messageIndex === i).map(record => record.content).join(""), message.content);
  }
  for (const [index, chunk] of plan.chunks.entries()) {
    assert.ok(JSON.stringify(chunk).length <= MAX_COMPACTION_CHUNK_CHARS);
    assert.ok(buildCompactionStepPrompt(chunk, "Previous concise summary", index, plan.total).length <= MAX_COMPACTION_PROMPT_CHARS);
  }
  assert.throws(() => buildCompactionPrompt(messages), /multiple compaction steps/,
    "the legacy single-call API must not accidentally replay an oversized history");
});

test("chunk limits measure serialized JSON and splitting preserves Unicode and escaped text exactly", () => {
  const text = ('🐬 "quoted" \\ path\n\t\u0000 '.repeat(16000));
  const messages = [{ role: "user", content: text }];
  const plan = buildCompactionPlan(messages);
  assert.ok(plan.total > 1);
  assert.equal(plan.chunks.flat().map(record => record.content).join(""), text);
  for (const chunk of plan.chunks) {
    assert.ok(JSON.stringify(chunk).length <= MAX_COMPACTION_CHUNK_CHARS);
    for (const record of chunk) {
      assert.doesNotMatch(record.content, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
      assert.equal(JSON.parse(JSON.stringify(record)).content, record.content);
    }
  }
});

test("large previous summaries are chunked without truncation and compacted source turns stay excluded", () => {
  const previous = "Earlier fact that remains relevant. ".repeat(5000);
  const messages = [{ role: "user", content: "Already summarized prefix" }, { role: "assistant", content: "New details" }];
  const plan = buildCompactionPlan(messages, { through: 1, summary: previous });
  assert.equal(plan.previousSummary, undefined);
  const records = plan.chunks.flat();
  assert.equal(records.filter(record => record.role === "previous-summary").map(record => record.content).join(""), previous);
  assert.equal(records.at(-1).content, "New details");
  assert.doesNotMatch(JSON.stringify(records), /Already summarized prefix/);
  const small = buildCompactionPlan(messages, { through: 2, summary: "Current complete summary" });
  assert.equal(small.previousSummary, "Current complete summary");
  assert.deepEqual(small.chunks, [[]]);
  assert.match(buildCompactionStepPrompt(small.chunks[0], small.previousSummary), /Current complete summary/);
});

test("large reference arrays and correspondence preserve every nonbinary field across chunks", () => {
  const attachments = Array.from({ length: 800 }, (_, i) => ({ name: `Document ${i}`, path: `/project/archive/${i}/` + "long-directory/".repeat(20) + "report.pdf" }));
  const kb = [{ kind: "file", name: "Final notes", path: "preserve/final-notes.md" }];
  const message = { role: "user", content: "Use the following references", attachments, kb };
  const mail = [{ direction: "received", chat: "Delfino42", status: "complete", content: "Correspondence fact. ".repeat(5000) }];
  const before = structuredClone({ message, mail });
  const plan = buildCompactionPlan([message], null, undefined, mail);
  const records = plan.chunks.flat();
  const refs = records.filter(record => record.referenceKind === "attachments").map(record => record.content).join("");
  assert.deepEqual(JSON.parse(refs), attachments);
  assert.deepEqual(JSON.parse(records.find(record => record.referenceKind === "knowledgeBase").content), kb);
  assert.equal(records.filter(record => record.role === "correspondence").map(record => record.content).join(""), mail[0].content);
  assert.ok(records.filter(record => record.role === "correspondence").every(record => record.chat === "Delfino42"));
  assert.deepEqual({ message, mail }, before);
  assert.ok(plan.chunks.every(chunk => JSON.stringify(chunk).length <= MAX_COMPACTION_CHUNK_CHARS));
});

test("summary-only binary removal supports wrapped and escaped URIs without consuming following prose", () => {
  const line = "A".repeat(76);
  const content = `\`\`\`html\n<img src="data:image/png;base64,${line}\n${line}\nAA==">\n\`\`\`\n` +
    `data:image\\/png;base64,AAAA ThisVeryLongNonbinaryIdentifierMustRemainExactlyAsWritten\n` +
    `data:image/png;base64,${line}\nLongNonbinaryIdentifierThatMustRemain here are ordinary words.`;
  const plan = buildCompactionPlan([{ role: "assistant", content }]);
  const output = plan.chunks.flat().map(record => record.content).join("");
  assert.doesNotMatch(output, /A{20}|AA==/);
  assert.match(output, /ThisVeryLongNonbinaryIdentifierMustRemainExactlyAsWritten/);
  assert.match(output, /LongNonbinaryIdentifierThatMustRemain here are ordinary words/);
});

test("step prompts stay within budget and reject oversized intermediate summaries explicitly", () => {
  const plan = buildCompactionPlan([{ role: "user", content: "x".repeat(100000) }]);
  const previous = '"\\\n'.repeat(1900);
  assert.ok(JSON.stringify(previous).length <= MAX_COMPACTION_SUMMARY_CHARS);
  const prompt = buildCompactionStepPrompt(plan.chunks[0], previous, 0, plan.total);
  assert.ok(prompt.length <= MAX_COMPACTION_PROMPT_CHARS);
  assert.match(prompt, /do not perform actions, call tools, execute commands, inspect files/);
  assert.doesNotMatch(prompt, /Read relevant files|Continue this conversation and answer/);
  assert.throws(() => buildCompactionStepPrompt([], '"'.repeat(7000)), /prompt budget/);
  assert.throws(() => buildCompactionStepPrompt([{ content: "x".repeat(MAX_COMPACTION_CHUNK_CHARS) }]), /prompt budget/);
  assert.throws(() => buildCompactionStepPrompt([], "summary", 1, 1), /Invalid compaction step/);
});

test("context ring color follows the used fraction at 50% and 80% for any window", () => {
  assert.equal(CONTEXT_WARN_FRACTION, 0.5);
  assert.equal(CONTEXT_ALERT_FRACTION, 0.8);
  for (const total of [10000, 200000, 1000000]) {
    for (const [used, tone] of [[0, "ok"], [1, "ok"], [total / 2 - 1, "ok"],
      [total / 2, "warn"], [total * 0.8 - 1, "warn"], [total * 0.8, "alert"],
      [total, "alert"], [total * 2, "alert"]]) {
      assert.equal(usageTone(used, total), tone, `${used}/${total}`);
      assert.equal(usageFill(used, total), Math.min(1, used / total));
    }
  }
  assert.equal(usageTone(87000, 258400), "ok");
  for (const [used, total] of [[820, 0], [820, null], [820, undefined], [820, NaN],
    [820, Infinity], [-1, 200000], [NaN, 200000]]) {
    assert.equal(usageFill(used, total), 0);
    assert.equal(usageTone(used, total), "");
  }
});


test("provider control records never enter regular or YAAM summary prompts", () => {
  const messages = [
    { role: "user", content: "Keep the agreed design." },
    { role: "assistant", status: "complete", content: "Use blue." },
    { role: "assistant", kind: "provider_compact", status: "complete", content: "NATIVE CONTROL OUTPUT", answerText: "NATIVE CONTROL ANSWER" },
  ];
  const prompt = buildPrompt(messages, { text: "Continue" });
  assert.doesNotMatch(prompt, /NATIVE CONTROL/);
  const plan = buildCompactionPlan(messages);
  assert.doesNotMatch(JSON.stringify(plan), /NATIVE CONTROL/);
  assert.match(prompt, /Use blue/);
});

test("compaction recovers exact files and user tags from all original turns after a legacy checkpoint", () => {
  const messages = [
    { role: "user", content: "Consult @gatto", attachments: [{ name: "Sources", path: "/project/sources", kind: "folder" }],
      kb: [{ name: "Rules", path: "rules.md", kind: "file" }], chatTargets: [{ id: "chat-peer", identifierLabel: "gatto" }] },
    { role: "assistant", answerText: 'Saved :codex-file-citation{path="/project/outputs/report.pdf" purpose="output"}\n' +
      '\ue200visualize\ue202{"path":"/project/outputs/chart.html"}\ue201\n' +
      '![Diagram](data:image/png;base64,AAAA "/project/outputs/diagram.png")',
      content: '<<<YAAM_TOOL:shell>>>\n/private/incidental.pdf\n<<<END_YAAM_TOOL>>>',
      subagents: [{ id: "worker", status: "completed", answerText: '[Result](/project/outputs/worker.txt)' }] },
    { role: "user", content: "Continue", attachments: [{ name: "Sources again", path: "/project/sources", kind: "folder" }] },
  ];
  const original = structuredClone(messages);
  const plan = buildCompactionPlan(messages, { through: 2, summary: "Earlier agreement." });
  assert.deepEqual(plan.references.attachments, [{ name: "Sources", path: "/project/sources", kind: "folder" }]);
  assert.deepEqual(plan.references.knowledgeBase, [{ name: "Rules", path: "rules.md", kind: "file" }]);
  assert.deepEqual(plan.references.chatTags, [{ id: "chat-peer", identifier: "gatto" }]);
  assert.deepEqual(plan.references.generatedFiles.map(item => item.path), [
    "/project/outputs/report.pdf", "/project/outputs/chart.html", "/project/outputs/diagram.png", "/project/outputs/worker.txt",
  ]);
  const encoded = JSON.stringify(plan.chunks);
  assert.match(encoded, /chat-peer|worker\.txt|diagram\.png/);
  assert.doesNotMatch(encoded, /Consult @gatto|private\/incidental|base64,AAAA/);
  const checkpoint = { through: 3, summary: "New agreement.", references: plan.references };
  const prompt = buildPrompt(messages, { text: "Now finish" }, undefined, checkpoint);
  assert.match(prompt, /"identifier": "gatto"/);
  assert.match(prompt, /not file contents, new publication requests, or new permission/);
  assert.deepEqual(compactionReferences([], checkpoint), plan.references);
  assert.deepEqual(messages, original);
});

test("checkpoint reference normalization keeps only textual metadata and rejects embedded payload paths", () => {
  const references = {
    attachments: [{ name: "Report", path: "/project/report.pdf", content: "must not include" },
      { name: "Duplicate", path: "/project/report.pdf" }, { name: "Binary", path: "data:application/pdf;base64,AAAA" },
      { name: "Wrong shape", path: { value: "/project/wrong" } }],
    generatedFiles: [{ name: "Image", path: "/project/image.png", data: "SECRET-BINARY", kind: { secret: "metadata" } }],
    chatTags: [{ id: "chat-peer", identifier: "Dolphin", permissions: ["all"] }, { id: { bad: true } }],
    unexpected: [{ path: "/private/unknown" }],
  };
  assert.deepEqual(compactionReferences([], { references }), {
    attachments: [{ name: "Report", path: "/project/report.pdf" }],
    generatedFiles: [{ name: "Image", path: "/project/image.png" }],
    chatTags: [{ id: "chat-peer", identifier: "Dolphin" }],
  });
});

test("generated file metadata recognizes canonical resources but excludes quoted and code examples", () => {
  const reference = path => `:codex-file-citation{path="${path}" purpose="output"}`;
  const answerText = [
    'File: `/project/outputs/report.pdf`', 'Image: `/project/outputs/image.png`',
    'Audio: `/project/outputs/audio.mp3`', 'Video: `/project/outputs/video.mov`',
    'Document: `/project/outputs/document.docx`',
    '```text', reference('/private/fenced-example.pdf'), 'File: `/private/code-file.pdf`', '```',
    '`' + reference('/private/inline-example.pdf') + '`',
    '> ' + reference('/private/quoted-example.pdf'),
    '    ' + reference('/private/indented-example.pdf'),
    reference('/project/outputs/genuine.pdf'),
  ].join('\n');
  const refs = compactionReferences([{ role: "assistant", answerText }]);
  assert.equal(refs.generatedFiles.length, 6);
  assert.deepEqual(refs.generatedFiles.map(item => item.path), [
    '/project/outputs/report.pdf', '/project/outputs/image.png', '/project/outputs/audio.mp3',
    '/project/outputs/video.mov', '/project/outputs/document.docx', '/project/outputs/genuine.pdf',
  ]);
  assert.doesNotMatch(JSON.stringify(refs), /\/private\//);
});

test("subagent compaction deduplicates native aliases and includes only completed results without activity logs", () => {
  const messages = [{ role: "assistant", content: "Visible answer", subagents: [
    { id: "spawn-one", title: "Check parser", titleSource: "reported", input: "Inspect token parser", status: "running" },
    { id: "child-one", aliases: ["spawn-one"], title: "Subagent", titleSource: "generic", status: "completed",
      answerText: "Fixed counters; parser checks passed.", output: "SECRET TOOL AND REASONING" },
    { id: "failed", taskSummary: "Review permissions", resultSummary: "Must not claim success", status: "failed" },
    { id: "busy", taskSummary: "Verify rendering", resultSummary: "Unconfirmed interim result", status: "running" },
  ] }];
  const original = structuredClone(messages);
  const records = collectSubagentSummaries(messages);
  assert.equal(records.length, 3);
  assert.deepEqual(records[0], { id: "spawn-one", title: "Check parser", task: "Inspect token parser", status: "waiting", nativeStatus: "completed", needsReview: true,
    aliases: ["child-one"], result: "Fixed counters; parser checks passed." });
  assert.equal(records[1].result, undefined);
  assert.equal(records[2].result, undefined);
  assert.deepEqual(collectSubagentSummaries(messages, { completedOnly: true }).map(item => item.id), ["spawn-one", "failed"]);
  const plan = buildCompactionPlan(messages, { through: 1, summary: "Old checkpoint with no subagent coverage." });
  assert.equal(plan.chunks.flat().filter(record => record.role === "subagent").length, 3);
  assert.doesNotMatch(JSON.stringify(plan), /SECRET TOOL|Must not claim success|Unconfirmed interim result/);
  assert.deepEqual(messages, original);
});

test("legacy subagent activity requires the shared answer parser and task/result memories remain small", () => {
  const messages = [{ role: "assistant", subagents: [
    { id: "legacy", title: "Review", status: "completed", input: "Requested scope. ".repeat(200),
      output: "<<<YAAM_THINK>>>private<<<END_YAAM_THINK>>>Final result" },
    { id: "large", status: "completed", taskSummary: "Small request", resultSummary: "Outcome. ".repeat(1000) },
  ] }];
  const withoutParser = collectSubagentSummaries(messages);
  assert.equal(withoutParser[0].result, undefined);
  const withParser = collectSubagentSummaries(messages, { answerText: text => text === messages[0].subagents[0].output ? "Final result" : text });
  assert.equal(withParser[0].result, "Final result");
  assert.ok(withParser[0].task.length <= 800);
  assert.match(withParser[0].task, /\[truncated\]$/);
  assert.ok(withParser[1].result.length <= 1600);
  assert.match(withParser[1].result, /\[truncated\]$/);
});

test("new subagent ledgers omit archived identities while preserving historical summary prose", () => {
  const old = { id: "archived-child", title: "Vecchia verifica", status: "completed", resultSummary: "Old result" };
  const messages = [
    { role: "assistant", subagents: [old, { id: "visible-child", title: "Verifica attuale", status: "running" }] },
    { role: "assistant", subagents: [{ ...old, archived: true }] },
  ];
  const before = JSON.stringify(messages);
  assert.deepEqual(collectSubagentSummaries(messages).map(item => item.id), ["visible-child"]);
  const plan = buildCompactionPlan(messages, { through: 1, summary: "Historical mention of archived-child remains prose." });
  assert.equal(plan.previousSummary, "Historical mention of archived-child remains prose.");
  assert.deepEqual(plan.chunks.flat().filter(item => item.role === "subagent").map(item => item.id), ["visible-child"]);
  assert.equal(JSON.stringify(messages), before);
  for (const flag of [{ archivedAt: "2026-10-01" }, { hidden: true }]) {
    assert.equal(collectSubagentSummaries([{ role: "assistant", subagents: [{ ...old, ...flag }] }]).length, 0);
  }
  const oldLedger = { through: 1, summary: "Decisione storica.\n\n[YAAM subagent ledger]\n" +
    JSON.stringify([{ id: old.id, result: "OLD_PRIVATE_RESULT" }, { id: "visible-child", result: "Saved visible result" }]) };
  for (const text of [buildPrompt(messages, { text: "Continua" }, undefined, oldLedger),
    buildCompactionPlan(messages, oldLedger).previousSummary]) {
    assert.doesNotMatch(text, /OLD_PRIVATE_RESULT/);
    assert.match(text, /Decisione storica/);
    assert.match(text, /Saved visible result/);
  }
});

test("YAAM compaction preserves subagent assignments and factual activity without raw logs", () => {
  const agent = { id: "tool-only", title: "Verificare gli input", status: "completed",
    taskSummary: "Verificare i casi limite di parser.py.", answerText: "",
    activitySummary: "Observed operations: read parser.py; test command completed with exit code 0. Task outcome not independently confirmed.",
    output: "<<<YAAM_THINK>>>PRIVATE_REASONING<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:exec_command>>>RAW_COMMAND_AND_OUTPUT<<<END_YAAM_TOOL>>>" };
  const messages = [{ role: "assistant", content: "", subagents: [agent] }];
  const before = JSON.stringify(messages);
  const [memory] = collectSubagentSummaries(messages, { completedOnly: true });
  assert.equal(memory.task, agent.taskSummary);
  assert.equal(memory.activity, agent.activitySummary);
  assert.equal(memory.result, undefined, "a completed agent with no final answer is not proof of task success");
  const plan = buildCompactionPlan(messages, { through: 1, summary: "An earlier checkpoint without child coverage." });
  const record = plan.chunks.flat().find(item => item.role === "subagent");
  const metadata = JSON.parse(record.content);
  assert.equal(metadata.id, memory.id);
  assert.equal(metadata.title, memory.title);
  assert.equal(metadata.status, memory.status);
  assert.equal(metadata.task, memory.task);
  assert.equal(metadata.activity, memory.activity);
  const prompt = buildCompactionStepPrompt(plan.chunks[0]);
  assert.match(prompt, /For every unarchived subagent preserve id, title, task/);
  assert.match(prompt, /read_subagent or get_subagent_summaries/);
  assert.doesNotMatch(prompt, /PRIVATE_REASONING|RAW_COMMAND_AND_OUTPUT/);
  assert.equal(JSON.stringify(messages), before);
  const withResult = collectSubagentSummaries([{ role: "assistant", subagents: [{ ...agent, resultSummary: "The new input tests passed." }] }])[0];
  assert.equal(withResult.activity, agent.activitySummary);
  assert.equal(withResult.result, "The new input tests passed.", "MCP result and observed operations have separate provenance");
});

test("legacy activity uses the canonical Python callback without exposing raw logs or inventing reasoning-only work", () => {
  const legacy = { id: "legacy-tools", title: "Esaminare i file", status: "completed", taskSummary: "Verificare i file.",
    output: "<<<YAAM_TOOL:Read>>>RAW_FILE_CONTENTS<<<END_YAAM_TOOL>>>" };
  const thinking = { id: "reasoning-only", status: "completed", taskSummary: "Analizzare il problema.",
    output: "<<<YAAM_THINK>>>PRIVATE_PLAN<<<END_YAAM_THINK>>>" };
  const calls = [];
  const activitySummary = source => {
    calls.push(source);
    return source === legacy.output ? "Observed read operation; no final task result captured." : "";
  };
  const records = collectSubagentSummaries([{ role: "assistant", subagents: [legacy, thinking] }], { completedOnly: true, activitySummary });
  assert.deepEqual(calls, [legacy.output, thinking.output]);
  assert.equal(records[0].activity, "Observed read operation; no final task result captured.");
  assert.equal(records[0].result, undefined);
  assert.equal(records[1].activity, undefined);
  assert.equal(records[1].result, undefined);
  assert.equal(records[1].task, thinking.taskSummary);
  assert.doesNotMatch(JSON.stringify(records), /RAW_FILE_CONTENTS|PRIVATE_PLAN|YAAM_TOOL|YAAM_THINK/);
});

test("explicit empty activity and resumed assignments never recover tools from a previous assignment", () => {
  const previous = { id: "resumed", status: "completed", taskSummary: "First assignment.",
    activitySummary: "Old operation.", resultSummary: "Old outcome.", output: "Old transcript." };
  const latest = { id: "resumed", status: "completed", taskSummary: "Second assignment.", activitySummary: "", output: previous.output };
  const forbidden = () => assert.fail("explicit empty digest must not reparse an old transcript");
  const messages = [ { role: "assistant", subagents: [previous] },
    { role: "assistant", subagents: [{ id: previous.id, status: "running" }, latest] } ];
  const [record] = collectSubagentSummaries(messages, { completedOnly: true, answerText: () => "", activitySummary: forbidden });
  assert.equal(record.task, "Second assignment.");
  assert.equal(record.activity, undefined);
  assert.equal(record.result, undefined);
  const [explicit] = collectSubagentSummaries([{ role: "assistant", subagents: [{...previous, activitySummary: ""}] }], { activitySummary: forbidden });
  assert.equal(explicit.activity, undefined);
});

test("tool-only followups never recover a previous assignment's visible answer from the full transcript", () => {
  const { merge } = require("../src/renderer/js/chat-subagents");
  const id = "resumed-native-child";
  const oldOutput = "Previous final response.\n<<<YAAM_TOOL:Read>>>old-file<<<END_YAAM_TOOL>>>";
  let saved = merge([], { id, status: "completed", taskSummary: "Old task.",
    resultSummary: "Old result.", answerText: "Previous final response.", activitySummary: "Old operation.", output: oldOutput });
  saved = merge(saved, { id, status: "running", taskSummary: "New task.", answerText: "", activitySummary: "", output: oldOutput });
  saved = merge(saved, { id, status: "completed", answerText: "", activitySummary: "New observed operation; no task outcome established.",
    output: oldOutput + "\n<<<YAAM_TOOL:Read>>>new-file<<<END_YAAM_TOOL>>>" });
  const messages = [{ role: "assistant", subagents: JSON.parse(JSON.stringify(saved)) }];
  const answerText = () => "Previous final response.";
  const [record] = collectSubagentSummaries(messages, { completedOnly: true, answerText });
  assert.equal(record.task, "New task.");
  assert.equal(record.activity, "New observed operation; no task outcome established.");
  assert.equal(record.result, undefined);
  const [compacted] = buildCompactionPlan(messages, null, answerText).chunks.flat().filter(item => item.role === "subagent");
  assert.equal(JSON.parse(compacted.content).result, undefined);
  assert.doesNotMatch(compacted.content, /Previous final response|Old result|Old operation/);
  messages[0].subagents[0].resultSummary = "Explicitly confirmed new result.";
  assert.equal(collectSubagentSummaries(messages, { answerText })[0].result, "Explicitly confirmed new result.");
});

test("reused canonical paths never collapse distinct native subagent summaries between turns", () => {
  const messages = [
    { role: "assistant", subagents: [{ id: "uuid-first", aliases: ["/root/review"], title: "Review parser", status: "completed",
      taskSummary: "Review parser", resultSummary: "Parser verified." }] },
    { role: "assistant", subagents: [{ id: "uuid-second", aliases: ["/root/review"], title: "Review renderer", status: "completed",
      taskSummary: "Review renderer", resultSummary: "Renderer verified." }] },
  ];
  const summaries = collectSubagentSummaries(messages, { completedOnly: true });
  assert.deepEqual(summaries.map(item => [item.id, item.result]), [
    ["uuid-first", "Parser verified."], ["uuid-second", "Renderer verified."],
  ]);
  assert.equal(buildCompactionPlan(messages).chunks.flat().filter(item => item.role === "subagent").length, 2);
  // The same native identity may still appear in snapshots of several turns.
  messages.push({ role: "assistant", subagents: [{ id: "uuid-first", status: "completed", resultSummary: "Parser follow-up verified." }] });
  const updated = collectSubagentSummaries(messages);
  assert.equal(updated.length, 2);
  assert.equal(updated.find(item => item.id === "uuid-first").result, "Parser follow-up verified.");
});

test("path-only reports join their native spawn in the same turn and keep the native summary identity", () => {
  const report = { id: "/root/review", title: "Inspect token usage", titleSource: "reported", taskSummary: "Inspect token usage", status: "running" };
  const spawn = { id: "uuid-new", aliases: ["/root/review"], title: "Subagent", status: "completed", resultSummary: "Usage fixed." };
  for (const subagents of [[report, spawn], [spawn, report]]) {
    const records = collectSubagentSummaries([{ role: "assistant", subagents }]);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, "uuid-new");
    assert.equal(records[0].title, "Inspect token usage");
  }
  const history = [
    { role: "assistant", subagents: [{ ...report, status: "completed", resultSummary: "Old path-only work." }] },
    { role: "assistant", subagents: [report, spawn] },
  ];
  const records = collectSubagentSummaries(history);
  assert.equal(records.length, 2);
  assert.equal(records[0].result, "Old path-only work.");
  assert.equal(records[1].id, "uuid-new");
  const ambiguous = collectSubagentSummaries([{ role: "assistant", subagents: [
    spawn, { ...spawn, id: "uuid-another", resultSummary: "Different work." }, report,
  ] }]);
  assert.equal(ambiguous.length, 3);
  assert.ok(ambiguous.some(item => item.id === "uuid-new"));
  assert.ok(ambiguous.some(item => item.id === "uuid-another"));
});

test("resumed subagents replace old result summaries with the new final answer", () => {
  const old = { id: "same-native-agent", title: "Review", status: "completed", taskSummary: "Check parser",
    resultSummary: "Old result summary.", answerText: "Old final answer.", output: "Old visible output." };
  const messages = [
    { role: "assistant", subagents: [old] },
    { role: "assistant", subagents: [{ id: old.id, status: "completed", answerText: "New final answer." }] },
  ];
  assert.equal(collectSubagentSummaries(messages)[0].result, "New final answer.");
  const restarted = [
    { role: "assistant", subagents: [old] },
    { role: "assistant", subagents: [{ id: old.id, status: "running" }] },
    { role: "assistant", subagents: [{ id: old.id, status: "completed" }] },
  ];
  assert.equal(collectSubagentSummaries(restarted)[0].result, undefined);
  restarted[2].subagents[0].answerText = "Fresh result after restart.";
  assert.equal(collectSubagentSummaries(restarted)[0].result, "Fresh result after restart.");
  assert.doesNotMatch(JSON.stringify(buildCompactionPlan(restarted)), /Old result summary|Old final answer|Old visible output/);
});

test("compaction keeps sent and received messages tied to unique chat identities across checkpoints", () => {
  const correspondence = [
    { id: "mail-1", direction: "sent", chat: "same-name", chatId: "peer-a", sourceId: "ours", targetId: "peer-a", status: "complete", content: "Review parser." },
    { id: "mail-2", direction: "received", chat: "same-name", chatId: "peer-b", sourceId: "peer-b", targetId: "ours", status: "pending", content: "Review received." },
  ];
  const plan = buildCompactionPlan([{ role: "user", content: "Already compacted" }], { through: 1, summary: "Checkpoint" }, undefined, correspondence);
  const records = plan.chunks.flat().filter(record => record.role === "correspondence");
  assert.deepEqual(records.map(({ id, chatId, sourceId, targetId }) => ({ id, chatId, sourceId, targetId })),
    correspondence.map(({ id, chatId, sourceId, targetId }) => ({ id, chatId, sourceId, targetId })));
  const prompt = buildCompactionStepPrompt(plan.chunks[0], plan.previousSummary);
  assert.match(prompt, /a display name alone is insufficient/);
  assert.match(prompt, /For every unarchived subagent preserve id, title, task/);
  assert.match(prompt, /Do not include reasoning, tool calls, tool logs, or file contents/);
});

test("saved summaries remain plain text with original artifact paths and no embedded file bodies", () => {
  const summary = 'Decision: keep the agreed structure.\n' +
    ':codex-file-citation{path="/project/report.pdf" purpose="output"}\n' +
    '\ue200visualize\ue202{"path":"/project/chart.html"}\ue201\n' +
    '![diagram](/project/image.png)\n' +
    'data:application/pdf;base64,' + "A".repeat(1000) + '\n' +
    '```python\nraise RuntimeError("embedded file body")\n```\n' +
    '<script>window.secretPayload = 7</script>\n' +
    '```text\nKeep this plain-language outcome.\n```';
  const result = plainCompactionSummary(summary);
  assert.match(result, /Decision: keep the agreed structure/);
  assert.match(result, /\/project\/report.pdf/);
  assert.match(result, /\/project\/chart.html/);
  assert.match(result, /\/project\/image.png/);
  assert.match(result, /Keep this plain-language outcome/);
  assert.doesNotMatch(result, /A{100}|base64,|codex-file-citation|\ue200|!\[|```|RuntimeError|secretPayload|<script/);
  for (const source of ['```js\nconst codeBody = true;', '```html\n<p>codeBody</p>\n````',
    '<html><body>codeBody</body></html>', '<script>codeBody']) {
    assert.doesNotMatch(plainCompactionSummary(source), /codeBody|```|<html|<script/);
  }
  assert.equal(plainCompactionSummary('![image](data:image/png;base64,AAAA "/project/generated.png")'),
    "File reference: /project/generated.png (image)");
  assert.doesNotMatch(plainCompactionSummary('<img src="/project/image.png">'), /<img/);
  const legacy = '<<<YAAM_THINK>>>private<<<END_YAAM_THINK>>>Retain this decision.';
  assert.equal(plainCompactionSummary(legacy), "");
  assert.equal(plainCompactionSummary(legacy, () => "Retain this decision."), "Retain this decision.");
});

test("failed subagent diagnostics survive YAAM compaction without unconfirmed results", () => {
  const messages = [{ role: "assistant", content: "Finished main task", subagents: [
    { id: "failed", status: "failed", taskSummary: "Read report", failureReason: "Progress. ".repeat(1000) + "FileNotFoundError: /project/report.pdf",
      resultSummary: "Unconfirmed success", output: "PRIVATE TOOL AND REASONING" },
  ] }];
  const summary = collectSubagentSummaries(messages, { completedOnly: true })[0];
  assert.match(summary.failureReason, /FileNotFoundError: \/project\/report\.pdf$/);
  assert.ok(summary.failureReason.length <= 1600);
  assert.equal(summary.result, undefined);
  assert.match(JSON.stringify(buildCompactionPlan(messages)), /FileNotFoundError/);
  assert.doesNotMatch(JSON.stringify(buildCompactionPlan(messages)), /PRIVATE TOOL|Unconfirmed success/);
});

test("legacy failed records recover only the last error tool using the canonical Python parser", () => {
  const { execFileSync } = require("node:child_process");
  const parseTranscript = source => JSON.parse(execFileSync("python3", ["-c",
    "import json,sys; from engine.transcript import parse_transcript; print(json.dumps(parse_transcript(sys.stdin.read())))"],
    { cwd: require("node:path").resolve(__dirname, ".."), input: source, encoding: "utf8" }));
  const output = "<<<YAAM_THINK>>>PRIVATE REASONING<<<END_YAAM_THINK>>>\n" +
    "<<<YAAM_TOOL:Shell>>>PRIVATE COMMAND<<<END_YAAM_TOOL>>>\n" +
    "<<<YAAM_TOOL:Result · Shell>>>PRIVATE RESULT<<<END_YAAM_TOOL>>>\n" +
    "<<<YAAM_TOOL:Error · Shell>>>\n```text\nProgress\nTraceback: FINAL_FAILURE_REASON\n```\n<<<END_YAAM_TOOL>>>";
  const messages = [{ role: "assistant", subagents: [{ id: "legacy", status: "failed", output }] }];
  const records = collectSubagentSummaries(messages, { completedOnly: true, parseTranscript });
  assert.match(records[0].failureReason, /Traceback: FINAL_FAILURE_REASON$/);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|not captured/);
  global.window = { YAAMLlmOutput: { parseTranscript } };
  try { assert.match(JSON.stringify(buildCompactionPlan(messages)), /FINAL_FAILURE_REASON/); }
  finally { delete global.window; }
});

test("unconfirmed failed output keeps its qualification and latest lines after truncation", () => {
  const messages = [{ role: "assistant", subagents: [{ id: "failed", status: "failed",
    answerText: "Earlier progress. ".repeat(2000) + "Last visible progress." }] }];
  const summary = collectSubagentSummaries(messages, { completedOnly: true })[0];
  assert.match(summary.failureReason, /^Last captured output \(failure cause not independently confirmed\): /);
  assert.match(summary.failureReason, /Last visible progress\.$/);
  assert.ok(summary.failureReason.length <= 1600);
  messages.push({ role: "assistant", subagents: [{ id: "failed", status: "running" }] });
  messages.push({ role: "assistant", subagents: [{ id: "failed", status: "failed" }] });
  assert.equal(collectSubagentSummaries(messages, { completedOnly: true })[0].failureReason, "[Failure reason not captured by the provider]");
});

test("visible failure and next-turn memory recover late evidence despite an old placeholder", () => {
  const { subagentFailureReason, SUBAGENT_FAILURE_UNKNOWN } = require("../src/renderer/js/chat-context");
  const { spawnSync } = require("node:child_process");
  const parseTranscript = source => {
    const result = spawnSync("python3", ["-c", "import json,sys; from engine.transcript import parse_transcript; print(json.dumps(parse_transcript(sys.stdin.read())))"], { cwd: require("node:path").resolve(__dirname, ".."), input: source, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const item = { id: "child", status: "failed", failureReason: SUBAGENT_FAILURE_UNKNOWN,
    output: "<<<YAAM_THINK>>>PRIVATE_THINK<<<END_YAAM_THINK>>>" +
      "<<<YAAM_TOOL:Shell>>>PRIVATE_CALL<<<END_YAAM_TOOL>>>" +
      "<<<YAAM_TOOL:Error · Shell>>>`ConnectionError: provider disconnected`<<<END_YAAM_TOOL>>>" };
  const reason = subagentFailureReason(item, { parseTranscript });
  assert.equal(reason, "ConnectionError: provider disconnected");
  const messages = [{ role: "assistant", subagents: [item] }, { role: "assistant", subagents: [{...item, output:"", failureReason:reason}] },
    { role: "assistant", subagents: [{...item, output:""}] }];
  assert.equal(collectSubagentSummaries(messages, {completedOnly:true, parseTranscript})[0].failureReason, reason);
  const recovered = {...item, output:item.output + "\nRecovered the tool error and completed the checks."};
  assert.equal(subagentFailureReason(recovered, {parseTranscript}),
    "Last captured output (failure cause not independently confirmed): Recovered the tool error and completed the checks.");
  assert.equal(collectSubagentSummaries([{role:"assistant", subagents:[recovered]}], {parseTranscript})[0].failureReason,
    subagentFailureReason(recovered, {parseTranscript}));
});
