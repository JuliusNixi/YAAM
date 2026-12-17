/* Deterministic, synthetic data for the responsiveness benchmark: a project
 * that looks like one used for weeks (many chats, a few very long ones with
 * tool logs, large OCaml notebooks). Nothing here reads user data. */
const fs = require("node:fs");
const path = require("node:path");

function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ("analisi modulo funzione ricorsiva lista albero coda pila grafo tipo variante record pattern matching "
  + "compilatore ottimizzazione memoria thread concorrenza cache latenza rendering finestra messaggio cronologia "
  + "progetto notebook cella kernel output errore test verifica prestazioni struttura dati algoritmo complessità "
  + "interfaccia utente evento coda priorità sincronizzazione risorsa file percorso configurazione modello").split(" ");

function sentence(rand, min = 6, max = 18) {
  const length = min + Math.floor(rand() * (max - min));
  const words = Array.from({ length }, () => WORDS[Math.floor(rand() * WORDS.length)]);
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(" ") + ".";
}
function paragraph(rand, sentences = 3) { return Array.from({ length: sentences }, () => sentence(rand)).join(" "); }

const OCAML_SNIPPETS = [
  "let rec fib n = if n < 2 then n else fib (n - 1) + fib (n - 2)",
  "let rec map f = function\n  | [] -> []\n  | x :: xs -> f x :: map f xs",
  "type 'a tree = Leaf | Node of 'a tree * 'a * 'a tree",
  "let rec insert x = function\n  | Leaf -> Node (Leaf, x, Leaf)\n  | Node (l, v, r) as t ->\n    if x < v then Node (insert x l, v, r)\n    else if x > v then Node (l, v, insert x r)\n    else t",
  "module StringMap = Map.Make (String)\nlet counts = List.fold_left (fun m w -> StringMap.update w (function None -> Some 1 | Some n -> Some (n + 1)) m) StringMap.empty",
  "let sum = List.fold_left ( + ) 0\nlet average l = float_of_int (sum l) /. float_of_int (List.length l)",
  "let () = Printf.printf \"%d\\n\" (fib 20)",
  "let rec quicksort = function\n  | [] -> []\n  | p :: rest ->\n    let smaller, larger = List.partition (fun x -> x < p) rest in\n    quicksort smaller @ [p] @ quicksort larger",
];
function ocaml(rand, lines = 12) {
  const parts = [];
  while (parts.join("\n").split("\n").length < lines) parts.push(OCAML_SNIPPETS[Math.floor(rand() * OCAML_SNIPPETS.length)]);
  return parts.join("\n\n");
}

function assistantContent(rand, { tools = 3, logLines = 20 } = {}) {
  const pieces = [];
  if (rand() < 0.7) pieces.push(`<<<YAAM_THINK>>>\n${paragraph(rand, 2)}\n\n<<<END_YAAM_THINK>>>`);
  for (let i = 0; i < tools; i++) {
    const command = `grep -rn "${WORDS[Math.floor(rand() * WORDS.length)]}" src | head -${10 + i}`;
    pieces.push(`<<<YAAM_TOOL:Bash>>>\n\`\`\`\n${command}\n\`\`\`\n<<<END_YAAM_TOOL>>>`);
    const log = Array.from({ length: logLines }, (_, line) => `src/file_${i}_${line}.ml:${line + 1}: ${sentence(rand, 4, 10)}`).join("\n");
    pieces.push(`<<<YAAM_TOOL:Result · Bash>>>\n\`\`\`\n${log}\n\`\`\`\n<<<END_YAAM_TOOL>>>`);
  }
  const answer = [
    `## ${sentence(rand, 3, 6).replace(/\.$/, "")}`,
    paragraph(rand, 3),
    "- " + sentence(rand) + "\n- " + sentence(rand) + "\n- **" + sentence(rand, 3, 5) + "** `codice` e _enfasi_",
    "```ocaml\n" + ocaml(rand, 8) + "\n```",
    "| Colonna | Valore | Note |\n| --- | --- | --- |\n| a | 1 | " + sentence(rand, 3, 5) + " |\n| b | 2 | " + sentence(rand, 3, 5) + " |",
    paragraph(rand, 2),
  ].join("\n\n");
  pieces.push(answer);
  return { content: pieces.join("\n\n\n"), answer };
}

function chatRecord(rand, id, index, { messages: count, tools, logLines, title }) {
  const started = Date.UTC(2026, 8, 1) + index * 3600 * 1000;
  const messages = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(started + i * 45000).toISOString();
    if (i % 2 === 0) {
      const text = rand() < 0.25 ? `${paragraph(rand, 2)}\n\n\`\`\`ocaml\n${ocaml(rand, 6)}\n\`\`\`` : paragraph(rand, 1 + Math.floor(rand() * 3));
      messages.push({ role: "user", content: text, queueEntryId: `q-${id}-${i}`, sentAt: at, kb: [] });
    } else {
      const { content, answer } = assistantContent(rand, { tools: Math.max(0, Math.round(tools * (0.5 + rand()))), logLines });
      messages.push({ role: "assistant", content, answerText: answer, status: "complete", provider: "openai", model: "gpt-5.4-mini",
        effort: "low", queueEntryId: `q-${id}-${i - 1}`,
        context: { used: 20000 + i * 300, total: 400000, usedKnown: true, provider: "openai", model: "gpt-5.4-mini" } });
    }
  }
  const last = messages.at(-1);
  return {
    id, title, createdAt: new Date(started).toISOString(), updatedAt: new Date(started + count * 45000).toISOString(), pinned: index % 37 === 0,
    lastMessageAt: last ? (last.sentAt || new Date(started + count * 45000).toISOString()) : new Date(started).toISOString(),
    provider: "openai", model: "gpt-5.4-mini", effort: "low", permissionMode: "ask", kb: [], messages,
    composerState: { version: 1, draft: { text: "", quotes: [], attachments: [], kb: [], provider: "openai", model: "gpt-5.4-mini", effort: "low", permissionMode: "ask" },
      queue: { paused: false, pending: [] } },
    readingPosition: { version: 1, scrollTop: 0, atBottom: true },
  };
}

function notebook(rand, cells, { outputs = true } = {}) {
  const list = [];
  for (let i = 0; i < cells; i++) {
    if (i % 4 === 0) {
      list.push({ cell_type: "markdown", id: `md-${i}`, metadata: {}, source: [`### Esercizio ${i / 4 + 1}\n`, "\n", paragraph(rand, 2) + "\n", "\n", "$$\\sum_{k=0}^{n} k = \\frac{n(n+1)}{2}$$\n"] });
    } else {
      const source = ocaml(rand, 6 + Math.floor(rand() * 18));
      const cell = { cell_type: "code", id: `code-${i}`, metadata: {}, execution_count: outputs ? i : null,
        source: source.split("\n").map((line, index, all) => index < all.length - 1 ? line + "\n" : line), outputs: [] };
      if (outputs) {
        cell.outputs.push({ output_type: "execute_result", execution_count: i, metadata: {},
          data: { "text/plain": [`val result_${i} : int list = [${Array.from({ length: 30 }, (_, k) => k * i).join("; ")}]`] } });
        if (rand() < 0.3) cell.outputs.push({ output_type: "stream", name: "stdout", text: Array.from({ length: 40 }, (_, k) => `line ${k}: ${sentence(rand, 3, 8)}\n`) });
      }
      list.push(cell);
    }
  }
  return { cells: list, metadata: { kernelspec: { name: "ocaml-jupyter", display_name: "OCaml default", language: "OCaml" },
    language_info: { name: "OCaml", version: "5.1.1", codemirror_mode: "text/x-ocaml", file_extension: ".ml", mimetype: "text/x-ocaml" } },
  nbformat: 4, nbformat_minor: 5 };
}

// profile: "large" approximates a project used for weeks; "small" a fresh one.
function writeProject(project, { profile = "large", seed = 20261110 } = {}) {
  const rand = prng(seed);
  const chats = path.join(project, "YAAM-data", "chats");
  fs.mkdirSync(chats, { recursive: true });
  const plan = [];
  const small = profile === "large" ? 150 : 12;
  const medium = profile === "large" ? 25 : 2;
  const huge = profile === "large" ? 5 : 0;
  for (let i = 0; i < small; i++) plan.push({ messages: 2 + Math.floor(rand() * 28), tools: 1, logLines: 6 });
  for (let i = 0; i < medium; i++) plan.push({ messages: 60 + Math.floor(rand() * 140), tools: 3, logLines: 25 });
  for (let i = 0; i < huge; i++) plan.push({ messages: 300 + Math.floor(rand() * 300), tools: 6, logLines: 60 });
  const ids = [];
  plan.forEach((spec, index) => {
    const id = `chat-perf-${String(index).padStart(4, "0")}`;
    const chat = chatRecord(rand, id, index, { ...spec, title: `${spec.messages > 250 ? "Lunga" : spec.messages > 50 ? "Media" : "Breve"} ${index}: ${sentence(rand, 2, 5).replace(/\.$/, "")}` });
    const folder = path.join(chats, id);
    for (const sub of ["output", "tmp", "media"]) fs.mkdirSync(path.join(folder, sub), { recursive: true });
    fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify(chat, null, 2));
    ids.push({ id, messages: chat.messages.length, bytes: fs.statSync(path.join(folder, `${id}.json`)).size });
  });
  const codebase = path.join(project, "codebase");
  fs.mkdirSync(codebase, { recursive: true });
  const notebooks = profile === "large" ? { "ocaml/corso.ipynb": 600, "ocaml/esercizi.ipynb": 300, "ocaml/appunti.ipynb": 120 } : { "ocaml/corso.ipynb": 40 };
  for (const [rel, cells] of Object.entries(notebooks)) {
    const file = path.join(codebase, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(notebook(rand, cells), null, 1)}\n`);
  }
  fs.writeFileSync(path.join(codebase, "ocaml", "lib.ml"), Array.from({ length: profile === "large" ? 300 : 30 }, () => ocaml(rand, 10)).join("\n\n") + "\n");
  // The Code section as the last session left it: a large notebook open and
  // read halfway through. The first visit to Code restores it.
  const restored = profile === "large" ? "ocaml/esercizi.ipynb" : "ocaml/corso.ipynb";
  const middle = Math.floor(notebooks[restored] / 2) | 1;
  const editor = path.join(project, "YAAM-data", "editor");
  fs.mkdirSync(editor, { recursive: true });
  fs.writeFileSync(path.join(editor, "code-editor.json"), JSON.stringify({ version: 1, expanded: ["ocaml"],
    layout: { file: restored }, active: restored, activeTerminal: "", terminalShell: "",
    views: { [restored]: { notebook: true, cell: `code-${middle}`, cellIndex: middle, scrollTop: middle * 60 } },
    git: { open: true, height: 0, collapsed: [] } }, null, 2));
  return { ids, notebooks: Object.keys(notebooks), restored };
}

module.exports = { writeProject, prng };

if (require.main === module) {
  const target = process.argv[2];
  if (!target) throw new Error("Usage: node tests/perf-microlag-fixture.cjs <project-folder> [large|small]");
  const result = writeProject(path.resolve(target), { profile: process.argv[3] || "large" });
  const total = result.ids.reduce((sum, item) => sum + item.bytes, 0);
  console.log(JSON.stringify({ chats: result.ids.length, bytes: total, largest: result.ids.sort((a, b) => b.bytes - a.bytes).slice(0, 6) }, null, 1));
}
