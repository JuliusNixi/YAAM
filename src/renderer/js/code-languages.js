/* Notebook metadata uses kernel, CodeMirror and MIME names, not necessarily
 * Monaco IDs. Share the editor's bundled tokenizers and add the missing OCaml
 * grammar locally; no language server or kernel is needed for highlighting. */
(() => {
  "use strict";
  const tables = new WeakMap();
  const aliases = {
    python2: "python", python3: "python", ipython: "python", ipython3: "python",
    js: "javascript", node: "javascript", nodejs: "javascript", "node.js": "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", "c++": "cpp", "c#": "csharp", "f#": "fsharp",
    bash: "shell", sh: "shell", zsh: "shell", "shell-script": "shell",
    golang: "go", ir: "r", irkernel: "r",
    ml: "ocaml", "text/x-ocaml": "ocaml", "text/x-csrc": "c", "text/x-c++src": "cpp",
    "text/x-csharp": "csharp", "text/x-python": "python", "text/x-ipython": "python",
    "text/x-rsrc": "r", "text/x-sh": "shell",
  };
  function resolve(monaco, name) {
    if (typeof name !== "string" || !name.trim()) return null;
    const languages = monaco.languages.getLanguages();
    let cached = tables.get(monaco);
    if (!cached || cached.count !== languages.length) {
      const names = new Map();
      for (const language of languages) for (const key of [language.id, ...(language.aliases || []), ...(language.mimetypes || []), ...(language.extensions || [])]) {
        names.set(key.toLowerCase(), language.id);
      }
      cached = { count: languages.length, names }; tables.set(monaco, cached);
    }
    const key = name.trim().toLowerCase();
    return cached.names.get(aliases[key] || key) || null;
  }
  function notebookLanguage(monaco, metadata, config, cellMetadata = {}) {
    const override = resolve(monaco, cellMetadata.vscode?.languageId);
    if (override) return override;
    if (config.mode === "python") return "python";
    if (!["jupyter", "remote"].includes(config.mode)) return resolve(monaco, config.language) || resolve(monaco, config.extension) || "plaintext";
    const info = metadata.language_info || {};
    const candidates = [info.name, metadata.kernelspec?.language,
      typeof info.codemirror_mode === "string" ? info.codemirror_mode : info.codemirror_mode?.name,
      info.pygments_lexer, info.mimetype, info.file_extension];
    for (const candidate of candidates) {
      const language = resolve(monaco, candidate);
      if (language) return language;
    }
    return candidates.some(value => typeof value === "string" && value.trim()) ? "plaintext" : "python";
  }
  function register(monaco) {
    if (monaco.languages.getLanguages().some(language => language.id === "ocaml")) return;
    monaco.languages.register({ id: "ocaml", aliases: ["OCaml", "ocaml", "ml"], extensions: [".ml", ".mli"], mimetypes: ["text/x-ocaml"] });
    monaco.languages.setLanguageConfiguration("ocaml", {
      comments: { blockComment: ["(*", "*)"] },
      brackets: [["{", "}"], ["[", "]"], ["(", ")"]],
      autoClosingPairs: [
        { open: "{", close: "}" }, { open: "[", close: "]" }, { open: "(", close: ")" },
        { open: '"', close: '"', notIn: ["string", "comment"] },
        { open: "(*", close: "*)", notIn: ["string"] },
      ],
      // Apostrophes belong to type variables and identifiers as well as chars.
      surroundingPairs: [{ open: "{", close: "}" }, { open: "[", close: "]" }, { open: "(", close: ")" }, { open: '"', close: '"' }],
      wordPattern: /[a-zA-Z_][\w']*/,
    });
    monaco.languages.setMonarchTokensProvider("ocaml", {
      tokenPostfix: ".ocaml",
      keywords: "and as assert asr begin class constraint do done downto else end exception external false for fun function functor if in include inherit initializer land lazy let lor lsl lsr lxor match method mod module mutable new nonrec object of open or private rec sig struct then to true try type val virtual when while with".split(" "),
      types: "array bool bytes char exn float int int32 int64 lazy_t list nativeint option ref result string unit in_channel out_channel".split(" "),
      escapes: /\\(?:[\\"'ntbr ]|[0-9]{3}|x[0-9a-fA-F]{2}|o[0-7]{3}|u\{[0-9a-fA-F]+\})/,
      tokenizer: {
        root: [
          [/\s+/, ""],
          [/\(\*/, "comment", "@comment"],
          [/\{([a-z_]*)\|/, "string", "@quoted.$1"],
          [/"/, "string", "@string"],
          [/'(?:[^\\'\r\n]|@escapes)'/, "string"],
          [/'[a-z_][\w']*/, "type.identifier"],
          [/`[A-Za-z_][\w']*/, "type.identifier"],
          [/[A-Z][\w']*/, "type.identifier"],
          [/\b(?:let|and)[!$%&*+\-./:<=>?@^|~]+/, "keyword"],
          [/[a-z_][\w']*/, { cases: { "@keywords": "keyword", "@types": "type", "@default": "identifier" } }],
          [/0[xX][\da-fA-F_]+(?:\.[\da-fA-F_]*)?(?:[pP][+-]?[\d_]+)?[lLn]?/, "number.hex"],
          [/0[oO][0-7_]+[lLn]?|0[bB][01_]+[lLn]?/, "number"],
          [/\d[\d_]*(?:\.(?!\.)[\d_]*)?(?:[eE][+-]?[\d_]+)?[lLn]?/, "number"],
          [/#\s*[a-z_][\w']*/, "annotation"],
          [/\[@{1,3}|\[%{1,2}/, "annotation"],
          [/[{}()[\]]/, "@brackets"],
          [/[;,.]/, "delimiter"],
          [/[!$%&*+\-./:<=>?@^|~]+/, "operator"],
        ],
        comment: [
          [/\(\*/, "comment", "@push"],
          [/\*\)/, "comment", "@pop"],
          [/"/, "comment", "@commentString"],
          [/\{([a-z_]*)\|/, "comment", "@commentQuoted.$1"],
          [/[^(*"{]+/, "comment"],
          [/./, "comment"],
        ],
        commentString: [[/\\./, "comment"], [/"/, "comment", "@pop"], [/[^\\"]+/, "comment"], [/./, "comment"]],
        commentQuoted: [[/\|([a-z_]*)\}/, { cases: { "$1==$S2": { token: "comment", next: "@pop" }, "@default": "comment" } }], [/[^|]+/, "comment"], [/\|/, "comment"]],
        string: [
          [/@escapes/, "string.escape"], [/\\$/, "string.escape"], [/\\./, "string.escape.invalid"],
          [/"/, "string", "@pop"], [/[^\\"]+/, "string"],
        ],
        quoted: [[/\|([a-z_]*)\}/, { cases: { "$1==$S2": { token: "string", next: "@pop" }, "@default": "string" } }], [/[^|]+/, "string"], [/\|/, "string"]],
      },
    });
  }
  window.YAAMCodeLanguages = { register, resolve, notebookLanguage };
})();
