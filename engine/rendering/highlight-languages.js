// Fence spellings not registered by the packaged Highlight.js grammars.
hljs.registerAliases(["visualbasic", "visual-basic", "vb.net"], { languageName: "vbnet" });
hljs.registerAliases(["assembly", "asm", "nasm", "x86", "x86-64"], { languageName: "x86asm" });
hljs.registerAliases(["common-lisp", "commonlisp"], { languageName: "lisp" });
hljs.registerAliases(["adb", "ads"], { languageName: "ada" });
hljs.registerAliases(["jl"], { languageName: "julia" });
hljs.registerAliases(["systemverilog", "vh"], { languageName: "verilog" });

// Grammars absent from the offline cdn-assets distribution.
hljs.registerLanguage("ampl", (hljs) => ({
  name: "AMPL",
  keywords: {
    keyword: [
      "and", "arc", "binary", "by", "card", "check", "coeff", "complements", "cross", "data", "default",
      "diff", "dimen", "display", "div", "drop", "else", "environ", "exists", "expand", "fix", "for",
      "forall", "function", "if", "in", "include", "integer", "inter", "let", "maximize", "minimize",
      "mod", "model", "node", "not", "option", "or", "ordered", "param", "print", "printf", "problem",
      "prod", "read", "repeat", "reset", "restore", "set", "setof", "solve", "subject", "suffix", "sum",
      "symbolic", "symdiff", "table", "then", "to", "union", "unfix", "var", "while", "within", "write",
    ],
    built_in: "abs ceil cos exp floor log log10 max min round sin sqrt trunc",
    literal: "Infinity",
  },
  contains: [
    hljs.HASH_COMMENT_MODE, hljs.C_BLOCK_COMMENT_MODE,
    { scope: "keyword", match: /\bs\.t\./ },
    { scope: "string", begin: /"/, end: /"/, contains: [hljs.BACKSLASH_ESCAPE, { match: /""/ }] },
    { scope: "string", begin: /'/, end: /'/, contains: [hljs.BACKSLASH_ESCAPE, { match: /''/ }] },
    { scope: "symbol", match: /\.\.|:=|<=|>=|<>|!=/ },
    { scope: "number", match: /(?:\b\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?/ },
  ],
}));

hljs.registerLanguage("mermaid", (hljs) => ({
  name: "Mermaid",
  aliases: ["mmd"],
  keywords: {
    $pattern: /[A-Za-z_]\w*(?:-[A-Za-z0-9_]+)*/,
    keyword: [
      "architecture-beta", "block-beta", "classDiagram", "erDiagram", "flowchart", "gantt", "gitGraph",
      "graph", "journey", "kanban", "mindmap", "packet-beta", "pie", "quadrantChart", "requirementDiagram",
      "sankey-beta", "sequenceDiagram", "stateDiagram", "stateDiagram-v2", "timeline", "xychart-beta",
      "activate", "actor", "alt", "and", "as", "autonumber", "branch", "break", "checkout", "class",
      "classDef", "click", "commit", "deactivate", "direction", "else", "end", "linkStyle", "loop", "merge",
      "Note", "note", "opt", "over", "par", "participant", "rect", "section", "showData", "state", "style",
      "subgraph", "title",
    ],
    literal: "TB TD BT LR RL",
  },
  contains: [
    { scope: "meta", begin: /%%\{/, end: /\}%%/ },
    hljs.COMMENT(/%%/, /$/),
    hljs.QUOTE_STRING_MODE,
    { scope: "symbol", variants: [
      { match: /[|}][|o](?:--|\.\.)[|o][|{]/ }, // ER cardinalities
      { match: /<\|(?:--|\.\.)|(?:--|\.\.)\|>|<?--?>>?|--[ox]|---|==>|-\.->|--?\)/ },
    ] },
    { scope: "string", match: /\|[^|\n]+\|/ },
    hljs.NUMBER_MODE,
  ],
}));

hljs.registerLanguage("lean", (hljs) => ({
  name: "Lean",
  aliases: ["lean4"],
  unicodeRegex: true,
  keywords: {
    $pattern: /[\p{L}_][\p{L}\p{M}\p{N}_'!?]*/u,
    keyword: [
      "abbrev", "as", "at", "attribute", "axiom", "by", "calc", "case", "class", "def", "deriving", "do", "elab", "else",
      "end", "example", "export", "extends", "for", "forall", "from", "fun", "have", "if", "import",
      "in", "inductive", "infix", "instance", "lemma", "let", "macro", "macro_rules", "match",
      "mutual", "namespace", "noncomputable", "notation", "opaque", "open", "partial", "private",
      "protected", "return", "section", "set_option", "show", "structure", "syntax", "termination_by",
      "theorem", "then", "universe", "unsafe", "variable", "variables", "where", "with",
    ],
    built_in: "admit apply assumption cases constructor decide exact induction intro intros obtain rcases refine rfl rw simp simpa sorry",
    type: "Bool Int List Nat Option Prop Sort String Type Unit",
    literal: "true false",
  },
  contains: [
    hljs.COMMENT("--", "$"),
    hljs.COMMENT("/-", "-/", { contains: ["self"] }),
    { scope: "meta", match: /#[A-Za-z_]\w*/ },
    { scope: "symbol", begin: /«/, end: /»/ },
    { scope: "keyword", match: /[∀∃λ]/ },
    hljs.QUOTE_STRING_MODE,
    { scope: "string", match: /'(?:\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/u },
    hljs.C_NUMBER_MODE,
  ],
}));

hljs.registerLanguage("cobol", (hljs) => ({
  name: "COBOL",
  aliases: ["cob", "cbl", "standard-cobol"],
  case_insensitive: true,
  keywords: {
    $pattern: /[a-z][a-z0-9-]*/,
    keyword: [
      "accept", "access", "add", "after", "all", "also", "and", "assign", "at", "before", "by",
      "call", "close", "compute", "configuration", "continue", "copy", "data", "delete",
      "depending", "display", "divide", "division", "else", "end", "end-add", "end-call",
      "end-compute", "end-evaluate", "end-if", "end-perform", "end-read", "end-search",
      "end-write", "environment", "evaluate", "exit", "fd", "file", "file-control", "from",
      "function", "giving", "go", "goback", "id", "identification", "if", "in", "initialize",
      "input", "input-output", "inspect", "into", "invalid", "is", "key", "linkage", "local-storage", "merge",
      "move", "multiply", "not", "occurs", "of", "on", "open", "or", "organization", "other",
      "output", "perform", "pic", "picture", "procedure", "program", "program-id", "read",
      "redefines", "returning", "rewrite", "run", "search", "section", "select", "set",
      "sort", "stop", "string", "subtract", "then", "through", "thru", "times", "to",
      "unstring", "until", "usage", "using", "value", "values", "varying", "when", "with",
      "working-storage", "write",
    ],
    type: "binary comp comp-1 comp-2 comp-3 comp-4 comp-5 computational packed-decimal",
    literal: "false high-values low-values space spaces true zero zeroes zeros",
  },
  contains: [
    // Fixed-format comment indicators occupy column seven. Free-format comments start with *>.
    hljs.COMMENT(/^[ \d]{6}[*\/]/, /$/),
    hljs.COMMENT(/\*>/, /$/),
    { scope: "meta", begin: />>/, end: /$/ },
    { scope: "string", begin: /"/, end: /"/, contains: [{ match: /""/ }] },
    { scope: "string", begin: /'/, end: /'/, contains: [{ match: /''/ }] },
    hljs.NUMBER_MODE,
  ],
}));
