const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const { repairLegacyChatFiles } = require("../src/main/chat-history-repair");

const root = "/Users/example/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules";
const paths = [`${root}/pixelmatch/package.json`, `${root}/@pdf-lib/standard-fonts/es/Courier-Oblique.compressed.json`];
const refs = paths.map((name) => `File: \`${pathToFileURL(name).href}\``).join("\n\n");
const tool = `<<<YAAM_TOOL:Result · Shell>>>\n\`\`\`text\n${paths.join("\n")}\n\`\`\`\n<<<END_YAAM_TOOL>>>`;
const document = "[Documento](output/story.docx)\n\nFile: `file:///project/output/story.pdf`";

test("repairs legacy shell-derived batches in content and context, keeping real documents and logs", () => {
  const original = {
    role: "assistant", status: "complete", context: { used: 100 },
    content: `${tool}\n\n${refs}\n\n${document}`,
    answerText: `${refs}\n\n${document}`,
  };
  const before = JSON.stringify(original);
  const [result] = repairLegacyChatFiles([original]);
  assert.equal(result.content, `${tool}\n\n${document}`);
  assert.equal(result.answerText, document);
  assert.equal(result.context, original.context);
  assert.equal(JSON.stringify(original), before);
  assert.equal(repairLegacyChatFiles([result])[0], result);
});

test("keeps examples, user messages, isolated links, and files without the matching adjacent shell listing", () => {
  const unchanged = [
    { role: "user", content: `${tool}\n\n${refs}` },
    { role: "assistant", content: refs, answerText: refs },
    { role: "assistant", content: `${tool}\n\n${refs.split("\n")[0]}` },
    { role: "assistant", content: `${tool}\n\nHere are the files:\n\n${refs}` },
    { role: "assistant", content: `\`\`\`text\n${tool}\n\n${refs}\n\`\`\`` },
    { role: "assistant", content: `${tool}\n\n\`\`\`text\n${refs}\n\`\`\`` },
    { role: "assistant", content: `${tool.replaceAll(root, "/other")}\n\n${refs}` },
    { role: "assistant", content: `${tool}\n\nFile: \`file:///bad%ZZ.json\`\n\n${refs}` },
    { role: "assistant", content: `${tool}\n\n${refs}`.replaceAll(root, "/project/node_modules") },
    { role: "assistant", content: `${tool.replace("Result · Shell", "Result · MCP")}\n\n${refs}` },
  ];
  assert.deepEqual(repairLegacyChatFiles(unchanged), unchanged);
  repairLegacyChatFiles(unchanged).forEach((message, i) => assert.equal(message, unchanged[i]));
});

test("removes only the injected occurrence and keeps a literal code example in the answer", () => {
  const example = `\`\`\`text\n${refs}\n\`\`\``;
  const [result] = repairLegacyChatFiles([{
    role: "assistant", content: `${tool}\n\n${refs}\n\n${example}\n\n${document}`,
    answerText: `${example}\n\n${refs}\n\n${document}`,
  }]);
  assert.equal(result.answerText, `${example}\n\n${document}`);
  assert.equal(result.content, `${tool}\n\n${example}\n\n${document}`);
});

test("handles CRLF and older messages without answerText", () => {
  const [result] = repairLegacyChatFiles([{ role: "assistant", content: `${tool}\n\n${refs}\n\n${document}`.replaceAll("\n", "\r\n") }]);
  assert.equal(result.content, `${tool}\n\n${document}`.replaceAll("\n", "\r\n"));
  assert.equal("answerText" in result, false);
  assert.deepEqual(repairLegacyChatFiles(undefined), []);
});

const pdfPath = "/Users/example/Desktop/testbd/outputs/hello_world.pdf";
const preview = { YAAM_chat_preview: { version: 1, path: pdfPath, kind: "file", title: "Hello World!" } };
const citation = `:codex-file-citation{path=${JSON.stringify(pdfPath)} purpose="output"}`;
const grokCall = `<<<YAAM_TOOL:use_tool>>>\n${JSON.stringify({
  tool_name: "YAAM_chat__show_file",
  tool_input: { path: "outputs/hello_world.pdf", title: "Hello World!" },
}, null, 2)}\n<<<END_YAAM_TOOL>>>`;
const grokResult = `<<<YAAM_TOOL:Result · use_tool>>>\n${JSON.stringify(preview)}\n<<<END_YAAM_TOOL>>>`;

test("restores Grok use_tool show_file previews missing from the visible answer", () => {
  const original = {
    role: "assistant",
    content: `${grokCall}\n\n${grokResult}\n\n<<<YAAM_THINK>>>done<<<END_YAAM_THINK>>>\n\nIl PDF è a posto.\n\nHo creato un PDF. Lo trovi in anteprima qui sopra.`,
    answerText: "Il PDF è a posto.\n\nHo creato un PDF. Lo trovi in anteprima qui sopra.",
  };
  const [result] = repairLegacyChatFiles([original]);
  assert.match(result.content, new RegExp(`${grokResult.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n${citation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(result.answerText, new RegExp(`Il PDF è a posto\\.\\n\\n${citation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\nHo creato un PDF`));
  assert.equal(repairLegacyChatFiles([result])[0], result);
  assert.equal(JSON.stringify(original).includes(citation), false);
});

test("does not promote reserved preview metadata from unrelated tool results", () => {
  const bash = `<<<YAAM_TOOL:Result · Shell>>>\n${JSON.stringify(preview)}\n<<<END_YAAM_TOOL>>>\n\nDone.`;
  const original = { role: "assistant", content: bash, answerText: "Done." };
  const [result] = repairLegacyChatFiles([original]);
  assert.equal(result, original);
  assert.doesNotMatch(result.content, /codex-file-citation/);
});

// The engine writes preview markers with Python JSON: {"path": "..."} and
// ASCII escapes. Comparing marker text once added a second copy of each.
const quiz = "/Users/example/project/YAAM-data/chats/c1/output/YAAM-previews/preview-quiz.html";
const engineHtml = (path, extra = {}) => `\ue200visualize\ue202${JSON.stringify({ path, ...extra }).replace(/","/g, '", "').replace(/":"/g, '": "')}\ue201`;
const repairHtml = (path) => `\ue200visualize\ue202${JSON.stringify({ path })}\ue201`;
const htmlResult = (path, title = "Quiz lampo") => `<<<YAAM_TOOL:Result · show_html>>>\n\`\`\`\n${JSON.stringify({
  YAAM_chat_preview: { version: 1, path, kind: "html", title } })}\n\`\`\`\n<<<END_YAAM_TOOL>>>`;

test("recognizes engine previews whatever their JSON spacing, escaping or replacement field", () => {
  const second = quiz.replace("quiz", "quiz-2");
  const accented = "/Users/example/project/outputs/relazione è.pdf";
  const engineCitation = `:codex-file-citation{path="${accented.replace("è", "\\u00e8")}" purpose="output"}`;
  const fileResult = `<<<YAAM_TOOL:Result · show_file>>>\n${JSON.stringify({
    YAAM_chat_preview: { version: 1, path: accented, kind: "file", title: "Relazione" } })}\n<<<END_YAAM_TOOL>>>`;
  const content = `${htmlResult(quiz)}\n\n${engineHtml(quiz)}\n\n${htmlResult(second)}\n\n` +
    `${engineHtml(second, { replaces: quiz })}\n\n${fileResult}\n\n${engineCitation}\n\nEcco il quiz.`;
  const original = { role: "assistant", content,
    answerText: `${engineHtml(quiz)}\n\n${engineHtml(second, { replaces: quiz })}\n\n${engineCitation}\n\nEcco il quiz.` };
  const [result] = repairLegacyChatFiles([original]);
  assert.equal(result, original);
});

test("removes only the copies an earlier repair added next to engine previews", () => {
  const second = quiz.replace("quiz", "quiz-2");
  const content = `${htmlResult(quiz)}\n\n${repairHtml(quiz)}\n\n\n\n${engineHtml(quiz)}\n\n` +
    `${htmlResult(second)}\n\n${repairHtml(second)}\n\n\n\n${engineHtml(second)}\n\nIl quiz è pronto.`;
  const original = { role: "assistant", content,
    answerText: `Intro.\n\n${engineHtml(quiz)}\n\n${engineHtml(second)}\n\n${repairHtml(quiz)}\n\n${repairHtml(second)}\n\nIl quiz è pronto.\n` };
  const [result] = repairLegacyChatFiles([original]);
  for (const text of [result.content, result.answerText]) {
    assert.equal(text.split("\ue200visualize").length - 1, 2);
    assert.ok(text.includes(engineHtml(quiz)) && text.includes(engineHtml(second)));
    assert.ok(!text.includes(repairHtml(quiz)) && !text.includes(repairHtml(second)));
  }
  assert.equal(result.answerText, `Intro.\n\n${engineHtml(quiz)}\n\n${engineHtml(second)}\n\nIl quiz è pronto.\n`);
  assert.equal(repairLegacyChatFiles([result])[0], result);
  // A single compact reference is a restored preview, never a copy.
  const restored = { role: "assistant", content: `${htmlResult(quiz)}\n\n${repairHtml(quiz)}\n\nOk.`, answerText: `${repairHtml(quiz)}\n\nOk.` };
  assert.equal(repairLegacyChatFiles([restored])[0], restored);
});
