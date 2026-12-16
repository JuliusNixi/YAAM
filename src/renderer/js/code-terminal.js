/* Terminals of the Code section: xterm.js, the terminal of VS Code, in YAAM
 * colours. Every session is one shell started by the Python engine
 * and one xterm instance here; bytes travel through the preload bridge with
 * acknowledgements, so a flood of output slows the shell instead of the app.
 * The library is loaded the first time a terminal opens, never at startup. */
(() => {
  "use strict";
  const BASE = new URL("../../../node_modules/@xterm", document.currentScript.src).href;
  const SCRIPTS = [["xterm", "xterm/lib/xterm.js"], ["FitAddon", "addon-fit/lib/addon-fit.js"], ["Unicode11Addon", "addon-unicode11/lib/addon-unicode11.js"],
    ["SerializeAddon", "addon-serialize/lib/addon-serialize.js"], ["WebglAddon", "addon-webgl/lib/addon-webgl.js"]];
  const FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
  const SCROLLBACK = 5000;      // lines kept on screen
  const HISTORY_LINES = 1000;   // lines remembered across restarts
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
  const translate = (key, vars) => (typeof t === "function" ? t(key, vars) : key);
  const sessions = new Map();   // id -> session, for the bytes arriving from the main process
  const starting = new Map();  // very short programs may exit before createTerminal resolves
  function deliver(id, method, args) {
    const session = sessions.get(id);
    if (session) session[method](...args);
    else starting.get(id)?.push([method, args]);
  }
  let loading = null, libs = null;

  // The 16 ANSI colours of VS Code's light and dark themes: readable on the
  // app's backgrounds and familiar.
  const ANSI = {
    light: { black: "#000000", red: "#cd3131", green: "#107c10", yellow: "#949800", blue: "#0451a5", magenta: "#bc05bc", cyan: "#0598bc", white: "#555555",
      brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#14ce14", brightYellow: "#b5ba00", brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0598bc", brightWhite: "#a5a5a5" },
    dark: { black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5",
      brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff" },
  };

  /* -------------------------------------------------------------- loading */

  // xterm ships as UMD bundles: with Monaco's loader on the page they would
  // register as anonymous AMD modules, so the AMD flag is hidden while they
  // load and they attach their globals instead.
  function loadScript(file) {
    return new Promise((resolve, reject) => {
      const define = window.define, amd = define?.amd;
      if (amd) define.amd = undefined;
      const script = document.createElement("script");
      script.src = `${BASE}/${file}`;
      const done = ok => { if (amd) define.amd = amd; script.remove(); ok ? resolve() : reject(new Error("The terminal could not be loaded.")); };
      script.onload = () => done(true);
      script.onerror = () => done(false);
      document.head.append(script);
    });
  }

  function load() {
    if (loading) return loading;
    loading = (async () => {
      if (!document.getElementById("code-terminal-css")) {
        const link = Object.assign(document.createElement("link"), { id: "code-terminal-css", rel: "stylesheet", href: `${BASE}/xterm/css/xterm.css` });
        document.head.append(link);
      }
      for (const [, file] of SCRIPTS) await loadScript(file);
      libs = { Terminal: window.Terminal, FitAddon: window.FitAddon?.FitAddon, Unicode11Addon: window.Unicode11Addon?.Unicode11Addon,
        SerializeAddon: window.SerializeAddon?.SerializeAddon, WebglAddon: window.WebglAddon?.WebglAddon };
      if (typeof libs.Terminal !== "function" || typeof libs.FitAddon !== "function") throw new Error("The terminal could not be loaded.");
      window.YAAM?.onTerminalData?.(({ id, text }) => deliver(id, "receive", [text]));
      window.YAAM?.onTerminalExit?.(({ id, exitCode, signal }) => deliver(id, "finished", [exitCode, signal]));
      new MutationObserver(() => { const next = theme(); for (const session of sessions.values()) session.term.options.theme = next; })
        .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      return libs;
    })();
    loading.catch(() => { loading = null; });
    return loading;
  }

  /* ---------------------------------------------------------------- theme */

  function theme() {
    const root = getComputedStyle(document.documentElement);
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    const { toHex } = window.YAAMCodeEditor;
    const background = toHex(root.getPropertyValue("--color-base-100"), dark ? "#1d232a" : "#ffffff");
    const foreground = toHex(root.getPropertyValue("--color-base-content"), dark ? "#e5e7eb" : "#1f2937");
    return { background, foreground, cursor: foreground, cursorAccent: background,
      selectionBackground: `${foreground}33`, selectionInactiveBackground: `${foreground}1f`, ...ANSI[dark ? "dark" : "light"] };
  }

  /* ------------------------------------------------------------- sessions */

  async function copyText(text) {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); }
    catch { await window.YAAM?.copyOutputCode?.(text); }
  }

  // parent: the element the terminal lives in (it must be laid out, so the
  // shell starts with the right size). options: { shell, cwd, id, name,
  // history }. host: { onOutput, onTitle, onExit, onClose, onFocus, onContextMenu }.
  async function createSession(parent, options, host = {}) {
    await load();
    const element = document.createElement("div");
    element.className = "code-terminal-session";
    element.setAttribute("role", "tabpanel");
    parent.append(element);
    const term = new libs.Terminal({ allowProposedApi: true, cursorBlink: false, cursorStyle: "block", scrollback: SCROLLBACK,
      fontFamily: FONT, fontSize: 13, lineHeight: 1.2, theme: theme(), drawBoldTextInBrightColors: true, minimumContrastRatio: 1,
      macOptionIsMeta: false, scrollOnUserInput: true, cols: 80, rows: 24 });
    const fit = new libs.FitAddon();
    term.loadAddon(fit);
    let serializer = null;
    try { if (libs.Unicode11Addon) { term.loadAddon(new libs.Unicode11Addon()); term.unicode.activeVersion = "11"; } } catch { /* width tables unavailable */ }
    try { if (libs.SerializeAddon) { serializer = new libs.SerializeAddon(); term.loadAddon(serializer); } } catch { serializer = null; }
    term.open(element);
    // The GPU renderer keeps long outputs smooth; without WebGL (or after a
    // context loss) xterm draws with the DOM.
    try {
      if (libs.WebglAddon) { const webgl = new libs.WebglAddon(); webgl.onContextLoss(() => webgl.dispose()); term.loadAddon(webgl); }
    } catch { /* DOM renderer */ }

    let layoutFrame = 0;
    function resize() {
      if (element.hidden || !element.isConnected || !element.clientWidth || !element.clientHeight) return;
      try { fit.fit(); } catch { /* not measurable yet */ }
    }
    const observer = new ResizeObserver(() => { cancelAnimationFrame(layoutFrame); layoutFrame = requestAnimationFrame(resize); });
    observer.observe(element);
    resize();

    if (options.history) {
      // Yesterday's screens first, then a mark, then the new shell's prompt.
      term.write(options.history);
      term.write(`\r\n\x1b[2m── ${translate("Session restored")} ──\x1b[0m\r\n`);
    }
    const requestedId = options.id || `t${crypto.randomUUID().replace(/-/g, "")}`, earlyEvents = [];
    starting.set(requestedId, earlyEvents);
    let created;
    try {
      created = await window.YAAM?.createTerminal?.({ id: requestedId, shell: options.shell, cwd: options.cwd, cols: term.cols, rows: term.rows,
        ...(options.pythonFile !== undefined ? { pythonFile: options.pythonFile } : {}),
        ...(options.nodeFile !== undefined ? { nodeFile: options.nodeFile } : {}),
        ...(options.cFile !== undefined ? { cFile: options.cFile } : {}) });
    } catch { created = { ok: false }; }
    finally { starting.delete(requestedId); }
    if (!created?.ok) {
      observer.disconnect();
      term.dispose();
      element.remove();
      return { ok: false, errorKey: created?.errorKey || "The terminal could not be started." };
    }
    const id = created.id;
    element.dataset.sessionId = id;
    const session = {
      id, pid: created.pid, shell: created.shell, name: options.name || created.shell.name, title: "", element, term,
      persistent: created.persistent !== false,
      exitInfo: null, output: false, closing: false,
      receive(text) {
        term.write(text, () => window.YAAM?.ackTerminal?.(id, text.length));
        this.output = true;
        host.onOutput?.(this);
      },
      finished(exitCode, signal) {
        if (this.exitInfo) return;
        this.exitInfo = { exitCode, signal };
        sessions.delete(id);
        term.write(`\r\n\x1b[2m${translate("The process exited with code {code}.", { code: exitCode ?? 0 })} ${translate("Press any key to close the terminal.")}\x1b[0m\r\n`);
        host.onExit?.(this);
      },
      show() { element.hidden = false; resize(); },
      hide() { element.hidden = true; },
      get visible() { return !element.hidden; },
      fit: resize,
      focus() { term.focus(); },
      hasSelection: () => term.hasSelection(),
      // Screens to remember: the recent lines, as escape sequences xterm can replay.
      serialize() {
        try { return serializer ? serializer.serialize({ scrollback: HISTORY_LINES }) : ""; }
        catch { return ""; }
      },
      describe() { return { id, shell: this.shell.id, name: this.name, cols: term.cols, rows: term.rows, history: this.serialize() }; },
      // The visible text of the buffer, line by line (tests and diagnostics).
      text() {
        const buffer = term.buffer.active, lines = [];
        for (let index = 0; index < buffer.length; index += 1) lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
        return lines;
      },
      run(action) {
        if (action === "copy") return copyText(term.getSelection());
        if (action === "paste") { term.focus(); return window.YAAM?.pasteChatText?.(); }
        if (action === "select-all") { term.focus(); return term.selectAll(); }
        if (action === "clear") { term.focus(); return term.clear(); }
        return undefined;
      },
      // Ends the shell (unless it already exited) and frees the view.
      dispose() {
        if (this.closing) return;
        this.closing = true;
        sessions.delete(id);
        observer.disconnect();
        cancelAnimationFrame(layoutFrame);
        if (!this.exitInfo) void window.YAAM?.killTerminal?.(id);
        try { term.dispose(); } catch { /* already disposed */ }
        element.remove();
      },
    };
    sessions.set(id, session);
    term.onData(data => { if (session.exitInfo) host.onClose?.(session); else window.YAAM?.writeTerminal?.(id, data); });
    term.onBinary(data => { if (!session.exitInfo) window.YAAM?.writeTerminal?.(id, data); });
    term.onResize(({ cols, rows }) => { if (!session.exitInfo) window.YAAM?.resizeTerminal?.(id, cols, rows); });
    term.onTitleChange(title => { session.title = title; host.onTitle?.(session); });
    term.textarea?.addEventListener("focus", () => host.onFocus?.(session));
    element.addEventListener("contextmenu", event => { event.preventDefault(); event.stopPropagation(); host.onContextMenu?.(event, session); });
    // Copy and paste as terminals do on Windows and Linux; on macOS Cmd+C/V
    // already work. Ctrl/Cmd+S belongs to the workspace, never to the shell
    // (where it would freeze the output).
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if (!MAC && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && (key === "c" || key === "v")) {
        event.preventDefault();
        if (key === "c") void copyText(term.getSelection());
        else void session.run("paste");
        return false;
      }
      if ((MAC ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && key === "s") return false;
      return true;
    });
    for (const [method, args] of earlyEvents) session[method](...args);
    return { ok: true, session };
  }

  window.YAAMCodeTerminal = { load, createSession, theme };
})();
