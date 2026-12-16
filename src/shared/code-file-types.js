// File names -> explorer icon and editor language for the Code section.
// Icons are Icons8 iOS glyphs in src/assets/icons/filetypes (see app.css).
(function (root, factory) {
  const kinds = typeof module === "object" && module.exports
    ? require("./chat-attachment-kinds") : root.YAAMChatAttachmentKinds;
  const api = factory(kinds);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMCodeFileTypes = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (kinds) {
  const ICON_EXTENSIONS = Object.freeze({
    c: ["c", "h"],
    cpp: ["cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "h++", "ino"],
    csharp: ["cs", "csx"],
    css: ["css", "less"],
    sass: ["scss", "sass"],
    html: ["html", "htm", "xhtml", "vue", "svelte"],
    javascript: ["js", "mjs", "cjs", "jsx"],
    typescript: ["ts", "mts", "cts", "tsx"],
    json: ["json", "jsonc", "json5", "webmanifest", "map"],
    xml: ["xml", "xsd", "xsl", "xslt", "plist", "csproj", "xaml"],
    python: ["py", "pyw", "pyi", "ipynb"],
    rust: ["rs"],
    go: ["go"],
    lua: ["lua"],
    config: ["yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties", "editorconfig"],
    sql: ["sql", "mysql", "pgsql"],
    database: ["db", "sqlite", "sqlite3"],
    text: ["txt", "text"],
    markdown: ["md", "markdown", "mdx", "rst"],
    image: [...(kinds?.IMAGE || []), "svg", "ico"],
    audio: ["mp3", "wav", "ogg", "flac", "m4a"],
    video: ["mp4", "mov", "avi", "mkv", "webm"],
    java: ["java", "class", "jar"],
    kotlin: ["kt", "kts"],
    swift: ["swift"],
    php: ["php"],
    ruby: ["rb", "erb", "gemspec"],
    shell: ["sh", "bash", "zsh", "fish", "command", "bat", "cmd"],
    powershell: ["ps1", "psm1", "psd1"],
    archive: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"],
    pdf: ["pdf"],
    csv: ["csv", "tsv"],
    log: ["log"],
    binary: ["exe", "dll", "so", "dylib", "bin", "o", "a", "wasm", "pyc"],
    lock: ["lock"],
    code: ["dart", "scala", "r", "pl", "pm", "ex", "exs", "erl", "hs", "clj", "fs", "vb", "pas", "asm", "s",
      "m", "mm", "zig", "nim", "jl", "tf", "proto", "graphql", "gql", "sol", "v", "sv", "vhd", "tcl", "groovy",
      "gradle", "cmake"],
  });
  const ICON_NAMES = Object.freeze({
    docker: ["dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", ".dockerignore"],
    git: [".gitignore", ".gitattributes", ".gitmodules", ".gitkeep"],
    lock: ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "poetry.lock", "gemfile.lock"],
    config: ["makefile", "cmakelists.txt", ".env", ".editorconfig", ".npmrc", ".prettierrc", ".eslintrc"],
    text: ["license", "licence", "notice", "authors", "changelog"],
    markdown: ["readme"],
    ruby: ["gemfile", "rakefile"],
  });
  // Only what the editor's own extension table does not already recognise.
  const LANGUAGE_EXTENSIONS = Object.freeze({
    ini: ["toml", "cfg", "conf", "env", "properties", "editorconfig"],
    json: ["jsonc", "json5", "webmanifest", "map", "ipynb"],
    xml: ["plist", "xaml"],
    shell: ["zsh", "fish", "command"],
    html: ["vue", "svelte"],
    python: ["pyw", "pyi"],
  });
  const LANGUAGE_NAMES = Object.freeze({
    ini: [".env", ".editorconfig", ".npmrc", ".gitconfig"],
    json: [".prettierrc", ".eslintrc", ".babelrc"],
    shell: [".bashrc", ".zshrc", ".profile", ".bash_profile"],
    ruby: ["gemfile", "rakefile"],
    dockerfile: ["containerfile"],
  });

  const invert = (table) => {
    const map = new Map();
    for (const [value, keys] of Object.entries(table)) for (const key of keys) if (!map.has(key)) map.set(key, value);
    return map;
  };
  const iconByExtension = invert(ICON_EXTENSIONS), iconByName = invert(ICON_NAMES);
  const languageByExtension = invert(LANGUAGE_EXTENSIONS), languageByName = invert(LANGUAGE_NAMES);

  function baseName(name) {
    return String(name || "").split(/[\\/]/).pop().toLowerCase();
  }

  // ".env.local" and "Dockerfile.dev" keep the identity of their first part.
  function lookup(name, byName, byExtension) {
    const base = baseName(name);
    if (byName.has(base)) return byName.get(base);
    const extension = kinds.extensionOf(base);
    if (byExtension.has(extension)) return byExtension.get(extension);
    const stem = base.startsWith(".") ? `.${base.slice(1).split(".")[0]}` : base.split(".")[0];
    return stem !== base && byName.has(stem) ? byName.get(stem) : "";
  }

  const ICONS = Object.freeze([...new Set([...Object.keys(ICON_EXTENSIONS), ...Object.keys(ICON_NAMES), "file"])].sort());

  return Object.freeze({
    ICONS,
    iconFor: (name) => lookup(name, iconByName, iconByExtension) || "file",
    languageFor: (name) => lookup(name, languageByName, languageByExtension),
  });
});
