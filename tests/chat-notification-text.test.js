const test = require("node:test");
const assert = require("node:assert/strict");
const { errorSummary } = require("../src/shared/chat-notification-text");

test("error notifications prefer the specific detail and fall back to the translated key and variables", () => {
  const t = (key, vars = {}) => key === "Execution failed." ? "Esecuzione fallita." : key.replace("{code}", vars.code || "");
  assert.equal(errorSummary({ key: "Execution failed.", detail: "Execution failed.\n\nQuota exhausted: retry later." }, t), "Quota exhausted: retry later.");
  assert.equal(errorSummary({ detail: "Esecuzione fallita.\nEACCES <workspace>/__cache__" }, t), "EACCES <workspace>/__cache__");
  assert.equal(errorSummary({ key: "HTTP {code}", vars: { code: "429" }, detail: " " }, t), "HTTP 429");
  assert.equal(errorSummary({}, t), "Esecuzione fallita.");
});
const { detailSummary, interactionSummary, lastAnswerMessage, markdownToPlain } = require("../src/shared/chat-notification-text");

const italian = {
  "Approval required": "Approvazione richiesta",
  "Your input is needed": "È necessaria una tua risposta",
  "File access request": "Richiesta di accesso ai file",
  "Run command": "Esegui comando",
  "Read, create and change in place": "Lettura, nuovi file e modifica in place",
};
const t = key => italian[key] || key;

test("Markdown becomes readable plain text, keeping code, labels and identifiers", () => {
  const source = [
    "# Riepilogo",
    "",
    "Ecco il **riepilogo** di `npm test` e __tutto__ il *resto*:",
    "",
    "- uno",
    "1. [x] due con [link](https://a.b/c_(d)) e ![figura](x.png)",
    "",
    "```bash",
    "npm run build -- --flag=*",
    "```",
    "",
    "| A | B |",
    "|---|:-:|",
    "| 1 | 2 |",
    "",
    "> citazione _enfasi_ e snake_case_name, `__init__.py`, 2*3*4 e https://x.y/a_b_c",
    "",
    "---",
    "<details>dettagli</details> ~~vecchio~~ \\*letterale\\* [^1]",
  ].join("\n");
  assert.equal(markdownToPlain(source), [
    "Riepilogo", "", "Ecco il riepilogo di npm test e tutto il resto:", "", "uno", "due con link e figura", "",
    "npm run build -- --flag=*", "", "A · B", "", "1 · 2", "",
    "citazione enfasi e snake_case_name, __init__.py, 2*3*4 e https://x.y/a_b_c", "", "", "dettagli vecchio *letterale* ",
  ].join("\n"));
  assert.equal(markdownToPlain(null), "");
  assert.equal(markdownToPlain("~~~\ncodice ~~~ dentro\n~~~\ndopo"), "codice ~~~ dentro\ndopo");
});

test("the last message of an answer is the text after its last reasoning or tool block", () => {
  const chunks = [
    { type: "md", text: "Guardo il codice." }, { type: "tool", text: "ls" },
    { type: "md", text: "Ora modifico." }, { type: "thinking", text: "…" },
    { type: "md", text: "\n\n**Fatto**: " }, { type: "md", text: "tutti i test passano.\n" },
  ];
  assert.equal(lastAnswerMessage(chunks), "**Fatto**: tutti i test passano.");
  // An answer that ended with a tool keeps what it wrote before it.
  assert.equal(lastAnswerMessage([{ type: "md", text: "Prima" }, { type: "tool", text: "t" }, { type: "md", text: "  \n" }]), "Prima");
  assert.equal(lastAnswerMessage([{ type: "tool", text: "t" }]), "");
  assert.equal(lastAnswerMessage(null), "");
  assert.equal(lastAnswerMessage([{ type: "md", text: "Solo testo" }]), "Solo testo");
});

test("a permission request says what is asked: the tool and the operation, translated where YAAM knows the text", () => {
  const bash = { kind: "permission", title: "Bash", tool: "Bash", detail: "Run the unit tests\n\n{\n  \"command\": \"npm test\",\n  \"description\": \"Run the unit tests\"\n}" };
  assert.equal(interactionSummary(bash, t), "Approvazione richiesta: Bash — Run the unit tests · npm test");
  assert.equal(interactionSummary({ kind: "permission", title: "Run command", detail: "git push origin main" }, t), "Approvazione richiesta: Esegui comando — git push origin main");
  assert.equal(interactionSummary({ kind: "permission", title: "Tool permission", tool: "mcp__fs__write", detail: "{\"path\":\"a/__init__.py\",\"content\":\"x\"}" }, t),
    "Approvazione richiesta: Tool permission · mcp__fs__write — a/__init__.py");
  assert.equal(interactionSummary({ kind: "permission" }, t), "Approvazione richiesta");
  const folder = ["", "home", "someone", "progetto"].join("/");
  assert.equal(interactionSummary({ kind: "permission", title: "File access request", tool: "request_file_access", detail: `${folder}\n\nRead, create and change in place.\nPer modificare il codice` }, t),
    `Richiesta di accesso ai file: ${folder} · Lettura, nuovi file e modifica in place · Per modificare il codice`);
});

test("a question request shows the first question and how many follow", () => {
  const request = { kind: "question", title: "Question from the model", questions: [{ id: "a", header: "Approccio", question: "Quale **approccio** preferisci?" }, { id: "b", header: "Altro" }] };
  assert.equal(interactionSummary(request, t), "È necessaria una tua risposta: Quale **approccio** preferisci? (+1)");
  assert.equal(interactionSummary({ kind: "question", questions: [], detail: "Scegli un file" }, t), "È necessaria una tua risposta: Scegli un file");
  assert.equal(interactionSummary({ kind: "question", questions: [] }, t), "È necessaria una tua risposta");
  assert.equal(interactionSummary({ kind: "other" }, t), "");
  assert.equal(interactionSummary(null, t), "");
});

test("the detail of a tool keeps prose, telling JSON fields and each fragment once", () => {
  assert.equal(detailSummary("{\"url\":\"https://x.y\",\"prompt\":\"riassumi\"}"), "https://x.y · riassumi");
  assert.equal(detailSummary("{\"a\":1,\"b\":{\"c\":2},\"d\":\"tre\",\"e\":5}"), "1 · tre");
  assert.equal(detailSummary("[\"uno\", \"due\", {\"x\":1}, \"tre\"]"), "uno, due");
  assert.equal(detailSummary("{not json\n\nriga"), "{not json · riga");
  assert.equal(detailSummary(""), "");
});

test("structured access and multiline errors translate without changing paths or the supplied reason", () => {
  const table = require("./flat-translations.cjs").it;
  const { translateMessage } = require("../src/shared/i18n-message");
  const tr = (key, vars) => translateMessage(key, table, vars);
  assert.equal(tr("Error invoking remote method 'settings:set-language': Error: Invalid image URL"),
    "Operazione remota settings:set-language non riuscita: " + table["Invalid image URL"]);
  const subject = interactionSummary({kind:"permission", tool:"request_file_access", access:{
    access:"write", paths:["folder/$&.txt"], reason:"Read"
  }}, tr);
  assert.equal(subject, table["File access request"] + ": folder/$&.txt · " + table["Read, create and change in place"] + " · Read");
  assert.equal(tr("YAAM-engine: Invalid image URL\r\n  File changed during preview\nEACCES sample/$&"),
    "YAAM-engine: " + table["Invalid image URL"] + "\r\n  " + table["File changed during preview"] + "\nEACCES sample/$&");
});
