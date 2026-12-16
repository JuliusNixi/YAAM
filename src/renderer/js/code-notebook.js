/* nbformat documents share Code's save/undo/conflict handling. A kernel belongs
 * to the document, so switching panels neither loses edits nor reruns cells. */
(() => {
  "use strict";
  const NB = window.YAAMNotebook;
  const tr = (key, vars) => t(key, vars);
  const uuid = () => crypto.randomUUID();
  const copy = value => JSON.parse(JSON.stringify(value));
  const call = async (name, ...args) => {
    try { return await window.YAAM[name](...args); }
    catch (error) { return { ok: false, errorKey: "Could not start the notebook kernel.", detail: error.message }; }
  };

  function prepareDocument(doc) {
    if (!/\.ipynb$/i.test(doc.path)) return;
    let data;
    try { data = NB.parse(doc.model.getValue()); }
    catch { doc.notebookError = true; return; }
    doc.notebookError = false;
    let entries = data.cells.map(cell => ({ key: uuid(), cell }));
    let internal = false, disposed = false, valid = true, timer = 0, pending = false, pendingPaint = null, starting = null, generation = 0;
    // Typing in a cell updates the notebook data at once; the nbformat text
    // of the document follows after a pause in typing (and before any save,
    // undo, structural edit, JSON view or close). Serializing the whole
    // notebook and replacing the document text on every key took 100+ ms in
    // large notebooks and kept two full copies per key in the undo stack.
    const SOURCE_SYNC_MS = 300;
    let sourceTimer = 0, sourcePending = false;
    const baseDirty = Object.getOwnPropertyDescriptor(doc, "dirty")?.get;
    if (baseDirty) Object.defineProperty(doc, "dirty", { configurable: true, enumerable: true,
      get() { return sourcePending || baseDirty.call(this); } });
    // Every reader of the document text (save, the JSON view, a diff, tests)
    // sees the cells exactly as typed: pending text is produced on demand.
    // The notebook's own reads use the stored text as it is.
    const readValue = doc.model.getValue;
    doc.model.getValue = function getValue(...args) {
      if (sourcePending && !internal && !disposed) flush();
      return readValue.apply(this, args);
    };
    // Replaces only the changed span of the document text.
    function replaceText(text) {
      const model = doc.model, current = readValue.call(model);
      if (text === current) return;
      const max = Math.min(text.length, current.length);
      let start = 0;
      while (start < max && text.charCodeAt(start) === current.charCodeAt(start)) start++;
      let endOld = current.length, endNew = text.length;
      while (endOld > start && endNew > start && current.charCodeAt(endOld - 1) === text.charCodeAt(endNew - 1)) { endOld--; endNew--; }
      const low = code => code >= 0xdc00 && code <= 0xdfff;
      // Never split a surrogate pair at either edge of the replaced span.
      if (start > 0 && low(current.charCodeAt(start))) start--;
      while (endOld < current.length && low(current.charCodeAt(endOld))) { endOld++; endNew++; }
      const from = model.getPositionAt(start), to = model.getPositionAt(endOld);
      model.pushEditOperations([], [{ range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column },
        text: text.slice(start, endNew) }], () => null);
    }
    let kernelId = "", state = "stopped", error = "", errorDetail = "", input = null, active = null, allRunning = false, queueEpoch = 0;
    let selectedKernel = data.metadata.kernelspec?.name || "python3", available = [];
    let config = { mode: "jupyter", executable: "", args: [], extension: ".py", language: "python" }, settingsReady;
    const listeners = new Set(), runs = new Map(), displays = new Map(), liveOutputs = new WeakSet();
    const notify = (kind = "state", key) => { for (const listener of listeners) listener(kind, key); };
    const find = key => entries.find(entry => entry.key === key);
    function flush() {
      clearTimeout(timer); timer = 0;
      clearTimeout(sourceTimer); sourceTimer = 0;
      if (disposed) return;
      const typed = sourcePending;
      if (pending) {
        pending = false;
        const text = NB.serialize(data);
        internal = true;
        try { replaceText(text); }
        finally { internal = false; }
      }
      if (typed) {
        sourcePending = false;
        // A pause in typing is an undo step of the document, as before.
        doc.model.pushStackElement();
        doc.refresh?.();
      }
      const paint = pendingPaint; pendingPaint = null;
      if (paint) notify(paint.kind, paint.key);
    }
    function change(kind, key, delayed = false) {
      pending = true;
      if (delayed) {
        pendingPaint = pendingPaint && (pendingPaint.kind !== kind || pendingPaint.key !== key) ? { kind: "outputs" } : { kind, key };
        // The first unsaved output must immediately participate in Code's
        // close/save guard, even while display updates are batched.
        if (!doc.dirty) flush();
        if (pending && !timer) timer = setTimeout(flush, 40);
      }
      else { flush(); notify(kind, key); }
    }
    function edit(fn, kind = "structure", key) {
      if (!valid || disposed) return;
      flush(); doc.model.pushStackElement(); fn(); data.cells = entries.map(entry => entry.cell);
      change(kind, key); doc.model.pushStackElement();
    }
    const modelSubscription = doc.model.onDidChangeContent(() => {
      if (internal || disposed) return;
      try {
        const next = NB.parse(readValue.call(doc.model));
        entries = next.cells.map((cell, index) => ({ cell,
          key: (cell.id ? entries.find(entry => entry.cell.id === cell.id) : entries[index])?.key || uuid() }));
        data = next; valid = true; displays.clear(); pending = false; pendingPaint = null; clearTimeout(timer); timer = 0;
        clearTimeout(sourceTimer); sourceTimer = 0; sourcePending = false;
        error = ""; notify("reset");
      } catch { valid = false; error = "This file is not a valid nbformat 4 notebook. Open it as JSON to repair it."; errorDetail = ""; notify("invalid"); }
    });
    function setError(result) {
      error = result.errorKey || "Could not start the notebook kernel."; errorDetail = result.detail || "";
      notify();
    }
    async function listKernels() {
      await settingsReady;
      const configuration = config;
      const result = await call("listNotebookKernels", doc.path);
      if (disposed || configuration !== config) return;
      if (result.ok) { available = result.kernels; error = ""; }
      else setError(result);
      notify();
    }
    async function start() {
      const epoch = generation;
      await settingsReady;
      if (disposed || epoch !== generation) return false;
      if (kernelId) return true;
      if (starting) return starting;
      state = "starting"; error = ""; notify();
      starting = (async () => {
        const result = await call("startNotebookKernel", { path: doc.path, kernel: selectedKernel });
        if (disposed || epoch !== generation) { if (result.ok) await call("stopNotebookKernel", result.id); return false; }
        if (!result.ok) { state = "stopped"; setError(result); return false; }
        kernelId = result.id; state = "idle"; notify(); return true;
      })().finally(() => { starting = null; });
      return starting;
    }
    function finish(run, ok) {
      flush();
      if (active === run) { active = null; input = null; state = kernelId ? "idle" : "stopped"; }
      run.resolve?.(ok); run.resolve = null; notify("output", run.key);
    }
    async function stop() {
      generation += 1; queueEpoch += 1;
      const id = kernelId; kernelId = "";
      if (active) finish(active, false);
      state = "stopped"; input = null; runs.clear(); displays.clear(); notify();
      if (id) { const result = await call("stopNotebookKernel", id); if (!result.ok) setError(result); }
      if (starting) await starting;
    }
    async function interrupt() {
      queueEpoch += 1; input = null; notify();
      if (kernelId) {
        const result = await call("notebookCommand", { id: kernelId, op: "interrupt" });
        if (!result.ok) setError(result);
      }
    }
    async function execute(key) {
      if (active || disposed || !valid) return false;
      if (!await start()) return false;
      // Another click may have shared the pending start.
      if (active || disposed) return false;
      const entry = find(key);
      if (!entry || entry.cell.cell_type !== "code") return true;
      const run = { key, id: uuid(), idle: false, reply: false, failed: false, clear: false };
      runs.set(run.id, run);
      if (runs.size > 256) runs.delete(runs.keys().next().value);
      active = run; state = "busy"; input = null; error = "";
      edit(() => { entry.cell.outputs = []; entry.cell.execution_count = null; }, "output", key);
      const completed = new Promise(resolve => { run.resolve = resolve; });
      const result = await call("notebookCommand", { id: kernelId, op: "execute", run: run.id, code: NB.source(entry.cell.source) });
      if (!result.ok) { setError(result); finish(run, false); }
      return completed;
    }
    const unsubscribe = window.YAAM.onNotebookEvent(message => {
      if (disposed || message.id !== kernelId) return;
      if (message.type === "fatal" || message.type === "closed") {
        kernelId = ""; state = "stopped";
        if (active) finish(active, false);
        if (message.type === "fatal") setError(message);
        notify(); return;
      }
      const run = runs.get(message.run), entry = run && find(run.key);
      if (!run || !entry) return;
      if (message.type === "output_limit") { run.failed = true; error = "Notebook output exceeded 16 MB. Execution was interrupted."; errorDetail = ""; notify(); return; }
      if (message.type === "command_error") { setError(message); finish(run, false); return; }
      const { kind, content } = message;
      if (kind === "input_request") { input = { ...content, token: uuid(), run: run.id, key: run.key }; notify("input", run.key); return; }
      if (kind === "status") {
        if (content.execution_state === "idle") { run.idle = true; if (run.reply) finish(run, !run.failed); }
        return;
      }
      if (kind === "execute_reply") {
        run.reply = true; run.failed ||= content.status !== "ok";
        if (run.idle) finish(run, !run.failed);
        return;
      }
      const cell = entry.cell;
      if (cell.cell_type !== "code") return;
      if (kind === "execute_input") cell.execution_count = content.execution_count;
      else if (kind === "clear_output") {
        if (content.wait) run.clear = true;
        else { cell.outputs = []; run.clear = false; }
      } else if (kind === "update_display_data") {
        for (const target of displays.get(content.transient?.display_id) || []) {
          const owner = find(target.key);
          if (!owner?.cell.outputs?.includes(target.output)) continue;
          target.output.data = content.data; target.output.metadata = content.metadata || {};
        }
        change("outputs", null, true); return;
      } else if (["stream", "display_data", "execute_result", "error"].includes(kind)) {
        if (run.clear) { cell.outputs = []; run.clear = false; }
        let output;
        if (kind === "stream") {
          const previous = cell.outputs.at(-1);
          if (previous?.output_type === "stream" && previous.name === content.name) previous.text = NB.source(previous.text) + NB.source(content.text);
          else { output = { output_type: "stream", name: content.name, text: content.text }; cell.outputs.push(output); }
        } else if (kind === "error") {
          run.failed = true;
          output = { output_type: "error", ename: content.ename, evalue: content.evalue, traceback: content.traceback || [] };
          cell.outputs.push(output);
        } else {
          output = { output_type: kind, data: content.data || {}, metadata: content.metadata || {},
            ...(kind === "execute_result" ? { execution_count: content.execution_count } : {}) };
          cell.outputs.push(output); liveOutputs.add(output);
          const id = content.transient?.display_id;
          if (id) { if (!displays.has(id)) displays.set(id, []); displays.get(id).push({ key: run.key, output }); }
        }
      } else return;
      change("output", run.key, true);
    });
    const runtime = {
      get data() { return data; }, get entries() { return entries; }, get state() { return state; },
      get error() { return error ? `${tr(error)}${errorDetail ? `\n${tr(errorDetail)}` : ""}` : ""; },
      get busy() { return state === "busy" || state === "starting" || allRunning; }, get kernelId() { return kernelId; },
      get activeKey() { return active?.key; }, get input() { return input; }, get kernels() { return available; },
      get selectedKernel() { return selectedKernel; }, get valid() { return valid; },
      get config() { return copy(config); },
      get language() { return ["jupyter", "remote"].includes(config.mode) ? (data.metadata.language_info?.name || data.metadata.kernelspec?.language || "python").toLowerCase() : config.mode === "python" ? "python" : config.language; },
      settingsReady: () => settingsReady,
      async configure(value) {
        await settingsReady;
        if (this.busy || disposed) return { ok: false, errorKey: "The notebook kernel is busy." };
        const result = await call("notebookSettings", doc.path, value);
        if (!result.ok) return result;
        await stop(); config = result.config; available = []; error = ""; notify("structure");
        await listKernels();
        return result;
      },
      showError: setError,
      live: output => liveOutputs.has(output), flush, listKernels, start, stop, interrupt, execute,
      onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      source(key, text) {
        const entry = find(key);
        if (!entry || entry.cell.metadata.editable === false || !valid || disposed) return;
        if (NB.source(entry.cell.source) === text) return;
        NB.setSource(entry.cell, text);
        pending = true;
        const first = !sourcePending;
        sourcePending = true;
        clearTimeout(sourceTimer); sourceTimer = setTimeout(flush, SOURCE_SYNC_MS);
        if (first) doc.refresh?.(); // the unsaved mark appears with the first key
        notify("source", key);
      },
      image(key, image) {
        const entry = find(key);
        if (this.busy || !entry || entry.cell.cell_type !== "markdown" || entry.cell.metadata.editable === false) return;
        const suffix = ({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" })[image.mime];
        if (!suffix || typeof image.data !== "string" || image.data.length > 14 * 1024 * 1024) return;
        const name = `image-${uuid()}.${suffix}`;
        edit(() => {
          entry.cell.attachments ||= {};
          entry.cell.attachments[name] = { [image.mime]: image.data };
          NB.setSource(entry.cell, `${NB.source(entry.cell.source)}\n\n![${(image.name || "image").replace(/[\[\]\\\n\r]/g, "") }](attachment:${name})`);
        });
      },
      add(type, after) {
        if (this.busy || !valid) return;
        const entry = { key: uuid(), cell: NB.cell(type) };
        edit(() => entries.splice(after ? entries.findIndex(item => item.key === after) + 1 : entries.length, 0, entry));
        return entry.key;
      },
      remove(key) { if (!this.busy && find(key)?.cell.metadata.deletable !== false) edit(() => { entries = entries.filter(entry => entry.key !== key); }); },
      move(key, direction) {
        if (this.busy) return;
        const index = entries.findIndex(entry => entry.key === key), target = index + direction;
        if (target >= 0 && target < entries.length) edit(() => { [entries[index], entries[target]] = [entries[target], entries[index]]; });
      },
      duplicate(key) {
        if (this.busy) return;
        const item = find(key); if (!item) return;
        edit(() => { const cell = copy(item.cell); cell.id = uuid(); entries.splice(entries.indexOf(item) + 1, 0, { key: uuid(), cell }); });
      },
      type(key, type) { const entry = find(key); if (!this.busy && entry && entry.cell.metadata.editable !== false) edit(() => NB.changeType(entry.cell, type)); },
      clear(key) { if (!this.busy) edit(() => { for (const entry of entries) if ((!key || entry.key === key) && entry.cell.cell_type === "code") { entry.cell.outputs = []; entry.cell.execution_count = null; } }, "outputs"); },
      async chooseKernel(name) {
        if (this.busy || name === selectedKernel) return;
        await stop(); selectedKernel = name;
        const kernel = available.find(item => item.name === name);
        if (kernel) edit(() => { data.metadata.kernelspec = { name, display_name: kernel.display_name, language: kernel.language };
          data.metadata.language_info = { name: kernel.language }; });
        notify();
      },
      async restart() { await stop(); return start(); },
      async runAll() {
        if (this.busy) return;
        allRunning = true; const epoch = queueEpoch; notify();
        try { for (const entry of [...entries]) if (entry.cell.cell_type === "code") { if (epoch !== queueEpoch || !await execute(entry.key)) break; } }
        finally { allRunning = false; notify(); }
      },
      async reply(value) {
        if (!input) return;
        const prompt = input;
        const result = await call("notebookCommand", { id: kernelId, op: "input", run: prompt.run, value });
        if (result.ok) { if (input === prompt) { input = null; notify("input", prompt.key); } } else setError(result);
      },
    };
    const dispose = doc.dispose.bind(doc), rename = doc.rename.bind(doc);
    doc.dispose = () => { flush(); disposed = true; if (doc.model.getValue !== readValue) doc.model.getValue = readValue; unsubscribe(); modelSubscription.dispose(); void stop(); listeners.clear(); dispose(); };
    doc.rename = next => { if (next !== doc.path) void stop(); rename(next); };
    doc.notebook = runtime;
    settingsReady = call("notebookSettings", doc.path).then(result => {
      if (disposed) return;
      if (result.ok) { config = result.config; notify("structure"); }
      else setError(result);
    });
  }

  // Active HTML is limited to output produced by an explicit execution in this
  // session. Saved outputs and Markdown never execute scripts; all frames have
  // an opaque origin, no network, navigation, native bridge or local file access.
  function frameDocument(html, live = false) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; font-src data:; script-src ${live ? "'unsafe-inline'" : "'none'"}; connect-src 'none'; form-action 'none'; base-uri 'none'"><style>body{font:14px system-ui,sans-serif;margin:8px;color:#222;background:#fff}pre{white-space:pre-wrap}img,svg{max-width:100%;height:auto}table{border-collapse:collapse}td,th{padding:5px;border:1px solid #ddd}</style></head><body>${html}</body></html>`;
  }
  function createEditor(monaco, root, { onFocus, onContextMenu, onSave } = {}) {
    const host = root.querySelector(".code-editor-host"), body = root.querySelector(".code-pane-body");
    host.hidden = true;
    root.classList.add("code-notebook-pane");
    const container = document.createElement("div"); container.className = "code-notebook";
    const toolbar = document.createElement("div"); toolbar.className = "notebook-toolbar";
    const status = document.createElement("span"); status.className = "notebook-kernel-status"; status.setAttribute("role", "status");
    const select = document.createElement("select"); select.className = "notebook-kernel-select"; select.setAttribute("aria-label", tr("Notebook kernel")); select.dataset.i18nAria = "Notebook kernel";
    const warning = document.createElement("p"); warning.className = "notebook-error"; warning.setAttribute("role", "alert"); warning.hidden = true;
    const scroll = document.createElement("div"); scroll.className = "notebook-cells";
    scroll.tabIndex = 0; scroll.setAttribute("aria-label", tr("Notebook cells")); scroll.dataset.i18nAria = "Notebook cells";
    container.append(toolbar, warning, scroll); body.append(container);
    let doc = null, runtime = null, unlisten = null, activeKey = "", sourceMode = false, jsonEditor = null, rebuilding = false;
    let presentation = null, deck = [], slideIndex = 0, fragmentStep = 0, slideRunning = false;
    const cells = new Map(), controls = [], expanded = new Set();
    const mathPreambles = new Map();
    const imageRequests = new Map(), imageQueue = [];
    let imageLoads = 0;
    function loadNotebookImage(notebook, source) {
      const key = JSON.stringify([notebook, source]);
      if (imageRequests.has(key)) return imageRequests.get(key);
      const request = new Promise(resolve => imageQueue.push({ notebook, source, resolve }));
      imageRequests.set(key, request);
      void request.finally(() => imageRequests.delete(key));
      drainImages();
      return request;
    }
    function drainImages() {
      while (imageLoads < 4 && imageQueue.length) {
        const { notebook, source, resolve } = imageQueue.shift();
        imageLoads += 1;
        void call("readNotebookImage", notebook, source).then(resolve).finally(() => { imageLoads -= 1; drainImages(); });
      }
    }
    function refreshMathPreambles() {
      mathPreambles.clear();
      let preamble = [];
      for (const entry of runtime.entries) {
        if (entry.cell.cell_type !== "markdown") continue;
        mathPreambles.set(entry.key, preamble);
        const source = NB.source(entry.cell.source);
        // A conservative prefilter only: the canonical Markdown/TeX renderer
        // decides which definitions are real (code examples remain literal).
        if (/\\(?:newcommand|renewcommand|providecommand|[gex]?def|let|futurelet|global)\b/.test(source)) preamble = [...preamble, source];
      }
    }
    function refreshMathPreviews() {
      refreshMathPreambles();
      for (const record of cells.values()) {
        if (record.cellType !== "markdown" || !record.rendered || record.editing) continue;
        if (record.mathPreamble !== JSON.stringify(mathPreambles.get(record.entry.key) || [])) {
          previewMarkdown(record);
          if (presentation) { presentation.heights.delete(record.entry.key); schedulePagination(); }
        }
      }
    }
    function button(label, action, target = toolbar, name = "") {
      const element = document.createElement("button"); element.type = "button"; element.textContent = tr(label); element.title = tr(label);
      element.dataset.i18n = label; element.dataset.i18nAria = label; element.setAttribute("aria-label", tr(label));
      element.className = "notebook-button hover-relief"; if (name) element.dataset.notebookAction = name;
      element.addEventListener("click", () => { onFocus?.(); void action(); }); target.append(element); return element;
    }
    const runAll = button("Run all cells", () => {
      for (const record of cells.values()) if (record.entry.cell.cell_type === "markdown") previewMarkdown(record);
      return runtime.runAll();
    }, toolbar, "run-all");
    const interrupt = button("Interrupt kernel", () => runtime.interrupt(), toolbar, "interrupt");
    const restart = button("Restart kernel", async () => {
      if (await window.YAAM.confirm(tr("Restart kernel"), tr("Restart the kernel? All variables will be lost."))) await runtime.restart();
    }, toolbar, "restart");
    const shutdown = button("Shut down kernel", () => runtime.stop(), toolbar, "shutdown");
    toolbar.append(select, status);
    const settingsButton = button("Notebook execution settings", () => openSettings(), toolbar, "settings");
    settingsButton.removeAttribute("data-i18n");
    settingsButton.textContent = "⚙"; settingsButton.classList.add("notebook-settings-button");
    button("Refresh kernels", () => runtime.listKernels(), toolbar, "refresh-kernels");
    const more = document.createElement("div"); more.className = "notebook-toolbar notebook-edit-toolbar"; toolbar.after(more);
    controls.push(button("Add code cell", () => focusKey(runtime.add("code", activeKey)), more, "add-code"));
    controls.push(button("Add text / images cell", () => focusKey(runtime.add("markdown", activeKey)), more, "add-markdown"));
    controls.push(button("Clear all outputs", () => runtime.clear(), more, "clear-all"));
    button("Save", () => onSave?.(), more, "save");
    const undo = button("Undo", () => { runtime.flush(); doc.model.undo(); }, more, "undo"); controls.push(undo);
    const redo = button("Redo", () => { runtime.flush(); doc.model.redo(); }, more, "redo"); controls.push(redo);
    const toggle = button("Edit notebook JSON", () => toggleSource(), more, "json");
    const present = button("Present notebook", () => enterPresentation(), more, "present");
    select.addEventListener("change", () => { void runtime.chooseKernel(select.value); });

    const slideBar = document.createElement("div"); slideBar.className = "notebook-toolbar notebook-slide-toolbar"; slideBar.hidden = true;
    container.prepend(slideBar);
    const slideTitle = document.createElement("span"); slideTitle.className = "notebook-slide-title"; slideBar.append(slideTitle);
    const previousSlide = button("Previous slide", () => moveSlide(-1), slideBar, "previous-slide");
    const slideCounter = document.createElement("span"); slideCounter.className = "notebook-slide-counter";
    slideCounter.setAttribute("role", "status"); slideCounter.setAttribute("aria-live", "polite"); slideBar.append(slideCounter);
    const nextSlide = button("Next slide", () => moveSlide(1), slideBar, "next-slide");
    const runSlide = button("Run slide", async () => {
      if (runtime.busy || slideRunning) return;
      const owner = runtime, current = presentation;
      const keys = visibleSlideKeys(); slideRunning = true; stateChanged();
      try {
        for (const key of keys) {
          if (presentation !== current || runtime !== owner) break;
          const record = cells.get(key);
          if (record?.entry.cell.cell_type === "code" && !await owner.execute(key)) break;
        }
      } finally { slideRunning = false; stateChanged(); }
    }, slideBar, "run-slide");
    const slideInterrupt = button("Interrupt kernel", () => runtime.interrupt(), slideBar, "slide-interrupt");
    button("Save", () => onSave?.(), slideBar, "slide-save");
    const slideStatus = document.createElement("span"); slideStatus.className = "notebook-kernel-status"; slideBar.append(slideStatus);
    const exitSlide = button("Exit presentation", () => exitPresentation(), slideBar, "exit-presentation");

    function buildDeck() {
      const logical = NB.slides(runtime.entries.map(entry => entry.cell));
      const pages = presentation ? NB.fitSlides(logical, runtime.entries.map(entry => presentation.heights.get(entry.key)), presentation.capacity, presentation.gap) : logical;
      return pages.map(slide => ({ ...slide,
        cells: slide.cells.map(item => ({ ...item, key: runtime.entries[item.index].key })) }));
    }
    function schedulePagination(all = false) {
      const current = presentation;
      if (!current) return;
      if (all) current.heights.clear();
      if (!current.frame) current.frame = requestAnimationFrame(() => {
        current.frame = 0;
        if (presentation !== current) return;
        const style = getComputedStyle(scroll);
        const width = scroll.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const capacity = Math.max(1, scroll.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2);
        if (current.width !== width) current.heights.clear();
        current.width = width; current.capacity = capacity;
        current.gap = 0;
        current.measure.style.width = `${Math.min(1100, width)}px`;
        const start = performance.now();
        // Measure rich previews in bounded batches, without constructing an
        // editor per cell or exposing measurement content to the scroll area.
        for (const record of cells.values()) {
          if (["notes", "skip"].includes(record.entry.cell.metadata?.slideshow?.slide_type)) continue;
          if (current.heights.has(record.entry.key)) continue;
          if (!record.rendered) {
            record.rendered = true; renderOutputs(record);
            if (record.cellType === "markdown" && !record.editing) previewMarkdown(record);
          }
          let height;
          if (!record.root.hidden) height = record.root.getBoundingClientRect().height;
          else {
            const clone = record.root.cloneNode(true); clone.hidden = false;
            clone.removeAttribute("data-slide-first");
            for (const node of clone.querySelectorAll("[id]")) node.removeAttribute("id");
            // Frames have a fixed/resizable box; never execute or reload an
            // output just to measure its containing cell.
            for (const frame of clone.querySelectorAll("iframe")) {
              const box = document.createElement("div"); box.className = frame.className; box.style.cssText = frame.style.cssText; frame.replaceWith(box);
            }
            const source = clone.querySelector(".notebook-cell-editor");
            const placeholder = record.placeholder.cloneNode();
            placeholder.textContent = NB.source(record.entry.cell.source).split("\n").slice(0, 26).join("\n");
            source.replaceChildren(placeholder);
            current.measure.replaceChildren(clone);
            height = clone.getBoundingClientRect().height;
            current.measure.replaceChildren();
          }
          current.heights.set(record.entry.key, Math.ceil(height));
          if (performance.now() - start > 8) break;
        }
        refreshDeck();
        const pending = [...cells.values()].some(record => !["notes", "skip"].includes(record.entry.cell.metadata?.slideshow?.slide_type) && !current.heights.has(record.entry.key));
        container.dataset.paginating = String(pending);
        if (pending) schedulePagination();
      });
    }
    function visibleSlideKeys() {
      return (deck[slideIndex]?.cells || []).filter(item => item.step <= fragmentStep).map(item => item.key);
    }
    function paintSlide() {
      if (!presentation) return;
      const visibleKeys = new Set(visibleSlideKeys());
      const firstKey = visibleKeys.values().next().value;
      for (const [key, record] of cells) {
        record.root.hidden = !visibleKeys.has(key);
        record.root.toggleAttribute("data-slide-first", key === firstKey);
        if (record.root.hidden) { record.visible = false; pendingMounts.delete(record); record.releaseEditor(); }
      }
      if (!visibleKeys.has(activeKey)) activeKey = [...visibleKeys][0] || "";
      container.dataset.slideIndex = String(slideIndex);
      container.dataset.fragmentStep = String(fragmentStep);
      slideCounter.textContent = tr("Slide {current} of {total}", { current: deck.length ? slideIndex + 1 : 0, total: deck.length });
      if (deck[slideIndex]?.steps) slideCounter.textContent += ` · ${fragmentStep}/${deck[slideIndex].steps}`;
      previousSlide.disabled = !slideIndex && !fragmentStep;
      nextSlide.disabled = !deck.length || (slideIndex === deck.length - 1 && fragmentStep === deck[slideIndex].steps);
      scroll.querySelector(".notebook-slide-empty")?.remove();
      if (!deck.length) {
        const empty = document.createElement("p"); empty.className = "notebook-slide-empty"; empty.textContent = tr("No slides to present."); scroll.append(empty);
      }
      stateChanged(); scheduleLayout();
    }
    function moveSlide(direction) {
      if (!presentation || !deck.length) return;
      const old = slideIndex;
      if (direction > 0) {
        if (fragmentStep < deck[slideIndex].steps) fragmentStep += 1;
        else if (slideIndex < deck.length - 1) { slideIndex += 1; fragmentStep = 0; }
      } else if (fragmentStep > 0) fragmentStep -= 1;
      else if (slideIndex > 0) { slideIndex -= 1; fragmentStep = deck[slideIndex].steps; }
      paintSlide();
      if (old !== slideIndex) scroll.scrollTop = 0;
    }
    function revealSlideCell(key) {
      if (!presentation) return;
      const target = deck.findIndex(slide => slide.cells.some(item => item.key === key));
      if (target < 0) return;
      const changed = slideIndex !== target;
      slideIndex = target; fragmentStep = Math.max(changed ? 0 : fragmentStep, deck[target].cells.find(item => item.key === key).step);
      paintSlide(); if (changed) scroll.scrollTop = 0;
    }
    function refreshDeck() {
      const anchor = visibleSlideKeys().includes(activeKey) ? activeKey : deck[slideIndex]?.cells[0]?.key;
      deck = buildDeck();
      slideIndex = Math.min(slideIndex, Math.max(0, deck.length - 1));
      if (anchor) {
        const match = deck.findIndex(slide => slide.cells.some(item => item.key === anchor));
        if (match >= 0) slideIndex = match;
      }
      const anchorStep = deck[slideIndex]?.cells.find(item => item.key === anchor)?.step || 0;
      fragmentStep = Math.max(anchorStep, Math.min(fragmentStep, deck[slideIndex]?.steps || 0)); paintSlide();
    }
    function enterPresentation() {
      if (presentation || sourceMode || !runtime.valid) return;
      const dialog = document.createElement("dialog"); dialog.className = "notebook-presentation-dialog";
      dialog.setAttribute("aria-label", tr("Notebook presentation"));
      const measure = document.createElement("div"); measure.className = "notebook-slide-measure is-presenting"; measure.inert = true; measure.setAttribute("aria-hidden", "true");
      presentation = { dialog, measure, heights: new Map(), capacity: Math.max(1, scroll.clientHeight), gap: 0, frame: 0, top: scroll.scrollTop, focus: document.activeElement };
      deck = buildDeck(); slideIndex = 0; fragmentStep = 0;
      for (const record of cells.values()) if (record.editing && record.entry.cell.cell_type === "markdown") previewMarkdown(record);
      document.body.append(dialog); dialog.append(container, measure); container.classList.add("is-presenting");
      slideBar.hidden = false; slideTitle.textContent = doc.path.split(/[\\/]/).at(-1); slideTitle.title = doc.path;
      dialog.addEventListener("cancel", event => { event.preventDefault(); exitPresentation(); });
      dialog.addEventListener("keydown", event => {
        if (event.target.closest(".notebook-settings")) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); onSave?.(); return; }
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.target.closest(".monaco-editor, input, textarea, select, [contenteditable=true]")) return;
        if (["ArrowRight", "PageDown", "ArrowLeft", "PageUp"].includes(event.key)) {
          event.preventDefault(); moveSlide(["ArrowRight", "PageDown"].includes(event.key) ? 1 : -1);
        }
      });
      let wheelSum = 0, lastWheel = 0, lastAdvance = -Infinity;
      dialog.addEventListener("wheel", event => {
        if (event.ctrlKey || event.target.closest(".notebook-settings") || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
        const now = performance.now();
        // Consume the tail of a wheel gesture before checking the new page's
        // scroll range, otherwise momentum scrolls the newly displayed slide.
        if (now - lastAdvance < 700) { event.preventDefault(); event.stopPropagation(); return; }
        if (event.defaultPrevented) return;
        const editor = event.target.closest(".monaco-editor") && cells.get(event.target.closest(".notebook-cell")?.dataset.cellKey)?.editor;
        if (editor && (event.deltaY > 0 ? editor.getScrollTop() + editor.getLayoutInfo().height < editor.getScrollHeight() - 2 : editor.getScrollTop() > 0)) {
          wheelSum = 0; return;
        }
        for (let node = event.target; node && node !== scroll && node !== dialog; node = node.parentElement) {
          if (node.scrollHeight > node.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
            if (event.deltaY > 0 ? node.scrollTop + node.clientHeight < node.scrollHeight - 2 : node.scrollTop > 0) { wheelSum = 0; return; }
          }
        }
        const atEdge = event.deltaY > 0 ? scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2 : scroll.scrollTop <= 0;
        if (!atEdge) { wheelSum = 0; return; }
        event.preventDefault(); event.stopPropagation();
        if (now - lastWheel > 200 || Math.sign(wheelSum) !== Math.sign(event.deltaY)) wheelSum = 0;
        lastWheel = now;
        wheelSum += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1);
        if (Math.abs(wheelSum) >= 120) { moveSlide(Math.sign(wheelSum)); wheelSum = 0; lastAdvance = now; }
      }, { passive: false, capture: true });
      dialog.showModal(); revealSlideCell(activeKey); paintSlide(); scroll.scrollTop = 0; scroll.focus();
      for (const record of cells.values()) record.editor?.updateOptions({ fontSize: 18, lineHeight: 28 });
      schedulePagination(true);
    }
    function exitPresentation(restoreFocus = true) {
      if (!presentation) return;
      const previous = presentation; presentation = null;
      cancelAnimationFrame(previous.frame);
      container.classList.remove("is-presenting"); slideBar.hidden = true;
      for (const record of cells.values()) { record.root.hidden = false; record.root.removeAttribute("data-slide-first"); record.editor?.updateOptions({ fontSize: 13, lineHeight: 20 }); }
      scroll.querySelector(".notebook-slide-empty")?.remove();
      body.append(container); previous.dialog.close(); previous.dialog.remove();
      delete container.dataset.slideIndex; delete container.dataset.fragmentStep;
      delete container.dataset.paginating;
      scroll.scrollTop = previous.top; scheduleLayout();
      if (restoreFocus) (previous.focus?.isConnected ? previous.focus : present).focus({ preventScroll: true });
    }

    async function openSettings() {
      const owner = runtime;
      await owner.settingsReady();
      if (owner.busy || !container.isConnected || container.querySelector("dialog[open]")) return;
      container.querySelector("dialog")?.remove();
      const value = owner.config;
      const dialog = document.createElement("dialog"); dialog.className = "notebook-settings";
      dialog.setAttribute("aria-label", tr("Notebook execution settings"));
      const form = document.createElement("form"), title = document.createElement("h2");
      title.textContent = tr("Notebook execution settings"); form.append(title);
      const field = (label, name, tag = "input") => {
        const row = document.createElement("label"); row.textContent = tr(label);
        const input = document.createElement(tag); input.name = name; input.setAttribute("aria-label", tr(label));
        row.append(input); form.append(row); return input;
      };
      const mode = field("Execution mode", "mode", "select");
      for (const [key, label] of [["jupyter", "Installed Jupyter kernel"], ["remote", "Jupyter server (Docker / remote)"], ["python", "Python interpreter (persistent kernel)"], ["interpreter", "Interpreter (independent cells)"], ["compiler", "C / C++ compiler (independent cells)"]]) {
        mode.append(Object.assign(document.createElement("option"), { value: key, textContent: tr(label) }));
      }
      mode.value = value.mode;
      const executable = field("Interpreter / compiler path", "executable"); executable.value = value.executable;
      executable.placeholder = tr("Absolute path to executable"); executable.autocomplete = "off"; executable.spellcheck = false;
      const browse = button("Browse…", async () => {
        const result = await call("pickNotebookFile", "executable");
        if (result.ok && result.path) executable.value = result.path;
        else if (!result.ok) failure.textContent = tr(result.errorKey);
      }, executable.parentElement, "browse-executable");
      const args = field("Arguments (JSON array)", "args"); args.value = JSON.stringify(value.args); args.spellcheck = false;
      const extension = field("Source file extension", "extension"); extension.value = value.extension;
      const language = field("Editor language", "language"); language.value = value.language;
      const serverUrl = field("Jupyter server or notebook URL", "serverUrl"); serverUrl.value = value.serverUrl || "";
      serverUrl.placeholder = tr("Example: http://localhost:8888"); serverUrl.type = "url"; serverUrl.spellcheck = false; serverUrl.autocomplete = "off";
      const token = field("Jupyter token (optional)", "token"); token.type = "password"; token.value = value.token || ""; token.autocomplete = "off";
      const remotePath = field("Working folder on the server (optional)", "remotePath"); remotePath.value = value.remotePath || ""; remotePath.placeholder = tr("Example: ocaml"); remotePath.spellcheck = false;
      const remoteConfig = () => ({ mode: "remote", serverUrl: serverUrl.value.trim(), token: token.value, remotePath: remotePath.value.trim() });
      const connection = document.createElement("p"); connection.className = "notebook-settings-hint"; connection.setAttribute("role", "status");
      const testConnection = button("Test connection", async () => {
        testConnection.disabled = true; connection.textContent = tr("Connecting to Jupyter…");
        const result = await call("listNotebookKernels", doc.path, remoteConfig());
        connection.textContent = result.ok ? tr("Available kernels: {kernels}", { kernels: result.kernels.map(kernel => kernel.display_name).join(", ") }) : tr(result.errorKey);
        testConnection.disabled = false;
      }, form, "test-connection");
      form.append(connection);
      const hint = document.createElement("p"); hint.className = "notebook-settings-hint";
      const scope = document.createElement("p"); scope.className = "notebook-settings-hint";
      scope.textContent = tr("Saved for this notebook in this project. Applying settings stops its current kernel.");
      const failure = document.createElement("p"); failure.className = "notebook-error"; failure.setAttribute("role", "alert");
      const actions = document.createElement("div"); actions.className = "notebook-settings-actions";
      const cancel = button("Cancel", () => dialog.close(), actions, "cancel-settings");
      const save = button("Apply", () => form.requestSubmit(), actions, "apply-settings");
      form.append(hint, scope, failure, actions); dialog.append(form); container.append(dialog);
      const update = () => {
        const remote = mode.value === "remote", custom = !["jupyter", "remote"].includes(mode.value), standalone = ["interpreter", "compiler"].includes(mode.value);
        executable.parentElement.hidden = args.parentElement.hidden = !custom;
        extension.parentElement.hidden = language.parentElement.hidden = !standalone;
        serverUrl.parentElement.hidden = token.parentElement.hidden = remotePath.parentElement.hidden = testConnection.hidden = connection.hidden = !remote;
        serverUrl.required = remote;
        serverUrl.disabled = token.disabled = remotePath.disabled = !remote;
        executable.required = custom;
        hint.textContent = tr(remote ? "Choose the server kernel in the notebook toolbar after applying. Variables are shared between cells. Files used by code must exist on the server. A notebook URL supplies its working folder; it does not import or save the remote notebook." : mode.value === "jupyter" ? "Uses the kernel selected in the notebook toolbar." : mode.value === "python" ? "Choose Python from a virtual environment with ipykernel installed. Variables are shared between cells." : mode.value === "compiler" ? "Each cell is a complete program. Runs: compiler, arguments, source, -o, executable; then starts the executable." : "Each cell runs in a new process: interpreter, arguments, source file. Variables are not shared between cells.");
      };
      mode.addEventListener("change", () => {
        if (mode.value === "compiler") { extension.value = ".cpp"; language.value = "cpp"; }
        else if (mode.value === "python") { extension.value = ".py"; language.value = "python"; }
        update();
      });
      form.addEventListener("submit", async event => {
        event.preventDefault(); failure.textContent = "";
        let argv;
        try { argv = ["jupyter", "remote"].includes(mode.value) ? [] : JSON.parse(args.value || "[]"); }
        catch { failure.textContent = tr("Enter arguments as a JSON array of strings."); return; }
        save.disabled = cancel.disabled = browse.disabled = true;
        const result = await owner.configure(mode.value === "remote" ? remoteConfig() : { mode: mode.value, executable: executable.value.trim(), args: argv, extension: extension.value.trim(), language: language.value.trim() });
        if (result.ok) dialog.close(); else failure.textContent = tr(result.errorKey);
        save.disabled = cancel.disabled = browse.disabled = false;
      });
      dialog.addEventListener("keydown", event => event.stopPropagation());
      dialog.addEventListener("close", () => { dialog.remove(); if (!container.querySelector("dialog[open]")) settingsButton.focus(); });
      update(); dialog.showModal();
    }

    function focusKey(key) { if (key && cells.has(key)) { revealSlideCell(key); activeKey = key; const record = cells.get(key); if (record.entry.cell.cell_type === "markdown") editMarkdown(record); else record.ensureEditor().focus(); record.root.scrollIntoView({ block: "nearest" }); } }
    function layout() {
      if (sourceMode) return jsonEditor?.editor.layout();
      // Measure every cell first (a single layout), then size the editors:
      // Monaco measuring its own host between two writes forced a reflow per
      // cell. An unchanged size leaves an editor untouched (no re-render),
      // and a hidden notebook (zero size) keeps its editors as they are.
      const sizes = [];
      for (const record of cells.values()) if (record.editor) sizes.push([record.editor, record.host.clientWidth, record.host.clientHeight]);
      for (const [editor, width, height] of sizes) if (width && height) editor.layout({ width, height });
    }
    let layoutFrame = 0, mountTimer = 0, removed = false;
    const pendingMounts = new Set();
    const scheduleLayout = () => { if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; if (!removed) layout(); }); };
    // Leaving the Code section collapses the notebook to zero: nothing to lay
    // out until it is shown again (its next size change schedules the layout).
    const resize = new ResizeObserver(changes => {
      if (changes.every(change => !change.contentRect.width && !change.contentRect.height)) return;
      scheduleLayout(); schedulePagination();
    }); resize.observe(scroll);
    const cellResize = new ResizeObserver(changes => {
      if (!presentation) return;
      let changed = false;
      for (const change of changes) {
        if (change.target.hidden) continue;
        const key = change.target.dataset.cellKey;
        const height = Math.ceil(change.target.getBoundingClientRect().height);
        if (height && presentation.heights.get(key) !== height) { presentation.heights.set(key, height); changed = true; }
      }
      if (changed) schedulePagination();
    });
    // Keep lightweight cell shells for scrolling. Monaco and rich previews are
    // materialized near the viewport, yielding between batches. Cell models
    // outlive their editor so scrolling preserves undo, selection and edits.
    function hydrate(record) {
      if (!record.rendered) {
        record.rendered = true;
        renderOutputs(record);
        if (record.entry.cell.cell_type === "markdown" && !record.editing) previewMarkdown(record);
      }
      if (!record.host.hidden) record.ensureEditor();
      notebookFind.paint();
    }
    function mountVisible() {
      mountTimer = 0;
      const start = performance.now();
      for (const record of pendingMounts) {
        pendingMounts.delete(record);
        if (record.visible && cells.get(record.entry.key) === record) hydrate(record);
        if (performance.now() - start > 8) break;
      }
      if (pendingMounts.size) mountTimer = setTimeout(mountVisible, 0);
    }
    // Hiding the Code section (or this document's panel) collapses the scroll
    // root and every cell reports "not intersecting". Their editors are kept
    // for the return instead of being disposed and rebuilt: on the first
    // report with a visible root, those still away are released as usual.
    const parked = new Set();
    const rootHidden = change => !change.rootBounds || (!change.rootBounds.width && !change.rootBounds.height);
    const visibility = new IntersectionObserver(changes => {
      if (changes.length && changes.every(rootHidden)) {
        for (const change of changes) {
          const record = cells.get(change.target.dataset.cellKey);
          if (!record) continue;
          pendingMounts.delete(record);
          if (record.visible && record.editor) parked.add(record);
          record.visible = false;
        }
        return;
      }
      for (const change of changes) {
        const record = cells.get(change.target.dataset.cellKey);
        if (!record) continue;
        record.visible = change.isIntersecting && !record.root.hidden;
        parked.delete(record);
        if (record.visible) pendingMounts.add(record);
        else { pendingMounts.delete(record); if (!record.editor?.hasWidgetFocus()) record.releaseEditor(); }
      }
      for (const record of parked) {
        if (cells.get(record.entry.key) === record && !record.visible && !record.editor?.hasWidgetFocus()) record.releaseEditor();
      }
      parked.clear();
      if (pendingMounts.size && !mountTimer) mountTimer = setTimeout(mountVisible, 0);
    }, { root: scroll, rootMargin: "240px 0px" });
    function stateChanged() {
      if (!runtime) return;
      container.dataset.kernelState = runtime.state;
      status.textContent = tr(({ stopped: "Kernel stopped", starting: "Starting kernel…", idle: "Kernel idle", busy: "Kernel busy" })[runtime.state]);
      warning.hidden = !runtime.error; warning.textContent = runtime.error;
      runAll.disabled = runtime.busy || sourceMode || !runtime.valid;
      interrupt.disabled = !runtime.kernelId || !runtime.busy;
      restart.disabled = runtime.state === "starting";
      shutdown.disabled = !runtime.kernelId && runtime.state !== "starting";
      select.disabled = runtime.busy || !["jupyter", "remote"].includes(runtime.config.mode);
      settingsButton.disabled = runtime.busy;
      settingsButton.title = `${tr("Notebook execution settings")}${runtime.config.serverUrl || runtime.config.executable ? `\n${runtime.config.serverUrl || runtime.config.executable}` : ""}`;
      toggle.disabled = runtime.busy;
      present.disabled = sourceMode || !runtime.valid;
      slideStatus.textContent = status.textContent;
      runSlide.disabled = runtime.busy || slideRunning || !runtime.valid || !visibleSlideKeys().some(key => cells.get(key)?.entry.cell.cell_type === "code");
      slideInterrupt.disabled = interrupt.disabled;
      for (const control of controls) control.disabled = runtime.busy || sourceMode || !runtime.valid;
      const options = ["jupyter", "remote"].includes(runtime.config.mode) ? runtime.kernels.slice() : [{ name: runtime.selectedKernel, display_name: `${runtime.language} · ${runtime.config.executable.split(/[\\/]/).at(-1)}` }];
      if (!options.some(item => item.name === runtime.selectedKernel)) options.unshift({ name: runtime.selectedKernel, display_name: runtime.selectedKernel });
      const signature = JSON.stringify(options);
      if (select.dataset.options !== signature) {
        select.replaceChildren(...options.map(item => Object.assign(document.createElement("option"), { value: item.name, textContent: item.display_name })));
        select.dataset.options = signature;
      }
      select.value = runtime.selectedKernel;
      // Write only what changed: rewriting every cell's text and controls
      // invalidated the layout of the whole notebook on each state change.
      const set = (element, name, value) => { if (element[name] !== value) element[name] = value; };
      const busy = runtime.busy, valid = runtime.valid, activeKey = runtime.activeKey;
      for (const [key, record] of cells) {
        const running = activeKey === key;
        if (record.root.classList.contains("is-running") !== running) record.root.classList.toggle("is-running", running);
        set(record.run, "disabled", busy || !valid || record.entry.cell.cell_type === "raw");
        set(record.type, "disabled", busy || record.entry.cell.metadata.editable === false);
        if (record.image) set(record.image, "disabled", busy || record.entry.cell.metadata.editable === false);
        for (const control of record.structure) set(control, "disabled", busy || (control.dataset.notebookAction === "delete-cell" && record.entry.cell.metadata.deletable === false));
        set(record.count, "textContent", record.entry.cell.cell_type === "code" ? `[${running ? "*" : record.entry.cell.execution_count ?? " "}]` : "");
      }
    }
    function renderFrame(html, live, target) {
      const frame = document.createElement("iframe"); frame.className = "notebook-output-frame";
      frame.title = tr("Notebook output"); frame.setAttribute("sandbox", live ? "allow-scripts" : "");
      frame.setAttribute("referrerpolicy", "no-referrer"); frame.srcdoc = frameDocument(html, live); target.append(frame);
    }
    const plain = (text, target, error = false) => {
      const pre = document.createElement("pre"); pre.textContent = NB.source(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      if (error) pre.className = "notebook-stderr"; target.append(pre);
    };
    function renderOutputs(record) {
      const cell = record.entry.cell;
      const signature = JSON.stringify(cell.outputs || []);
      if (record.outputSignature === signature) return;
      record.outputSignature = signature; record.output.replaceChildren();
      for (const output of cell.outputs || []) {
        if (output.output_type === "stream") { plain(output.text, record.output, output.name === "stderr"); continue; }
        if (output.output_type === "error") { plain(output.traceback?.length ? output.traceback.join("\n") : `${output.ename}: ${output.evalue}`, record.output, true); continue; }
        const data = output.data || {};
        if (data["text/html"]) renderFrame(NB.source(data["text/html"]), runtime.live(output), record.output);
        else if (data["image/svg+xml"]) renderFrame(NB.source(data["image/svg+xml"]), false, record.output);
        else if (data["image/png"] || data["image/jpeg"] || data["image/gif"]) {
          const mime = ["image/png", "image/jpeg", "image/gif"].find(key => data[key]);
          const image = document.createElement("img"); image.alt = tr("Notebook output"); image.src = `data:${mime};base64,${NB.source(data[mime]).replace(/\s/g, "")}`;
          record.output.append(image);
        } else if (data["text/markdown"]) renderFrame(window.YAAMMarkdown.render(NB.source(data["text/markdown"])), false, record.output);
        else if (data["application/json"] != null) plain(JSON.stringify(data["application/json"], null, 2), record.output);
        else if (data["text/plain"] != null) plain(data["text/plain"], record.output);
        else plain(tr("This output format is preserved in the notebook but cannot be displayed here."), record.output);
        if (data["application/vnd.jupyter.widget-view+json"]) plain(tr("Jupyter widgets require a widget frontend. Their data is preserved in this notebook."), record.output);
      }
    }
    function renderInput(record) {
      const prompt = runtime.input?.key === record.entry.key ? runtime.input : null;
      if (record.inputRun === prompt?.token) return;
      record.inputRun = prompt?.token; record.input.replaceChildren();
      if (!prompt) return;
      const form = document.createElement("form"), label = document.createElement("label"), field = document.createElement("input");
      label.textContent = prompt.prompt || tr("Kernel input");
      field.type = prompt.password ? "password" : "text"; field.autocomplete = "off"; field.setAttribute("aria-label", prompt.prompt || tr("Kernel input"));
      label.append(field); form.append(label);
      const submit = document.createElement("button"); submit.type = "submit"; submit.textContent = tr("Send"); form.append(submit);
      form.addEventListener("submit", event => { event.preventDefault(); void runtime.reply(field.value); field.value = ""; });
      record.input.append(form); field.focus();
    }
    function previewMarkdown(record) {
      const cell = record.entry.cell;
      const imageSources = {}, images = new Map();
      for (const [name, attachment] of Object.entries(cell.attachments || {})) {
        const mime = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"].find(key => attachment?.[key]);
        if (!mime) continue;
        const placeholder = `https://yaam-notebook.invalid/${uuid()}`;
        imageSources[`attachment:${name}`] = imageSources[`attachment:${encodeURIComponent(name)}`] = placeholder;
        images.set(placeholder, mime === "image/svg+xml" ? `data:${mime},${encodeURIComponent(NB.source(attachment[mime]))}` : `data:${mime};base64,${NB.source(attachment[mime]).replace(/\s/g, "")}`);
      }
      const mathPreamble = mathPreambles.get(record.entry.key) || [];
      const html = window.YAAMMarkdown.render(NB.source(cell.source), { imageSources, notebookImages: true, htmlLinks: true, htmlFonts: true, notebookMath: true, mathPreamble });
      record.mathPreamble = JSON.stringify(mathPreamble);
      // Replace placeholders before inserting the preview. This keeps large
      // attachments out of the Markdown parser and preserves literal code.
      const fragment = document.createElement("template"); fragment.innerHTML = html;
      for (const image of fragment.content.querySelectorAll("img")) {
        const src = image.getAttribute("src") || "";
        if (images.has(src)) image.src = images.get(src);
        // Relative images are read through the project-confined native bridge.
        // Remote URLs and absolute local paths never load in the renderer.
        else if (!/^data:image\//.test(src)) image.removeAttribute("src");
        const source = image.dataset.notebookImage;
        if (source) {
          const owner = doc, notebook = doc.path;
          void loadNotebookImage(notebook, source).then(result => {
            if (doc !== owner || doc.path !== notebook || !record.preview.contains(image) || !record.root.isConnected) return;
            if (result.ok) image.src = result.src;
            else {
              const missing = document.createElement("span");
              missing.className = "markdown-image-unavailable"; missing.textContent = image.alt;
              image.replaceWith(missing);
            }
          });
        }
      }
      // Only the canonical HTML-safe Markdown renderer enters the app DOM;
      // arbitrary notebook HTML outputs always use the isolated frame above.
      record.preview.replaceChildren(fragment.content);
      record.editing = false;
      record.preview.hidden = false; record.host.hidden = true;
      notebookFind.paint();
    }
    function editMarkdown(record, focus = true) { record.editing = true; record.preview.hidden = true; record.host.hidden = false; const editor = record.ensureEditor(); editor.layout(); if (focus) editor.focus(); }
    async function runCell(record, advance = false) {
      if (runtime.busy) return;
      activeKey = record.entry.key;
      if (record.entry.cell.cell_type === "markdown") previewMarkdown(record);
      else if (record.entry.cell.cell_type === "code") await runtime.execute(record.entry.key);
      if (advance) {
        const following = runtime.entries.slice(runtime.entries.findIndex(entry => entry.key === record.entry.key) + 1);
        const shown = new Set(deck.flatMap(slide => slide.cells.map(item => item.key)));
        const next = presentation ? following.find(entry => shown.has(entry.key)) : following[0];
        focusKey(next?.key || (!presentation && runtime.add("code", record.entry.key)));
      }
    }
    function removeCell(record) {
      visibility.unobserve(record.root); cellResize.unobserve(record.root); pendingMounts.delete(record);
      record.releaseEditor(); record.subscription?.dispose(); record.model?.dispose(); record.root.remove();
    }
    function destroyCells() { for (const record of cells.values()) removeCell(record); cells.clear(); scroll.replaceChildren(); }
    function rebuild() {
      if (!runtime || sourceMode) return;
      rebuilding = true;
      refreshMathPreambles();
      const top = scroll.scrollTop;
      // Structural edits retain unaffected editors instead of tearing down the
      // whole notebook (including every iframe and Monaco event subscription).
      const previous = new Map(cells); cells.clear();
      let cursor = scroll.firstElementChild;
      for (const entry of runtime.entries) {
        const existing = previous.get(entry.key);
        const language = entry.cell.cell_type === "code"
          ? window.YAAMCodeLanguages.notebookLanguage(monaco, runtime.data.metadata, runtime.config, entry.cell.metadata)
          : entry.cell.cell_type === "markdown" ? "markdown" : "plaintext";
        if (existing && existing.entry.cell === entry.cell && existing.cellType === entry.cell.cell_type) {
          previous.delete(entry.key); cells.set(entry.key, existing);
          if (existing.language !== language) {
            existing.language = language;
            if (existing.model) monaco.editor.setModelLanguage(existing.model, language);
          }
          const source = NB.source(entry.cell.source);
          if (existing.model && existing.model.getValue() !== source) existing.model.setValue(source);
          if (existing.source !== source || (existing.cellType === "markdown" && existing.mathPreamble !== JSON.stringify(mathPreambles.get(entry.key) || []))) {
            existing.source = source;
            if (existing.cellType === "markdown" && existing.rendered && !existing.editing) previewMarkdown(existing);
            else if (!existing.editor) existing.placeholder.textContent = source.split("\n").slice(0, 26).join("\n");
          }
          if (existing.root !== cursor) scroll.insertBefore(existing.root, cursor);
          cursor = existing.root.nextElementSibling;
          continue;
        }
        const cell = entry.cell, section = document.createElement("section"); section.className = "notebook-cell"; section.dataset.cellKey = entry.key; section.dataset.cellType = cell.cell_type; section.tabIndex = -1;
        section.setAttribute("aria-label", tr("Notebook cell {number}", { number: cells.size + 1 }));
        const cellToolbar = document.createElement("div"); cellToolbar.className = "notebook-cell-toolbar";
        const count = document.createElement("span"); count.className = "notebook-execution-count"; cellToolbar.append(count);
        const tools = document.createElement("div"); tools.className = "notebook-cell-actions"; tools.id = `notebook-actions-${uuid()}`;
        tools.hidden = !expanded.has(entry.key); cellToolbar.append(tools);
        const expand = button("Cell actions", () => {
          tools.hidden = !tools.hidden;
          if (tools.hidden) expanded.delete(entry.key); else expanded.add(entry.key);
          expand.setAttribute("aria-expanded", String(!tools.hidden)); scheduleLayout();
        }, cellToolbar, "toggle-cell-actions");
        expand.removeAttribute("data-i18n"); expand.textContent = "⋯"; expand.classList.add("notebook-cell-toggle");
        expand.setAttribute("aria-expanded", String(!tools.hidden)); expand.setAttribute("aria-controls", tools.id);
        const type = document.createElement("select"); type.setAttribute("aria-label", tr("Cell type")); type.dataset.i18nAria = "Cell type";
        for (const [value, label] of [["code", "Code"], ["markdown", "Text / images (Markdown)"], ["raw", "Raw cell"]]) {
          const option = Object.assign(document.createElement("option"), { value, textContent: tr(label) }); option.dataset.i18n = label; type.append(option);
        }
        type.value = cell.cell_type; type.addEventListener("change", () => runtime.type(entry.key, type.value)); tools.append(type);
        const cellHost = document.createElement("div"); cellHost.className = "notebook-cell-editor";
        const preview = document.createElement("div"); preview.className = "notebook-markdown markdown-body"; preview.hidden = true;
        preview.dataset.placeholder = tr("Markdown");
        const output = document.createElement("div"); output.className = "notebook-output";
        const input = document.createElement("div"); input.className = "notebook-input";
        section.append(cellToolbar, cellHost, preview, output, input); scroll.insertBefore(section, cursor);
        const record = { entry, root: section, language, cellType: cell.cell_type, source: NB.source(cell.source), editor: null, model: null, host: cellHost, preview, output, input, count, type, structure: [], rendered: false };
        const placeholder = document.createElement("pre"); placeholder.className = "notebook-source-preview";
        record.placeholder = placeholder;
        placeholder.textContent = NB.source(cell.source).split("\n").slice(0, 26).join("\n");
        cellHost.append(placeholder); cellHost.tabIndex = 0;
        const hostHeight = Math.max(60, Math.min(520, NB.source(cell.source).split("\n").length * 20 + 16));
        cellHost.style.height = `${hostHeight}px`;
        // Offscreen and without an editor, the cell skips rendering (see
        // .notebook-cell.is-dormant). Until it is first rendered, its height
        // is the one of its source preview (outputs render on approach).
        section.style.containIntrinsicBlockSize = `auto ${hostHeight + 2}px`;
        section.classList.add("is-dormant");
        record.releaseEditor = () => {
          if (!record.editor) return;
          record.viewState = record.editor.saveViewState();
          record.editorSubscriptions.forEach(item => item.dispose());
          record.editor.dispose(); record.editor = null;
          record.findMarks = null;
          placeholder.textContent = NB.source(cell.source).split("\n").slice(0, 26).join("\n");
          cellHost.replaceChildren(placeholder);
          section.classList.add("is-dormant");
        };
        record.ensureEditor = () => {
          if (record.editor) return record.editor;
          if (!record.model) {
            record.model = monaco.editor.createModel(NB.source(cell.source), record.language);
            record.subscription = record.model.onDidChangeContent(() => { if (!rebuilding) runtime.source(entry.key, record.model.getValue()); });
          }
          // Monaco measures and positions its widgets in an uncontained cell.
          section.classList.remove("is-dormant");
          cellHost.replaceChildren();
          const editor = monaco.editor.create(cellHost, { model: record.model, theme: "YAAM", fontSize: presentation ? 18 : 13, lineHeight: presentation ? 28 : 20,
            minimap: { enabled: false }, scrollBeyondLastLine: false, contextmenu: false, wordWrap: "on", folding: true,
            lineNumbersMinChars: 3, glyphMargin: false, overviewRulerLanes: 0, fixedOverflowWidgets: true,
            readOnly: cell.metadata.editable === false, padding: { top: 8, bottom: 8 }, automaticLayout: false,
            ariaLabel: section.getAttribute("aria-label"), scrollbar: { alwaysConsumeMouseWheel: false },
            unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false } });
          record.editor = editor;
          if (record.viewState) editor.restoreViewState(record.viewState);
          const fit = () => {
            // Runs on every content change (each key): Monaco's own layout
            // width replaces DOM reads that forced a reflow of the notebook.
            if (record.root.hidden) return;
            const width = editor.getLayoutInfo().width;
            // An editor created before its cell was laid out has Monaco's
            // minimal width (5px): wrapping at that width would make every
            // character a line. The notebook's next layout pass sizes it.
            if (width < 20) return;
            // getContentHeight includes the current viewport minimum; using
            // the last line also allows a previously tall editor to shrink.
            const height = Math.max(60, Math.min(520, editor.getBottomForLineNumber(record.model.getLineCount()) + 8));
            if (cellHost.style.height !== `${height}px`) { cellHost.style.height = `${height}px`; editor.layout({ width, height }); }
          };
          record.editorSubscriptions = [editor.onDidContentSizeChange(fit), editor.onDidFocusEditorWidget(() => {
            activeKey = entry.key; onFocus?.();
            notebookFind.keepSource(record);
            for (const other of cells.values()) if (other !== record && !other.visible) other.releaseEditor();
          })];
          const bind = (keys, fn, when) => editor.addCommand(keys, fn, [`editorId == '${editor.getId()}'`, when].filter(Boolean).join(" && "));
          bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSave?.());
          bind(monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => { void runCell(record, true); });
          bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => { void runCell(record); });
          // Monaco consumes Escape before the presentation dialog can cancel.
          // Its open widgets retain their own Escape shortcuts first.
          bind(monaco.KeyCode.Escape, () => {
            if (cell.cell_type === "markdown") {
              previewMarkdown(record);
              preview.focus({ preventScroll: true });
            } else section.focus({ preventScroll: true });
          }, "editorTextFocus && !suggestWidgetVisible && !parameterHintsVisible && !renameInputVisible && !findWidgetVisible && !inSnippetMode");
          fit(); notebookFind.paint(); return editor;
        };
        cellHost.addEventListener("focus", () => record.ensureEditor().focus());
        cells.set(entry.key, record);
        record.run = button("Run cell", () => runCell(record), tools, "run-cell");
        if (cell.cell_type === "markdown") {
          button("Edit cell", () => editMarkdown(record), tools, "edit-cell");
          record.image = button("Insert image", async () => {
            const owner = runtime;
            const result = await call("pickNotebookFile", "image");
            if (result.ok && result.image) owner.image(entry.key, result.image);
            else if (!result.ok) owner.showError(result);
          }, tools, "insert-image");
          const importImages = async files => {
            const owner = runtime;
            for (const file of files) {
              if (!/^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(file.type) || file.size > 10 * 1024 * 1024) {
                owner.showError({ errorKey: "Choose an image smaller than 10 MB (PNG, JPEG, GIF, WebP or SVG)." }); continue;
              }
              const data = await new Promise((resolve, reject) => {
                const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject;
                if (file.type === "image/svg+xml") reader.readAsText(file); else reader.readAsDataURL(file);
              });
              owner.image(entry.key, { name: file.name, mime: file.type, data: file.type === "image/svg+xml" ? data : data.slice(data.indexOf(",") + 1) });
            }
          };
          const receive = event => {
            const files = Array.from((event.clipboardData || event.dataTransfer)?.files || []);
            if (!files.length) return;
            event.preventDefault(); event.stopPropagation();
            void importImages(files).catch(error => runtime.showError({ errorKey: "Could not read the selected file.", detail: error.message }));
          };
          section.addEventListener("paste", receive, true);
          section.addEventListener("drop", receive, true);
          section.addEventListener("dragover", event => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); event.stopPropagation(); } });
          preview.tabIndex = 0;
        }
        record.structure.push(button("Add code cell", () => focusKey(runtime.add("code", entry.key)), tools, "insert-code"));
        record.structure.push(button("Add text / images cell", () => focusKey(runtime.add("markdown", entry.key)), tools, "insert-markdown"));
        record.structure.push(button("Move cell up", () => runtime.move(entry.key, -1), tools, "move-up"));
        record.structure.push(button("Move cell down", () => runtime.move(entry.key, 1), tools, "move-down"));
        record.structure.push(button("Duplicate cell", () => runtime.duplicate(entry.key), tools, "duplicate-cell"));
        record.structure.push(button("Delete cell", () => runtime.remove(entry.key), tools, "delete-cell"));
        cellHost.addEventListener("contextmenu", event => { event.preventDefault(); activeKey = entry.key; onContextMenu?.(event); });
        section.addEventListener("pointerdown", () => { activeKey = entry.key; if (!record.host.hidden) record.ensureEditor(); });
        preview.addEventListener("dblclick", () => editMarkdown(record));
        preview.addEventListener("click", event => {
          const link = event.target.closest("a, [data-output-link]");
          if (!link) return;
          event.preventDefault();
          if (/^(https?:\/\/|mailto:)/i.test(link.getAttribute("href") || "")) void window.YAAM.openOutputLink(link.getAttribute("href"));
        });
        if (cell.cell_type === "markdown") { preview.hidden = false; cellHost.hidden = true; preview.textContent = NB.source(cell.source); }
        visibility.observe(section);
        cellResize.observe(section);
        section.addEventListener("load", () => { if (presentation) { presentation.heights.delete(entry.key); schedulePagination(); } }, true);
        // Short documents can paint immediately; long ones use the viewport queue.
        if (runtime.entries.length <= 12) hydrate(record);
        renderInput(record);
      }
      for (const record of previous.values()) removeCell(record);
      let number = 0;
      for (const record of cells.values()) {
        const label = tr("Notebook cell {number}", { number: ++number });
        if (record.root.getAttribute("aria-label") !== label) {
          record.root.setAttribute("aria-label", label); record.editor?.updateOptions({ ariaLabel: label });
        }
      }
      if (!cells.has(activeKey)) activeKey = runtime.entries[0]?.key || "";
      for (const key of expanded) if (!cells.has(key)) expanded.delete(key);
      rebuilding = false; scroll.scrollTop = top;
      if (presentation) { refreshDeck(); schedulePagination(true); }
      stateChanged();
    }
    function toggleSource() {
      if (runtime.busy) return;
      if (sourceMode && !runtime.valid) { warning.hidden = false; warning.textContent = tr("This file is not a valid nbformat 4 notebook. Open it as JSON to repair it."); return; }
      sourceMode = !sourceMode;
      notebookFind.close({ focus: false });
      if (sourceMode) exitPresentation();
      toggle.textContent = tr(sourceMode ? "Show notebook cells" : "Edit notebook JSON");
      toggle.dataset.i18n = toggle.dataset.i18nAria = sourceMode ? "Show notebook cells" : "Edit notebook JSON";
      toggle.title = toggle.textContent; toggle.setAttribute("aria-label", toggle.textContent);
      if (sourceMode) {
        runtime.flush(); destroyCells(); scroll.hidden = true; host.hidden = false; container.append(host);
        jsonEditor = window.YAAMCodeEditor.createEditor(monaco, root, { onFocus, onContextMenu, onSave }); jsonEditor.show(doc); jsonEditor.focus();
      } else {
        jsonEditor?.dispose(); jsonEditor = null; host.hidden = true; body.prepend(host); root.querySelector(".code-find").hidden = true; scroll.hidden = false; rebuild();
      }
      root.classList.toggle("notebook-json-mode", sourceMode); stateChanged();
    }
    const currentEditor = () => sourceMode ? jsonEditor?.editor : cells.get(activeKey)?.editor;
    // A separate bar travels with the notebook into the presentation dialog.
    // The original Code find/replace bar remains available for the JSON view.
    const findBar = root.querySelector('.code-find').cloneNode(true);
    findBar.classList.add('notebook-find');
    for (const node of findBar.querySelectorAll('.code-find-toggle, .code-replace-row, .code-find-option')) node.remove();
    const findInput = findBar.querySelector('.code-find-input');
    findBar.dataset.i18nAria = findInput.dataset.i18nAria = findInput.dataset.i18nPlaceholder = 'Find in notebook';
    function localizeFind() {
      findBar.setAttribute('aria-label', tr('Find in notebook'));
      findInput.setAttribute('aria-label', tr('Find in notebook')); findInput.placeholder = tr('Find in notebook');
    }
    localizeFind(); more.after(findBar);
    const notebookFind = window.YAAMNotebookFind.create({ monaco, bar: findBar, scroll, records: () => cells.values(),
      prepare: hydrate, showSource: record => editMarkdown(record, false), restoreSource: previewMarkdown,
      revealCell(key) {
        activeKey = key;
        // Notes and skipped cells still belong to a whole-document search.
        if (presentation && !deck.some(slide => slide.cells.some(item => item.key === key))) exitPresentation(false);
        revealSlideCell(key);
      },
      onClose() { const record = cells.get(activeKey); (record?.host.hidden ? record.preview : record?.root || scroll).focus({ preventScroll: true }); },
    });
    function find() {
      // Monaco's focus context can lag behind Escape/preview by a frame.
      // Route from the actual DOM focus, never a stale hidden cell editor.
      const focused = [...cells.values()].find(record => record.editor && !record.host.hidden && record.host.contains(document.activeElement));
      if (!focused) { onFocus?.(); notebookFind.open(); return; }
      notebookFind.keepSource(focused); notebookFind.close({ focus: false });
      focused.editor.getAction('actions.find')?.run();
    }
    // The workspace handles Ctrl/Cmd+F in the normal view. A modal
    // presentation is outside it, so handle the same shortcut here too.
    container.addEventListener('keydown', event => {
      if (sourceMode || event.target.closest('.notebook-settings') || event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return;
      event.preventDefault(); event.stopPropagation(); find();
    }, true);
    const languageChanged = () => {
      localizeFind(); notebookFind.refresh();
      stateChanged();
      if (presentation) {
        for (const el of container.querySelectorAll("[data-i18n]")) el.textContent = tr(el.dataset.i18n);
        for (const el of container.querySelectorAll("[data-i18n-aria]")) { el.setAttribute("aria-label", tr(el.dataset.i18nAria)); if (el.hasAttribute("title")) el.title = tr(el.dataset.i18nAria); }
        presentation.dialog.setAttribute("aria-label", tr("Notebook presentation")); paintSlide();
      }
      let number = 0;
      for (const record of cells.values()) {
        record.preview.dataset.placeholder = tr("Markdown");
        const label = tr("Notebook cell {number}", { number: ++number });
        record.root.setAttribute("aria-label", label); record.editor?.updateOptions({ ariaLabel: label });
      }
    };
    window.addEventListener("YAAM:language-changed", languageChanged);
    const bridge = { layout, getSelection: () => currentEditor()?.getSelection(), restoreViewState: value => {
      if (value?.notebook) { activeKey = cells.has(value.cell) ? value.cell : runtime.entries[value.cellIndex || 0]?.key || ""; scroll.scrollTop = value.scrollTop || 0; }
    } };
    return {
      notebook: true, editor: bridge,
      show(next) {
        notebookFind.close({ focus: false });
        exitPresentation(false); expanded.clear();
        container.querySelector("dialog")?.close();
        unlisten?.(); doc = next; runtime = next.notebook;
        unlisten = runtime.onChange((kind, key) => {
          if (kind === "invalid" && !sourceMode) toggleSource();
          if (kind === "source" && !sourceMode && runtime.entries.find(entry => entry.key === key)?.cell.cell_type === "markdown") refreshMathPreviews();
          if (kind === "reset" || kind === "structure") rebuild();
          else if (!sourceMode && kind !== "source") for (const [id, record] of cells) if (!key || id === key) {
            if (kind === "input" && runtime.input?.key === id) revealSlideCell(id);
            if ((kind === "output" || kind === "outputs") && record.rendered) renderOutputs(record);
            if (kind === "input" || kind === "output" || kind === "state") renderInput(record);
          }
          // Typing changes no kernel or control state: skip the per-cell pass.
          if (kind !== "source") stateChanged();
          if (["source", "reset", "structure"].includes(kind)) notebookFind.refresh();
          if (presentation && ["output", "outputs", "input"].includes(kind)) {
            if (key) presentation.heights.delete(key); else presentation.heights.clear();
            schedulePagination();
          }
        });
        rebuild(); bridge.restoreViewState(next.viewState); void runtime.listKernels();
      },
      viewState: () => ({ notebook: true, cell: activeKey, cellIndex: runtime.entries.findIndex(entry => entry.key === activeKey), scrollTop: scroll.scrollTop }),
      focus() {
        if (sourceMode) return jsonEditor?.focus();
        const record = cells.get(activeKey);
        if (!record) return scroll.focus();
        if (record.host.hidden) record.preview.focus({ preventScroll: true });
        else record.ensureEditor().focus();
      },
      run(action) {
        if (sourceMode) return jsonEditor?.run(action);
        if (action === 'find') return find();
        const record = cells.get(activeKey); if (!record) return;
        if (record.host.hidden) editMarkdown(record);
        const editor = record.ensureEditor();
        editor.focus();
        if (action === "replace") return editor.getAction("editor.action.startFindReplaceAction")?.run();
        if (action === "select-all") return editor.setSelection(editor.getModel().getFullModelRange());
        if (action === "paste") return window.YAAM.pasteChatText();
        const selection = editor.getSelection(); if (!selection || selection.isEmpty()) return;
        void window.YAAM.copyOutputCode(editor.getModel().getValueInRange(selection));
        if (action === "cut" && !editor.getOption(monaco.editor.EditorOption.readOnly)) editor.executeEdits("notebook-cut", [{ range: selection, text: "" }]);
      },
      dispose() { notebookFind.dispose(); exitPresentation(false); unlisten?.(); window.removeEventListener("YAAM:language-changed", languageChanged); removed = true; resize.disconnect(); cellResize.disconnect(); visibility.disconnect(); cancelAnimationFrame(layoutFrame); clearTimeout(mountTimer); pendingMounts.clear(); jsonEditor?.dispose(); destroyCells(); body.prepend(host); container.remove(); host.hidden = false; root.classList.remove("code-notebook-pane", "notebook-json-mode"); },
    };
  }
  window.YAAMCodeNotebook = Object.freeze({ prepareDocument, createEditor, frameDocument });
})();
