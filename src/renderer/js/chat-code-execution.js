/* Explicit shell-code execution belongs to Chat, never to Markdown parsing. */
(() => {
  const languages = new Set("bash sh zsh shell shellscript cmd dos bat batch powershell pwsh ps1".split(" "));
  const maxOutput = 2 * 1024 * 1024;
  const maxChunks = 4096;
  const views = new Set();
  const mounted = new WeakMap();
  const dirty = new Set();
  let records = new WeakMap();
  let capabilities = null;
  let capabilityPromise = null;
  let active = null;
  let animation = 0;
  let disposed = false;
  let unsubscribe = null;
  const text = (key, vars = {}) => typeof t === "function" ? t(key, vars) : key.replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? "");

  function element(tag, className, value) {
    const node = document.createElement(tag);
    node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function targetFor(block) {
    if (!block.closest(".chat-thread .chat-msg--assistant, #chat-thread .chat-msg--assistant") || block.closest(".execution-fold")) return null;
    try {
      const controller = typeof window.YAAMChat?.forElement === "function"
        ? window.YAAMChat.forElement(block) : window.YAAMChat;
      return controller?.codeTarget?.(block) || null;
    } catch { return null; }
  }

  function recordFor(target, index, language, code) {
    let messageRecords = records.get(target.message);
    if (!messageRecords) { messageRecords = new Map(); records.set(target.message, messageRecords); }
    const start = window.YAAMChatTimeline?.range(target.view)?.start || 0;
    const key = `${start}:${index}\u0000${language}\u0000${code}`;
    if (!messageRecords.has(key)) messageRecords.set(key, {
      ...target, language, code, phase: "idle", views: new Set(), events: new Map(),
      segments: [], outputChars: 0, result: null, stopError: "", forgetting: false,
    });
    return messageRecords.get(key);
  }

  function detach(view, remove = false) {
    views.delete(view);
    view.record?.views.delete(view);
    // Parked chat panes retain their elements. Keep the weak association so
    // reopening reuses controls and the latest execution record. Discarded
    // Markdown remains collectible because neither strong Set retains it.
    if (remove) {
      mounted.delete(view.block);
      view.button.remove();
      view.output.remove();
    }
  }

  function prune() {
    for (const view of views) if (!view.block.isConnected) detach(view);
  }

  function unavailable(view) {
    if (view.record && view.record === active) return "";
    if (view.record?.forgetting) return "Code is running…";
    if (view.block.dataset.codeComplete !== "true") return "Complete the code block to run it.";
    const target = targetFor(view.block);
    if (!target || target.message.status === "running") return "Wait for the response to finish.";
    if (active) return "Another code block is running.";
    if (!capabilities) return "Loading...";
    if (!capabilities.ok || !capabilities.languages.includes(view.language)) return "No compatible shell is available.";
    return "";
  }

  function appendSegment(segments, stream, value) {
    if (!value) return;
    const last = segments[segments.length - 1];
    if (last?.stream === stream) last.text += value;
    else segments.push({ stream, text: value });
  }

  function streamedSegments(record) {
    const segments = [];
    for (const [, chunk] of [...record.events].sort(([a], [b]) => a - b)) appendSegment(segments, chunk.stream, chunk.text);
    return segments;
  }

  function readableSegments(segments) {
    // Terminal control sequences are inert text here, but should not leave
    // visible escape codes. Keep separate state per stream across chunk splits.
    const states = { stdout: { mode: "text" }, stderr: { mode: "text" } };
    const result = [];
    for (const segment of segments) {
      const state = states[segment.stream];
      let value = "";
      for (const character of segment.text) {
        const code = character.codePointAt(0);
        if (state.mode === "string") {
          if ((state.escape && character === "\\") || code === 7 || code === 0x9c) { state.mode = "text"; state.escape = false; }
          else state.escape = code === 27;
          continue;
        }
        if (state.mode === "csi") { if (code >= 0x40 && code <= 0x7e) state.mode = "text"; continue; }
        if (state.mode === "escape") {
          if (character === "[") state.mode = "csi";
          else if ("]PX^_".includes(character)) { state.mode = "string"; state.escape = false; }
          else if (code < 0x20 || code > 0x2f) state.mode = "text";
          continue;
        }
        if (code === 27) state.mode = "escape";
        else if (code === 0x9b) state.mode = "csi";
        else if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(code)) { state.mode = "string"; state.escape = false; }
        else if ((code >= 32 && (code < 127 || code > 159)) || [9, 10, 13].includes(code)) value += character;
      }
      appendSegment(result, segment.stream, value);
    }
    return result;
  }

  function stateLabel(record) {
    if (record.stopError) return text("Could not stop the code.");
    if (record.phase === "running") return text("Code is running…");
    if (record.phase === "stopping") return text("Stopping…");
    const result = record.result || {};
    const key = result.cancelled ? "Code execution stopped." : result.timedOut ? "Code execution timed out."
      : result.errorKey || (result.ok ? "Code execution finished." : "Code execution failed.");
    const parts = [text(key)];
    if (Number.isInteger(result.exitCode)) parts.push(text("Exit code: {code}", { code: result.exitCode }));
    if (result.signal) parts.push(text("Signal: {signal}", { signal: String(result.signal) }));
    return parts.join(" ");
  }

  function paint(view) {
    if (!view.block.isConnected) { detach(view); return; }
    const record = view.record;
    const running = record && record === active;
    const key = running ? "Stop code" : "Run code";
    view.button.dataset.chatCodeAction = running ? "stop" : "run";
    view.icon.className = running ? "menu-icon-stop" : "menu-icon-play";
    view.label.textContent = text(key);
    const reason = unavailable(view);
    view.button.disabled = disposed || Boolean(reason) || Boolean(running && record.stopPromise);
    view.button.title = reason ? text(reason) : text(running && record.stopPromise ? "Stopping…" : key);
    view.button.setAttribute("aria-label", view.button.title);
    view.output.hidden = !record || record.phase === "idle";
    if (view.output.hidden) return;
    const label = stateLabel(record);
    if (view.status.textContent !== label) view.status.textContent = label;
    view.status.classList.toggle("is-error", Boolean(record.stopError) || ["error", "blocked"].includes(record.phase));
    const detail = record.stopDetail || record.result?.detail || "";
    view.detail.textContent = text(String(detail).slice(0, 16000));
    view.detail.hidden = !detail;
    view.notice.textContent = text("Code output was truncated.");
    view.notice.hidden = !(record.displayTruncated || record.result?.truncated);
    const follow = view.stream.scrollHeight - view.stream.scrollTop - view.stream.clientHeight < 40;
    const segments = readableSegments(record.result ? record.segments : streamedSegments(record));
    const nodes = segments.map(segment => element("span", segment.stream === "stderr" ? "chat-code-stderr" : "chat-code-stdout", segment.text));
    view.stream.replaceChildren(...nodes);
    view.stream.hidden = !nodes.length;
    if (follow) view.stream.scrollTop = view.stream.scrollHeight;
  }

  function paintAll() { prune(); for (const view of views) paint(view); }

  function schedule(record) {
    dirty.add(record);
    if (!animation) animation = requestAnimationFrame(() => {
      animation = 0;
      for (const entry of dirty) for (const view of entry.views) paint(view);
      dirty.clear();
    });
  }

  function discover() {
    if (!capabilityPromise) {
      capabilityPromise = Promise.resolve().then(() => window.YAAM?.codeCapabilities?.()).then(result => {
        capabilities = { ok: Boolean(result?.ok), languages: Array.isArray(result?.languages) ? result.languages.filter(value => typeof value === "string").map(value => value.toLowerCase()) : [] };
      }).catch(() => { capabilities = { ok: false, languages: [] }; }).finally(() => { if (!disposed) paintAll(); });
    }
    return capabilityPromise;
  }

  function mount(block) {
    const target = targetFor(block);
    const language = (block.dataset.codeLanguage || "").toLowerCase();
    const source = block.querySelector(":scope > pre > code");
    const toolbar = block.querySelector(":scope > .markdown-code-toolbar");
    const previous = mounted.get(block);
    if (!target || !languages.has(language) || !source || !toolbar) {
      if (previous) detach(previous, true);
      return;
    }
    const code = source.textContent;
    const wrapper = block.closest(".chat-msg");
    const index = [...wrapper.querySelectorAll(".markdown-code-block")].indexOf(block);
    // Streaming text can change on every chunk. Allocate persistent output
    // state only once the response and its fence are complete.
    const record = block.dataset.codeComplete === "true" && target.message.status !== "running"
      ? recordFor(target, index, language, code) : null;
    if (previous && previous.language === language && previous.code === code && previous.record === record) {
      views.add(previous);
      record?.views.add(previous);
      paint(previous);
      return;
    }
    if (previous) detach(previous, true);
    const button = element("button", "chat-code-run");
    button.type = "button";
    const icon = element("span", "menu-icon-play");
    icon.setAttribute("aria-hidden", "true");
    const label = element("span", "chat-code-run-label");
    button.append(icon, label);
    const output = element("section", "chat-code-output");
    output.setAttribute("aria-label", text("Code output"));
    const status = element("p", "chat-code-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const detail = element("p", "chat-code-detail");
    const notice = element("p", "chat-code-notice");
    const stream = element("pre", "chat-code-stream");
    stream.tabIndex = 0;
    output.append(status, detail, notice, stream);
    const view = { block, language, code, record, button, icon, label, output, status, detail, notice, stream };
    button.addEventListener("click", () => {
      if (button.disabled) return;
      if (record === active) void stop(record);
      else void run(view);
    });
    toolbar.insertBefore(button, toolbar.querySelector(".markdown-code-copy"));
    block.append(output);
    views.add(view);
    mounted.set(block, view);
    record?.views.add(view);
    paint(view);
  }

  function refresh(root = document) {
    if (disposed || !root) return Promise.resolve();
    prune();
    if (root.matches?.(".markdown-code-block")) mount(root);
    root.querySelectorAll?.(".markdown-code-block").forEach(mount);
    return discover();
  }

  function reconcile(record, result) {
    const streamed = streamedSegments(record);
    const observed = { stdout: "", stderr: "" };
    for (const segment of streamed) observed[segment.stream] += segment.text;
    let remaining = maxOutput;
    const final = {};
    record.displayTruncated = false;
    for (const stream of ["stdout", "stderr"]) {
      const value = typeof result[stream] === "string" ? result[stream] : observed[stream];
      final[stream] = value.slice(0, remaining);
      remaining -= final[stream].length;
      record.displayTruncated ||= final[stream].length < value.length;
    }
    // Preserve stream interleaving when all observed chunks agree with the
    // final snapshots. If IPC lost a middle chunk, authoritative snapshots
    // replace the partial output instead of appending duplicated text.
    if (final.stdout.startsWith(observed.stdout) && final.stderr.startsWith(observed.stderr)) {
      record.segments = streamed;
      appendSegment(record.segments, "stdout", final.stdout.slice(observed.stdout.length));
      appendSegment(record.segments, "stderr", final.stderr.slice(observed.stderr.length));
    } else {
      record.segments = [];
      appendSegment(record.segments, "stdout", final.stdout);
      appendSegment(record.segments, "stderr", final.stderr);
    }
    record.events.clear();
  }

  async function run(view) {
    if (disposed || unavailable(view) || !view.record) return;
    const target = targetFor(view.block);
    const record = view.record;
    if (!target || target.owner !== record.owner || target.message !== record.message || view.block.querySelector(":scope > pre > code")?.textContent !== record.code) return;
    active = record;
    record.requestId = crypto.randomUUID();
    record.phase = "running";
    record.result = null;
    record.events.clear();
    record.segments = [];
    record.outputChars = 0;
    record.stopError = "";
    record.stopDetail = "";
    record.stopPromise = null;
    record.stopConfirmed = false;
    record.displayTruncated = false;
    const requestId = record.requestId;
    paintAll();
    // Invoking the bridge is synchronous up to IPC submission, before Stop
    // can be clicked. Every result/chunk remains tied to this exact request.
    try {
      const request = window.YAAM?.runChatCode?.({ requestId, language: record.language, code: record.code });
      record.completion = Promise.resolve(request).then(result => {
        if (!result || typeof result !== "object") throw new Error(text("Code execution unavailable"));
        return result;
      }).catch(error => ({ ok: false, requestId, errorKey: "Could not run the code.", detail: String(error?.message || "") }));
    } catch (error) {
      record.completion = Promise.resolve({ ok: false, requestId, errorKey: "Could not run the code.", detail: String(error?.message || "") });
    }
    const result = await record.completion;
    if (disposed || record.requestId !== requestId) return;
    reconcile(record, result);
    record.result = result;
    if (result.stopError && !record.stopConfirmed) {
      record.phase = "blocked";
      record.stopError = "Could not stop the code.";
      record.stopDetail = result.detail || String(result.stopError);
      active = record;
    } else {
      if (record.stopConfirmed && result.stopError) record.result = { ...result, stopError: undefined, errorKey: undefined, detail: "", cancelled: true };
      record.phase = record.result.cancelled ? "stopped" : record.result.ok ? "complete" : "error";
      if (active === record) active = null;
      record.stopError = "";
      record.stopDetail = "";
    }
    paintAll();
  }

  async function stop(record) {
    if (!record || active !== record) return { ok: true };
    if (record.stopPromise) return record.stopPromise;
    record.phase = "stopping";
    record.stopError = "";
    record.stopDetail = "";
    const requestId = record.requestId;
    const promise = Promise.resolve().then(() => window.YAAM?.stopChatCode?.(requestId)).then(result => {
      if (!result?.ok) throw new Error(result?.detail || "");
      if (record.requestId !== requestId) return { ok: true };
      record.stopConfirmed = true;
      if (active === record) active = null;
      record.phase = "stopped";
      record.result = { ...(record.result || {}), cancelled: true, errorKey: undefined, detail: "", stopError: undefined };
      if (record.events.size) reconcile(record, record.result);
      record.stopError = "";
      record.stopDetail = "";
      return { ok: true };
    }).catch(error => {
      if (record.requestId !== requestId) return { ok: false, detail: String(error?.message || "") };
      record.phase = "blocked";
      record.stopError = "Could not stop the code.";
      record.stopDetail = String(error?.message || "");
      return { ok: false, detail: record.stopDetail || text("Could not stop the code.") };
    }).finally(() => { if (record.stopPromise === promise) record.stopPromise = null; if (!disposed) paintAll(); });
    record.stopPromise = promise;
    paintAll();
    return record.stopPromise;
  }

  async function forgetMessage(message) {
    const messageRecords = records.get(message);
    if (!messageRecords) return { ok: true };
    const running = active?.message === message ? active : null;
    if (running) {
      running.forgetting = true;
      const result = await stop(running);
      if (!result.ok) { running.forgetting = false; paintAll(); return result; }
      await running.completion;
    }
    for (const record of messageRecords.values()) for (const view of [...record.views]) detach(view, true);
    records.delete(message);
    return { ok: true };
  }

  function chunk(event) {
    const record = active;
    if (!record || record.result || event?.requestId !== record.requestId || !Number.isSafeInteger(event.sequence) || event.sequence < 1 || !["stdout", "stderr"].includes(event.stream) || typeof event.text !== "string" || record.events.has(event.sequence)) return;
    if (record.events.size >= maxChunks || record.outputChars >= maxOutput) { record.displayTruncated = true; schedule(record); return; }
    const value = event.text.slice(0, maxOutput - record.outputChars);
    record.events.set(event.sequence, { stream: event.stream, text: value });
    record.outputChars += value.length;
    record.displayTruncated ||= value.length < event.text.length;
    schedule(record);
  }

  async function dispose() {
    if (disposed) return { ok: true };
    if (active) {
      const result = await stop(active);
      if (!result.ok) return result;
    }
    disposed = true;
    try { unsubscribe?.(); } catch {}
    if (animation) cancelAnimationFrame(animation);
    animation = 0;
    dirty.clear();
    for (const view of [...views]) detach(view, true);
    records = new WeakMap();
    return { ok: true };
  }

  function onFocus() {
    if (disposed || active) return;
    capabilityPromise = null;
    void discover();
  }
  window.addEventListener("focus", onFocus);
  window.addEventListener("pagehide", () => { void dispose(); });
  try { unsubscribe = window.YAAM?.onChatCodeChunk?.(chunk); } catch {}
  window.YAAMChatCodeExecution = { refresh, forgetMessage, dispose,
    isRunningFor: owner => Boolean(active && active.owner === owner) };
  void refresh();
})();
