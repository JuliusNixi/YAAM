/* Real Monaco and notebook UI in a separate, hidden YAAM/profile/project.
 * Only the kernel catalogue is fixed: highlighting must not start a kernel. */
const assert = require("node:assert/strict");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const ocaml = "(* Commento (* annidato *) OCaml *)\nlet message = \"ciao\";;\nlet answer : int = 42;;\ntype 'a box = Some of 'a | Empty;;\nList.map (fun x -> x + 1) [1; 2];;";
const samples = [
  ["python3", "python", "# comment\ndef double(x):\n    return x * 2"],
  ["js", "javascript", "// comment\nconst answer = 42; console.log('hello');"],
  ["ts", "typescript", "interface Point { x: number }\nconst p: Point = { x: 42 };"],
  ["C", "c", "#include <stdio.h>\nint main() { return 42; }"],
  ["C++", "cpp", "#include <vector>\nclass Box { public: int size() { return 42; } };"],
  ["C#", "csharp", "using System;\nclass Program { static int Main() { return 42; } }"],
  ["Java", "java", "class Program { public static int answer() { return 42; } }"],
  ["golang", "go", "package main\nfunc main() { println(42) }"],
  ["Rust", "rust", "fn main() { let x: i32 = 42; println!(\"{}\", x); }"],
  ["Ruby", "ruby", "# comment\ndef answer\n  puts 'hello'\n  42\nend"],
  ["PHP", "php", "<?php function answer() { return 42; } ?>"],
  ["Swift", "swift", "func answer() -> Int { return 42 }"],
  ["Kotlin", "kotlin", "fun main() { val answer = 42; println(answer) }"],
  ["R", "r", "# comment\nanswer <- function(x) { x + 42 }"],
  ["Julia", "julia", "# comment\nfunction answer(x)\n  return x + 42\nend"],
  ["SQL", "sql", "SELECT name FROM users WHERE id = 42;"],
  ["bash", "shell", "#!/bin/bash\nif true; then echo 'hello'; fi"],
  ["Lua", "lua", "-- comment\nlocal function answer() return 42 end"],
  ["Scala", "scala", "object Main { val answer: Int = 42 }"],
  ["OCaml", "ocaml", ocaml],
  ["ml", "ocaml", ocaml],
];
const notebook = (metadata, source) => {
  const data = NB.empty(); data.metadata = metadata; data.cells[0].source = source; return data;
};
const fixtures = Object.fromEntries(samples.map(([name, , source], i) => [`language-${i}.ipynb`, notebook({ language_info: { name } }, source)]));
Object.assign(fixtures, {
  "mime.ipynb": notebook({ language_info: { mimetype: "text/x-ocaml" } }, ocaml),
  "codemirror.ipynb": notebook({ language_info: { codemirror_mode: { name: "text/x-c++src", version: 3 } } }, samples[4][2]),
  "kernel.ipynb": notebook({ kernelspec: { name: "ocaml-test", language: "OCaml", display_name: "OCaml test" } }, ocaml),
  "extension.ipynb": notebook({ language_info: { name: "custom-ocaml-kernel", file_extension: ".ml" } }, ocaml),
  "unknown.ipynb": notebook({ language_info: { name: "unknown-language" } }, "plain text"),
  "empty-metadata.ipynb": notebook({}, "def answer():\n    return 42"),
  "large.ipynb": notebook({ language_info: { name: "OCaml" } }, ocaml),
});
fixtures["large.ipynb"].cells = Array.from({ length: 100 }, () => { const cell = NB.cell(); cell.source = ocaml; return cell; });
const files = Object.fromEntries(Object.entries(fixtures).map(([name, data]) => [name, NB.serialize(data)]));
files["sample.ml"] = ocaml;
let starts = 0;
const app = launch({ files, theme: "light", beforeMain() {
  const kernels = require("../src/main/notebook-kernels");
  const create = kernels.createNotebookKernels;
  kernels.createNotebookKernels = (...args) => {
    const manager = create(...args), start = manager.start;
    manager.kernels = async () => ({ ok: true, kernels: [
      { name: "ocaml-test", language: "OCaml", display_name: "OCaml test" },
      { name: "python3", language: "python", display_name: "Python 3" },
    ] });
    manager.start = (...values) => { starts++; return start(...values); };
    return manager;
  };
} });
const { page, until } = app;
let passed = 0;
const check = async (name, run) => { await run(); console.log(`ok ${++passed} - ${name}`); };
const open = async name => {
  await page(`window.YAAMCode.open(${JSON.stringify(name)}, {focus:true})`);
  await until(() => page(`Boolean(window.fx.editor())`), "cell editor");
};
const colors = () => page(`fx.colors()`);
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
async function highlighted(language, minimum = 2) {
  assert.equal(await page("fx.editor().getModel().getLanguageId()"), language);
  await until(async () => (await colors()).length >= minimum, `${language} rendered syntax colours`);
}
const watchdog = setTimeout(() => { console.error("Notebook syntax tests exceeded 120 seconds"); app.app.exit(1); }, 120000);
(async () => {
  try {
    await app.start();
    await page(`document.getElementById('nav-code').click(); window.fx = {
      editor() { const cell = document.querySelector('.notebook-cell'); return window.monaco?.editor.getEditors().find(e => e.getDomNode()?.closest('.notebook-cell') === cell); },
      colors() { return [...new Set([...document.querySelectorAll('.notebook-cell .view-line span span')].filter(s=>s.textContent.trim()).map(s=>getComputedStyle(s).color))]; }
    }; 0`);
    for (const [i, [name, language]] of samples.entries()) await check(`${name} cells render ${language} syntax without execution`, async () => {
      await open(`language-${i}.ipynb`); await highlighted(language, language === "ocaml" ? 5 : 2);
      assert.equal(await page("window.YAAMCode.hasUnsavedChanges"), false);
      assert.equal(app.read(`language-${i}.ipynb`), files[`language-${i}.ipynb`]);
    });
    await check("MIME, CodeMirror, kernel and file-extension metadata select the tokenizer", async () => {
      for (const [file, language] of [["mime.ipynb", "ocaml"], ["codemirror.ipynb", "cpp"], ["kernel.ipynb", "ocaml"], ["extension.ipynb", "ocaml"], ["empty-metadata.ipynb", "python"]]) {
        await open(file); await highlighted(language);
      }
      await open("unknown.ipynb"); assert.equal(await page("fx.editor().getModel().getLanguageId()"), "plaintext");
    });
    await check("OCaml lexical states cover nested comments, quoted strings, apostrophes and numeric literals", async () => {
      const source = [
        '(* outer (* nested *) still comment',
        '"*)" {tag|*)|tag} end *) let x = 0x2a;;',
        'let raw = {tag| not code " (* |wrong}',
        'still string |tag} in 42',
        "type 'a box = Box of 'a;; let name' = 'x';;",
        "let chars = ['\\n'; '\\123'; '\\x41'];;",
        'let* x = Some 0b1010 in 0o52 + 1_000 + 1.5e-2',
        'let empty = {| raw |} in true',
      ].join("\n");
      const tokens = await page(`monaco.editor.tokenize(${JSON.stringify(source)}, 'ocaml')`);
      const token = (line, text) => {
        const offset = source.split("\n")[line].lastIndexOf(text);
        assert.ok(offset >= 0, text);
        return tokens[line].findLast(item => item.offset <= offset)?.type;
      };
      for (const [line, text, type] of [[0,"still","comment"], [1,'"*)"',"comment"], [1,"let","keyword"], [1,"0x2a","number"],
        [2,"not code","string"], [3,"still string","string"], [3,"in","keyword"], [4,"'a","type"], [4,"name'","identifier"],
        [4,"'x'","string"], [5,"'\\n'","string"], [5,"'\\123'","string"], [5,"'\\x41'","string"], [6,"let*","keyword"],
        [6,"0b1010","number"], [6,"0o52","number"], [6,"1.5e-2","number"], [7,"raw","string"], [7,"true","keyword"]]) {
        assert.ok(token(line, text)?.startsWith(type), `${line}: ${text}: ${token(line, text)} expected ${type}`);
      }
    });
    await check("OCaml colours follow both themes and survive presentation, edits and saving", async () => {
      await open("kernel.ipynb"); await highlighted("ocaml", 5);
      const light = await colors();
      await page(`document.documentElement.setAttribute('data-theme','dark')`);
      await until(async () => JSON.stringify(await colors()) !== JSON.stringify(light), "dark syntax palette");
      await highlighted("ocaml", 5);
      await page(`window.originalEditor=fx.editor(); window.originalModel=originalEditor.getModel(); 0`);
      await action("present"); await highlighted("ocaml", 5);
      assert.equal(await page("fx.editor() === originalEditor"), true);
      await page(`originalModel.pushStackElement(); originalEditor.executeEdits('typing', [{range: new monaco.Range(2,1,2,1), text:'let extra = 7;;\\n'}]); originalModel.pushStackElement(); 0`);
      await highlighted("ocaml", 5);
      await action("exit-presentation");
      await page("originalModel.undo(); 0");
      assert.equal(await page("fx.editor().getValue()"), ocaml);
      await page("window.YAAMCode.saveAll()");
      assert.deepEqual(NB.parse(app.read("kernel.ipynb")), fixtures["kernel.ipynb"]);
    });
    await check("changing the kernel updates syntax while retaining cell model, selection and undo", async () => {
      await page(`originalModel.pushStackElement(); originalEditor.executeEdits('typing', [{range: new monaco.Range(1,1,1,1), text:'let extra = 7;;\\n'}]); originalModel.pushStackElement(); originalEditor.setPosition({lineNumber:2,column:3}); 0`);
      await until(() => page(`Boolean([...document.querySelector('.notebook-kernel-select').options].find(o=>o.value==='python3'))`), "kernel catalogue");
      await page(`const select=document.querySelector('.notebook-kernel-select'); select.value='python3'; select.dispatchEvent(new Event('change')); 0`);
      await until(() => page("fx.editor().getModel().getLanguageId() === 'python'"), "new kernel language");
      assert.equal(await page("fx.editor().getModel() === originalModel && fx.editor() === originalEditor"), true);
      assert.deepEqual(await page("originalEditor.getPosition()"), { lineNumber: 2, column: 3 });
      await page("originalModel.undo(); 0"); assert.equal(await page("fx.editor().getValue()"), ocaml);
      await page("window.YAAMCode.saveAll()");
    });
    await check("interpreter settings recognize aliases and update colours without replacing the model", async () => {
      await action("settings");
      await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`), "settings dialog");
      await page(`const f=document.querySelector('.notebook-settings form'); f.elements.mode.value='interpreter'; f.elements.mode.dispatchEvent(new Event('change')); f.elements.executable.value='/bin/sh'; f.elements.args.value='[]'; f.elements.extension.value='.ml'; f.elements.language.value='OCaml'; f.requestSubmit(); 0`);
      await until(() => page("!document.querySelector('.notebook-settings')"), "settings saved");
      await highlighted("ocaml", 5);
      assert.equal(await page("fx.editor().getModel() === originalModel"), true);
    });
    await check("scrolling a large OCaml notebook remounts highlighted cells with bounded editors", async () => {
      await open("large.ipynb"); await highlighted("ocaml", 5);
      await page(`document.querySelector('.notebook-cells').scrollTop=1000000; 0`);
      await until(() => page(`Boolean(monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===document.querySelector('.notebook-cell:last-child')))`), "last cell editor");
      assert.ok(await page("monaco.editor.getEditors().length <= 12"));
      await page(`document.querySelector('.notebook-cells').scrollTop=0; 0`);
      await until(() => page("Boolean(fx.editor())"), "first cell remounted"); await highlighted("ocaml", 5);
      assert.equal(await page("fx.editor().getValue()"), ocaml);
    });
    await check("the OCaml grammar also colours ordinary .ml files", async () => {
      await page(`window.YAAMCode.open('sample.ml', {focus:true})`);
      await until(() => page(`Boolean(monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/sample.ml')))`));
      assert.equal(await page(`monaco.editor.getEditors().find(e=>e.getModel()?.uri.path.endsWith('/sample.ml')).getModel().getLanguageId()`), "ocaml");
    });
    assert.equal(starts, 0, "highlighting never starts a kernel");
    assert.deepEqual(app.native.consoleErrors.filter(e => !/Content Security Policy|Electron Security Warning/i.test(e)), []);
    console.log(`PASS ${passed} notebook highlighting scenarios in a separate YAAM instance`);
    clearTimeout(watchdog); app.app.exit(0);
  } catch (error) { console.error(error.stack); clearTimeout(watchdog); app.app.exit(1); }
})();
