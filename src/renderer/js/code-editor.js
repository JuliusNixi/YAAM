/* The Code section's text editor: Monaco, the editor behind VS Code, dressed in
 * YAAM colours. It is loaded on first use, never at startup. Highlighting,
 * the minimap, multiple cursors and large-file handling are Monaco's; folding
 * regions come from code-folding.js (brackets and indentation together); the
 * find/replace bar, menus and every other visible string are YAAM's so they
 * follow the app's translations. Language servers (diagnostics, hovers,
 * IntelliSense) stay off: they are heavy on huge files and English-only. */
(() => {
  "use strict";
  // The AMD loader adds global define/require. Every UMD library of this page
  // is loaded before it (Mermaid and PDF.js run in a sandbox or as modules).
  const BASE = new URL("../../../node_modules/monaco-editor/min/vs", document.currentScript.src).href;
  const MONACO_LOCALES = new Set(["cs", "de", "es", "fr", "it", "ja", "ko", "pl", "pt-br", "ru", "tr", "zh-cn", "zh-tw"]);
  const THEME = "YAAM";
  const FIND_LIMIT = 10000;
  const FOLD_GUTTER_CHARS = 5; // room for the fold arrow before the numbers, plus a gap after them
  const FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
  const translate = (key, vars) => (typeof t === "function" ? t(key, vars) : key);
  let loading = null;
  let documentSerial = 0;

  function load() {
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `${BASE}/loader.js`;
      script.onerror = () => reject(new Error("The editor could not be loaded."));
      script.onload = async () => {
        try {
          // Monaco's few own strings (mostly tooltips) follow the app language.
          const language = String(window.YAAM?.getI18nSync?.()?.language || "").toLowerCase();
          // Current language packs set globals; they do not call AMD define.
          // Loading one through availableLanguages leaves editor.main waiting
          // forever. Load the script before any editor modules evaluate.
          if (MONACO_LOCALES.has(language)) await new Promise((done, fail) => {
            const locale = document.createElement("script");
            locale.src = `${BASE}/nls/lang/${language}.js`;
            locale.onload = done; locale.onerror = fail;
            document.head.append(locale);
          });
          window.require.config({ paths: { vs: BASE } });
          window.require(["vs/editor/editor.main"], () => {
            try { configure(window.monaco); resolve(window.monaco); }
            catch (error) { reject(error); }
          }, reject);
        } catch (error) { reject(error); }
      };
      document.head.append(script);
    });
    loading.catch(() => { loading = null; });
    return loading;
  }

  /* ---------------------------------------------------------------- theme */

  function toHex(value, fallback) {
    const canvas = toHex.canvas ||= Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "#010203";
    context.fillStyle = String(value || "").trim() || fallback;
    if (context.fillStyle === "#010203" && fallback) context.fillStyle = fallback;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return `#${[r, g, b].map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
  }

  // share = how much of the first colour remains.
  function mix(first, second, share) {
    const channels = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
    const a = channels(first), b = channels(second);
    return `#${a.map((channel, index) => Math.round(channel * share + b[index] * (1 - share)).toString(16).padStart(2, "0")).join("")}`;
  }

  // Syntax colours come from the chat's code blocks, so both always agree.
  function syntaxPalette() {
    const classes = ["hljs-comment", "hljs-keyword", "hljs-string", "hljs-number", "hljs-title", "hljs-meta", "hljs-deletion"];
    const probe = document.createElement("div");
    probe.className = "markdown-code-block";
    probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
    for (const name of classes) probe.append(Object.assign(document.createElement("span"), { className: name }));
    document.body.append(probe);
    const palette = Object.fromEntries([...probe.children].map(span => [span.className.slice(5), toHex(getComputedStyle(span).color)]));
    probe.remove();
    return palette;
  }

  function defineTheme(monaco) {
    const root = getComputedStyle(document.documentElement);
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    const base = toHex(root.getPropertyValue("--color-base-100"), dark ? "#1d232a" : "#ffffff");
    const panel = toHex(root.getPropertyValue("--color-base-200"), base);
    const text = toHex(root.getPropertyValue("--color-base-content"), dark ? "#e5e7eb" : "#1f2937");
    const syntax = syntaxPalette();
    const color = hex => hex.slice(1);
    const soft = share => mix(text, base, share);
    const rule = (token, hex, fontStyle) => ({ token, foreground: color(hex), ...(fontStyle ? { fontStyle } : {}) });
    monaco.editor.defineTheme(THEME, {
      base: dark ? "vs-dark" : "vs",
      inherit: true,
      rules: [
        rule("", text),
        rule("comment", syntax.comment, "italic"),
        ...["keyword", "storage", "constant.language", "tag.id.pug", "tag.class.pug"].map(token => rule(token, syntax.keyword)),
        ...["string", "regexp", "attribute.value", "string.sql", "string.yaml"].map(token => rule(token, syntax.string)),
        ...["number", "attribute.name", "variable", "variable.predefined", "string.key.json", "key", "constant"].map(token => rule(token, syntax.number)),
        ...["type", "type.identifier", "tag", "metatag", "predefined", "support.function", "entity.name"].map(token => rule(token, syntax.title)),
        ...["annotation", "meta", "namespace", "string.link", "string.escape", "attribute.value.unit", "attribute.value.hex"].map(token => rule(token, syntax.meta)),
        rule("invalid", syntax.deletion),
        { token: "emphasis", fontStyle: "italic" },
        { token: "strong", fontStyle: "bold" },
        ...["delimiter", "operator", "identifier"].map(token => rule(token, text)),
      ],
      colors: {
        "editor.background": base,
        "editor.foreground": text,
        "editorGutter.background": base,
        "editorLineNumber.foreground": soft(0.4),
        "editorLineNumber.activeForeground": text,
        "editorCursor.foreground": text,
        "editor.lineHighlightBackground": soft(0.04),
        "editor.lineHighlightBorder": "#00000000",
        "editor.selectionBackground": soft(0.2),
        "editor.inactiveSelectionBackground": soft(0.12),
        "editor.selectionHighlightBackground": soft(0.1),
        "editor.wordHighlightBackground": soft(0.1),
        "editor.wordHighlightStrongBackground": soft(0.14),
        "editor.foldBackground": soft(0.06),
        "editorIndentGuide.background1": soft(0.1),
        "editorIndentGuide.activeBackground1": soft(0.28),
        "editorWhitespace.foreground": soft(0.22),
        "editorBracketMatch.background": soft(0.14),
        "editorBracketMatch.border": "#00000000",
        "editorOverviewRuler.border": "#00000000",
        "editorWidget.background": panel,
        "editorWidget.border": soft(0.18),
        "editorSuggestWidget.background": panel,
        "editorSuggestWidget.border": soft(0.18),
        "editorSuggestWidget.selectedBackground": soft(0.12),
        "editorHoverWidget.background": panel,
        "editorHoverWidget.border": soft(0.18),
        "minimap.background": base,
        "minimapSlider.background": `${text}1f`,
        "minimapSlider.hoverBackground": `${text}33`,
        "minimapSlider.activeBackground": `${text}47`,
        "scrollbar.shadow": "#00000000",
        "scrollbarSlider.background": `${text}26`,
        "scrollbarSlider.hoverBackground": `${text}40`,
        "scrollbarSlider.activeBackground": `${text}59`,
        "focusBorder": "#00000000",
      },
    });
    monaco.editor.setTheme(THEME);
  }

  function configure(monaco) {
    window.YAAMCodeLanguages.register(monaco);
    // Keep only the tokenizer of each bundled language service.
    const off = { completionItems: false, hovers: false, documentSymbols: false, definitions: false, references: false,
      documentHighlights: false, rename: false, colors: false, foldingRanges: false, diagnostics: false, selectionRanges: false,
      documentFormattingEdits: false, documentRangeFormattingEdits: false, links: false, signatureHelp: false,
      onTypeFormattingEdits: false, codeActions: false, inlayHints: false, tokens: true };
    const services = [
      ...Object.values(monaco.typescript || monaco.languages.typescript || {}),
      ...Object.values(monaco.json || monaco.languages.json || {}),
      ...Object.values(monaco.css || monaco.languages.css || {}),
      ...Object.values(monaco.html || monaco.languages.html || {}),
    ];
    for (const defaults of services) {
      if (typeof defaults?.setModeConfiguration !== "function") continue;
      const known = Object.keys(defaults.modeConfiguration || {});
      defaults.setModeConfiguration(Object.fromEntries((known.length ? known : Object.keys(off)).map(key => [key, off[key] === true])));
    }
    defineTheme(monaco);
    // Regions from bracket pairs and indentation together, for every language:
    // a function with an empty body gets its fold arrow too (code-folding.js).
    if (window.YAAMCodeFolding) monaco.languages.registerFoldingRangeProvider("*", window.YAAMCodeFolding.createProvider(monaco));
    new MutationObserver(() => defineTheme(monaco))
      .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  /* ------------------------------------------------------------ documents */

  // Monaco's own table (extensions, file names, first line) comes first; the
  // YAAM table fills its gaps (.toml, .env, Gemfile...). Unknown files stay plain.
  function languageFor(monaco, name, firstLine) {
    const lower = name.toLowerCase();
    const known = new Set(monaco.languages.getLanguages().map(language => language.id));
    // Monaco also assigns .ml/.mli to F#; prefer our dedicated OCaml grammar.
    if (/\.mli?$/.test(lower) && known.has("ocaml")) return "ocaml";
    const detected = monaco.languages.getLanguages().find(language =>
      (language.filenames || []).some(file => file.toLowerCase() === lower) ||
      (language.extensions || []).some(extension => lower.endsWith(extension.toLowerCase())) ||
      (language.firstLine && firstLine && new RegExp(language.firstLine).test(firstLine)));
    if (detected) return detected.id;
    const wanted = window.YAAMCodeFileTypes?.languageFor(name);
    return wanted && known.has(wanted) ? wanted : "plaintext";
  }

  // One document per open file. Its model outlives the panel while it has
  // unsaved edits, so switching files never silently discards work.
  function createDocument(monaco, { path, content, encoding, version }) {
    const name = path.split("/").pop();
    // The authority keeps the URI unique when files are renamed, recreated or
    // share a name in other folders.
    const uri = monaco.Uri.from({ scheme: "YAAM-code", authority: `doc${++documentSerial}`, path: `/${name}` });
    const model = monaco.editor.createModel(content, languageFor(monaco, name, content.split(/\r?\n/, 1)[0]), uri);
    // Brackets stay plain, like in the chat's code blocks.
    model.updateOptions({ bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } });
    const listeners = new Set();
    const doc = {
      path, model, encoding, version, viewState: null, changedOnDisk: false,
      savedVersionId: model.getAlternativeVersionId(),
      get name() { return this.path.split("/").pop(); },
      // Undoing back to the saved text clears the mark, as in VS Code.
      get dirty() { return model.getAlternativeVersionId() !== this.savedVersionId; },
      onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      // Owners with deferred edits (notebooks) report a changed dirty state.
      refresh() { if (doc.dirty !== wasDirty) notify(); },
      markSaved({ encoding: nextEncoding, version: nextVersion }, savedVersionId) {
        this.savedVersionId = savedVersionId;
        this.encoding = nextEncoding || this.encoding;
        this.version = nextVersion || this.version;
        this.changedOnDisk = false;
        notify();
      },
      // A clean file changed by someone else: adopt the new text, keep undo.
      reload({ content: text, encoding: nextEncoding, version: nextVersion }) {
        if (text !== model.getValue()) {
          model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null);
          model.pushStackElement();
        }
        this.markSaved({ encoding: nextEncoding, version: nextVersion }, model.getAlternativeVersionId());
      },
      rename(nextPath) {
        this.path = nextPath;
        const language = languageFor(monaco, this.name, model.getLineContent(1));
        if (language !== model.getLanguageId()) monaco.editor.setModelLanguage(model, language);
        notify();
      },
      dispose() { subscription.dispose(); listeners.clear(); model.dispose(); },
    };
    let wasDirty = false;
    function notify() { wasDirty = doc.dirty; for (const listener of [...listeners]) listener(doc); }
    const subscription = model.onDidChangeContent(() => { if (doc.dirty !== wasDirty) notify(); });
    return doc;
  }

  /* --------------------------------------------------------- find/replace */

  // "$1", "$&" and "$$" as in JavaScript; "\n" and "\t" as typed in VS Code.
  function expandReplacement(pattern, groups) {
    return pattern.replace(/\$\$|\$&|\$(\d{1,2})|\\n|\\t|\\\\/g, (token, index) => {
      if (token === "$$") return "$";
      if (token === "$&") return groups[0] ?? "";
      if (token === "\\n") return "\n";
      if (token === "\\t") return "\t";
      if (token === "\\\\") return "\\";
      if (Number(index) < groups.length) return groups[Number(index)] ?? "";
      // "$12" with a single group is group 1 followed by a literal 2.
      return index.length === 2 && Number(index[0]) < groups.length && index[0] !== "0" ? `${groups[Number(index[0])] ?? ""}${index[1]}` : token;
    });
  }

  function createFind(monaco, editor, root, { onClose }) {
    const bar = root.querySelector(".code-find"), input = root.querySelector(".code-find-input");
    const replaceRow = root.querySelector(".code-replace-row"), replaceInput = root.querySelector(".code-replace-input");
    const count = root.querySelector(".code-find-count"), toggle = root.querySelector(".code-find-toggle");
    const previous = root.querySelector(".code-find-prev"), next = root.querySelector(".code-find-next");
    const replaceOne = root.querySelector(".code-replace-one"), replaceAll = root.querySelector(".code-replace-all");
    const options = { matchCase: false, wholeWord: false, regex: false };
    const all = editor.createDecorationsCollection(), current = editor.createDecorationsCollection();
    const visible = editor.createContextKey("YAAMFindVisible", false);
    let matches = [], selected = -1, limited = false, invalid = false, timer = 0;

    // Highlights keep the chat search colours; dark text stays readable on them in both themes.
    const matchStyle = className => ({ className, inlineClassName: "code-find-text", stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
      overviewRuler: { color: "#fb923c", position: monaco.editor.OverviewRulerLane.Center },
      minimap: { color: "#fb923c", position: monaco.editor.MinimapPosition.Inline } });

    function find(limit) {
      const model = editor.getModel();
      if (!model || !input.value) return [];
      const separators = options.wholeWord ? editor.getOption(monaco.editor.EditorOption.wordSeparators) : null;
      return model.findMatches(input.value, false, options.regex, options.matchCase, separators, options.regex, limit);
    }

    function paint() {
      const total = matches.length;
      count.textContent = input.value && !total ? translate("No results") : `${total ? selected + 1 : 0} / ${total}${limited ? "+" : ""}`;
      count.setAttribute("aria-label", translate("Match {current} of {total}", { current: total ? selected + 1 : 0, total }));
      input.setAttribute("aria-invalid", String(invalid));
      previous.disabled = next.disabled = total < 2;
      replaceOne.disabled = replaceAll.disabled = !total || editor.getOption(monaco.editor.EditorOption.readOnly);
      current.set(selected >= 0 ? [{ range: matches[selected].range, options: matchStyle("code-find-match-current") }] : []);
    }

    function search({ reveal = false } = {}) {
      clearTimeout(timer); timer = 0;
      if (bar.hidden) return;
      invalid = false;
      try {
        if (options.regex) new RegExp(input.value, "u");
        matches = find(FIND_LIMIT + 1);
      } catch { matches = []; invalid = true; }
      limited = matches.length > FIND_LIMIT;
      if (limited) matches.length = FIND_LIMIT;
      all.set(matches.map(match => ({ range: match.range, options: matchStyle("code-find-match") })));
      // Start from the match at or after the cursor.
      const position = editor.getSelection()?.getStartPosition();
      selected = !matches.length ? -1 : Math.max(0, matches.findIndex(match => position && !match.range.getEndPosition().isBefore(position)));
      if (reveal && selected >= 0) show();
      paint();
    }

    function show() {
      const range = matches[selected]?.range;
      if (!range) return;
      editor.setSelection(range);
      editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Smooth);
    }

    function step(direction) {
      if (timer) search();
      if (!matches.length) return;
      selected = (selected + direction + matches.length) % matches.length;
      show();
      paint();
    }

    function replacement(match) {
      return options.regex ? expandReplacement(replaceInput.value, match.matches || [""]) : replaceInput.value;
    }

    function replaceCurrent() {
      if (timer) search();
      const match = matches[selected];
      if (!match || replaceOne.disabled) return;
      // First click selects the match; the next one replaces it.
      if (!editor.getSelection()?.equalsRange(match.range)) { show(); return; }
      editor.pushUndoStop();
      editor.executeEdits("YAAM-replace", [{ range: match.range, text: replacement(match), forceMoveMarkers: true }]);
      editor.pushUndoStop();
      search({ reveal: true });
    }

    function replaceEverything() {
      if (replaceAll.disabled) return;
      let found;
      try { found = find(); } catch { return; }
      if (!found.length) return;
      editor.pushUndoStop();
      editor.executeEdits("YAAM-replace-all", found.map(match => ({ range: match.range, text: replacement(match), forceMoveMarkers: true })));
      editor.pushUndoStop();
      search();
    }

    function setReplace(open) {
      replaceRow.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      bar.classList.toggle("is-replacing", open);
    }

    function open({ replace = false } = {}) {
      const selection = editor.getSelection(), model = editor.getModel();
      const seed = model && selection && !selection.isEmpty() && selection.startLineNumber === selection.endLineNumber
        ? model.getValueInRange(selection) : "";
      if (seed) input.value = seed;
      bar.hidden = false;
      visible.set(true);
      if (replace) setReplace(true);
      search();
      const field = replace && input.value ? replaceInput : input;
      field.focus();
      field.select();
    }

    function close({ focus = true } = {}) {
      if (bar.hidden) return;
      clearTimeout(timer); timer = 0;
      bar.hidden = true;
      visible.set(false);
      matches = []; selected = -1;
      all.clear(); current.clear();
      if (focus) onClose?.();
    }

    const later = () => { if (!bar.hidden && !timer) timer = setTimeout(() => search(), 180); };
    input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => search({ reveal: true }), 120); });
    for (const field of [input, replaceInput]) {
      field.addEventListener("keydown", event => {
        if (event.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        else if (event.key === "Enter") {
          event.preventDefault(); event.stopPropagation();
          if (field === input) step(event.shiftKey ? -1 : 1);
          else if ((event.ctrlKey || event.metaKey) && event.altKey) replaceEverything();
          else replaceCurrent();
        }
      });
    }
    for (const button of root.querySelectorAll(".code-find-option")) {
      button.addEventListener("click", () => {
        const name = button.dataset.findOption;
        options[name] = !options[name];
        button.setAttribute("aria-pressed", String(options[name]));
        search({ reveal: true });
      });
    }
    previous.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    replaceOne.addEventListener("click", replaceCurrent);
    replaceAll.addEventListener("click", replaceEverything);
    toggle.addEventListener("click", () => { setReplace(replaceRow.hidden); (replaceRow.hidden ? input : replaceInput).focus(); });
    root.querySelector(".code-find-close").addEventListener("click", () => close());
    const subscriptions = [editor.onDidChangeModelContent(later), editor.onDidChangeModel(() => search())];

    return {
      open, close, next: () => step(1), previous: () => step(-1),
      get isOpen() { return !bar.hidden; },
      dispose() { close({ focus: false }); clearTimeout(timer); for (const item of subscriptions) item.dispose(); },
    };
  }

  /* --------------------------------------------------------------- editor */

  function createEditor(monaco, root, { onFocus, onContextMenu, onSave } = {}) {
    const host = root.querySelector(".code-editor-host");
    const editor = monaco.editor.create(host, {
      model: null,
      theme: THEME,
      fontFamily: FONT,
      fontSize: 13,
      lineHeight: 20,
      lineNumbers: "on",
      // The fold arrow sits before the number: the number column is widened
      // and the arrow is drawn in its free left part (see app.css).
      lineDecorationsWidth: 0,
      lineNumbersMinChars: 1 + FOLD_GUTTER_CHARS,
      glyphMargin: false,
      folding: true,
      foldingStrategy: "auto",
      showFoldingControls: "always",
      minimap: { enabled: true, renderCharacters: true, showSlider: "mouseover", maxColumn: 100 },
      multiCursorModifier: "ctrlCmd",
      contextmenu: false,
      links: false,
      dropIntoEditor: { enabled: false },
      stickyScroll: { enabled: false },
      guides: { indentation: true, bracketPairs: false },
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false },
      unusualLineTerminators: "auto",
      wordBasedSuggestions: "currentDocument",
      renderWhitespace: "selection",
      renderLineHighlight: "line",
      occurrencesHighlight: "singleFile",
      smoothScrolling: false,
      mouseWheelZoom: false,
      largeFileOptimizations: true,
      fixedOverflowWidgets: true,
      padding: { top: 6, bottom: 6 },
      scrollbar: { useShadows: false, verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    });
    let doc = null;
    // Resizing on the next frame (instead of Monaco's automaticLayout) keeps
    // split dragging smooth and avoids ResizeObserver loop warnings.
    // Sizes are rounded down: a panel is often a fraction of a pixel tall, and
    // an editor rounded up would overflow it and make the view's scrollbars flicker.
    let layoutFrame = 0;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      // A hidden panel (another section is shown) keeps its layout: resizing
      // to zero and back re-rendered the whole editor on every return.
      if (!width && !height) return;
      cancelAnimationFrame(layoutFrame);
      layoutFrame = requestAnimationFrame(() => editor.layout({ width: Math.floor(width), height: Math.floor(height) }));
    });
    resize.observe(host);
    const find = createFind(monaco, editor, root, { onClose: () => editor.focus() });
    const { KeyMod, KeyCode } = monaco;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    // Monaco shares dynamic keybindings between editors: without this guard the
    // panel created last would answer the shortcuts of every other panel.
    const bind = (keys, run, when) => editor.addCommand(keys, run, [`editorId == '${editor.getId()}'`, when].filter(Boolean).join(" && "));
    bind(KeyMod.CtrlCmd | KeyCode.KeyF, () => find.open());
    bind(mac ? KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyF : KeyMod.CtrlCmd | KeyCode.KeyH, () => find.open({ replace: true }));
    bind(KeyCode.F3, () => (find.isOpen ? find.next() : find.open()));
    bind(KeyMod.Shift | KeyCode.F3, () => (find.isOpen ? find.previous() : find.open()));
    bind(KeyMod.CtrlCmd | KeyCode.KeyG, () => (find.isOpen ? find.next() : find.open()));
    bind(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyG, () => (find.isOpen ? find.previous() : find.open()));
    bind(KeyCode.Escape, () => find.close(), "YAAMFindVisible && !suggestWidgetVisible && !parameterHintsVisible && !renameInputVisible");
    bind(KeyMod.CtrlCmd | KeyCode.KeyS, () => onSave?.());
    bind(KeyCode.F1, () => {}); // Monaco's own command palette is not part of YAAM.

    function fitLineNumbers() {
      const digits = String(editor.getModel()?.getLineCount() || 1).length;
      const wanted = digits + FOLD_GUTTER_CHARS;
      if (editor.getOption(monaco.editor.EditorOption.lineNumbersMinChars) !== wanted) editor.updateOptions({ lineNumbersMinChars: wanted });
    }

    // The arrow is drawn over the number column, where Monaco would select the
    // line: take the click before Monaco and fold that line instead.
    function foldArrow(event) {
      const arrow = event.target.closest?.(".cldr[class*='codicon-folding']");
      if (!arrow || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type !== "pointerdown" && event.type !== "mousedown") return;
      if (event.type === "mousedown" && window.PointerEvent) return;
      const line = editor.getTargetAtClientPoint(event.clientX, event.clientY)?.position?.lineNumber;
      if (!line) return;
      const collapsed = /codicon-folding(-manual)?-collapsed/.test(arrow.className);
      editor.trigger("YAAM", collapsed ? "editor.unfold" : "editor.fold", { selectionLines: [line - 1] });
    }
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) host.addEventListener(type, foldArrow, true);

    host.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu?.(event);
    });
    const subscriptions = [
      editor.onDidFocusEditorWidget(() => onFocus?.()),
      editor.onDidChangeModel(fitLineNumbers),
      editor.onDidChangeModelContent(fitLineNumbers),
    ];
    const markdownPreview = window.YAAMCodeMarkdownPreview?.create(root, editor);

    const api = {
      editor, find,
      get document() { return doc; },
      // Shows a document, remembering cursor, scroll and folds of the previous one.
      show(next) {
        if (doc) doc.viewState = editor.saveViewState();
        doc = next;
        editor.setModel(next ? next.model : null);
        editor.updateOptions({ ariaLabel: next ? next.name : "" });
        if (next?.viewState) editor.restoreViewState(next.viewState);
        markdownPreview?.show(next);
      },
      viewState() { return doc ? editor.saveViewState() : null; },
      focus() { editor.focus(); },
      run(action) {
        editor.focus();
        if (action === "find") return find.open();
        if (action === "replace") return find.open({ replace: true });
        if (action === "select-all") return editor.setSelection(editor.getModel().getFullModelRange());
        const selection = editor.getSelection(), model = editor.getModel();
        if (action === "paste") return window.YAAM?.pasteChatText?.();
        if (!model || !selection || selection.isEmpty()) return undefined;
        const selections = editor.getSelections() || [selection];
        void window.YAAM?.copyOutputCode?.(selections.map(item => model.getValueInRange(item)).join(model.getEOL()));
        if (action !== "cut") return undefined;
        editor.pushUndoStop();
        editor.executeEdits("YAAM-cut", selections.map(range => ({ range, text: "" })));
        editor.pushUndoStop();
        return undefined;
      },
      dispose() {
        markdownPreview?.dispose();
        resize.disconnect();
        cancelAnimationFrame(layoutFrame);
        for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) host.removeEventListener(type, foldArrow, true);
        for (const item of subscriptions) item.dispose();
        find.dispose();
        editor.setModel(null);
        editor.dispose();
      },
    };
    return api;
  }

  /* ----------------------------------------------------------------- diff */

  // A read-only side-by-side comparison of two texts of a file (Git changes),
  // in the same theme and font as the editor.
  function createDiffEditor(monaco, root, { onFocus } = {}) {
    const host = root.querySelector(".code-editor-host");
    const editor = monaco.editor.createDiffEditor(host, {
      theme: THEME,
      fontFamily: FONT,
      fontSize: 13,
      lineHeight: 20,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      enableSplitViewResizing: true,
      renderIndicators: true,
      renderMarginRevertIcon: false,
      ignoreTrimWhitespace: false,
      lineNumbers: "on",
      lineNumbersMinChars: 3,
      folding: false,
      glyphMargin: false,
      minimap: { enabled: false },
      contextmenu: false,
      links: false,
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: false },
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false },
      renderOverviewRuler: false,
      diffWordWrap: "off",
      scrollbar: { useShadows: false, verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    });
    let layoutFrame = 0;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      // A hidden panel (another section is shown) keeps its layout: resizing
      // to zero and back re-rendered the whole editor on every return.
      if (!width && !height) return;
      cancelAnimationFrame(layoutFrame);
      layoutFrame = requestAnimationFrame(() => editor.layout({ width: Math.floor(width), height: Math.floor(height) }));
    });
    resize.observe(host);
    let models = null;
    const subscriptions = [editor.getOriginalEditor().onDidFocusEditorWidget(() => onFocus?.()), editor.getModifiedEditor().onDidFocusEditorWidget(() => onFocus?.())];
    const dispose = () => { if (models) { models.original.dispose(); models.modified.dispose(); models = null; } };
    return {
      editor,
      // name: the file name, for its language; original/modified: the two texts.
      show({ name, original, modified }) {
        const language = languageFor(monaco, name, (modified || original).split(/\r?\n/, 1)[0]);
        const next = { original: monaco.editor.createModel(original, language), modified: monaco.editor.createModel(modified, language) };
        editor.setModel(next);
        dispose();
        models = next;
      },
      layout() { editor.layout(); },
      focus() { editor.getModifiedEditor().focus(); },
      dispose() {
        resize.disconnect();
        cancelAnimationFrame(layoutFrame);
        for (const item of subscriptions) item.dispose();
        editor.setModel(null);
        dispose();
        editor.dispose();
      },
    };
  }

  window.YAAMCodeEditor = { load, createDocument, createEditor, createDiffEditor, expandReplacement, toHex, mix, languageFor };
})();
