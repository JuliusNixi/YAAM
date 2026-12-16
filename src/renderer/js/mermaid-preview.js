/* Shared chat/workflow Mermaid previews. Rendering happens in an opaque-origin
 * sandbox; the application receives only an SVG image, never diagram DOM or
 * bindFunctions callbacks. The copyable Markdown source is never modified. */
(() => {
  "use strict";
  const SELECTOR = ".markdown-mermaid-preview[data-mermaid-source]";
  const MAX_SOURCE = 100000;
  const MAX_SVG = 4000000;
  const MAX_CACHE = 8;
  const TIMEOUT = 8000;
  const libraryUrl = new URL("../../../node_modules/mermaid/dist/mermaid.min.js", document.currentScript.src).href;
  const cache = new Map();
  const states = new WeakMap();
  let libraryPromise;
  let rendererPromise;
  let serial = Promise.resolve();
  let sequence = 0;
  let observer;

  const localized = (key) => typeof t === "function" ? t(key) : key;

  // This function is serialized into a sandboxed srcdoc. It has no closure or
  // app bridge, and its CSP permits neither network requests nor external code.
  function sandboxBootstrap(maxSource, maxSvg) {
    const limits = {
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      maxTextSize: maxSource,
      maxEdges: 500,
      fontFamily: "Arial, sans-serif",
      theme: "default",
      // Frontmatter and deprecated init directives must not weaken these
      // settings, the sanitizer, or the bounds on work.
      secure: ["secure", "securityLevel", "startOnLoad", "htmlLabels", "maxTextSize", "maxEdges", "suppressErrorRendering", "dompurifyConfig", "fontFamily"],
    };
    let rendering = false;
    mermaid.initialize(limits);
    addEventListener("message", async (event) => {
      const request = event.data;
      if (event.source !== parent || request?.type !== "YAAM:mermaid:render" || rendering) return;
      if (!Number.isSafeInteger(request.id) || typeof request.source !== "string" || request.source.length > maxSource) return;
      rendering = true;
      try {
        // Reset site settings for every diagram. Never invoke bindFunctions.
        mermaid.initialize(limits);
        const result = await mermaid.render(`YAAM-mermaid-${request.id}`, request.source, document.getElementById("stage"));
        if (typeof result.svg !== "string" || result.svg.length > maxSvg) throw new Error("Diagram too large");
        parent.postMessage({ type: "YAAM:mermaid:result", id: request.id, svg: result.svg }, "*");
      } catch {
        // Parse errors can include the whole input; never interpolate them as
        // HTML or leak them to the parent. The parent supplies translated UI.
        parent.postMessage({ type: "YAAM:mermaid:result", id: request.id, error: true }, "*");
      } finally {
        document.getElementById("stage").replaceChildren();
        rendering = false;
      }
    });
    const ready = async () => {
      await document.fonts.ready;
      // The bootstrap runs before srcdoc finishes loading. Force its first
      // layout before Mermaid starts measuring node labels with getBBox().
      document.getElementById("stage").getBoundingClientRect();
      parent.postMessage({ type: "YAAM:mermaid:ready" }, "*");
    };
    if (document.readyState === "complete") void ready();
    else addEventListener("load", ready, { once: true });
  }

  async function createRenderer() {
    // Fetch only this pinned local bundle, once. Scripts within diagram source
    // never become scripts in this document or in the sandbox bootstrap.
    if (!libraryPromise) libraryPromise = fetch(libraryUrl).then((response) => {
      if (!response.ok) throw new Error("Mermaid unavailable");
      return response.text();
    });
    const library = await libraryPromise;
    const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join("");
    const frame = document.createElement("iframe");
    frame.className = "markdown-mermaid-renderer";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    // Keep layout measurable without exposing the temporary live SVG.
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1600px;height:1200px;visibility:hidden;border:0;pointer-events:none";
    const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
    const script = `${library}\n;(${sandboxBootstrap.toString()})(${MAX_SOURCE},${MAX_SVG});`.replace(/<\/script/gi, "<\\/script");
    frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>body{margin:0;font-family:Arial,sans-serif}#stage{width:1600px}</style></head><body><div id="stage"></div><script nonce="${nonce}">${script}</script></body></html>`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error("Mermaid unavailable")), TIMEOUT);
      const onReady = (event) => {
        if (event.source === frame.contentWindow && event.data?.type === "YAAM:mermaid:ready") finish();
      };
      function finish(error) {
        clearTimeout(timeout);
        window.removeEventListener("message", onReady);
        if (error) { frame.remove(); reject(error); }
        else resolve(frame);
      }
      window.addEventListener("message", onReady);
      document.body.append(frame);
    });
  }

  async function render(source) {
    if (!rendererPromise) rendererPromise = createRenderer();
    const frame = await rendererPromise;
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        // Retire a renderer that fails to respond and let later work retry.
        frame.remove();
        rendererPromise = undefined;
        finish(new Error("Mermaid timeout"));
      }, TIMEOUT);
      const onResult = (event) => {
        const result = event.data;
        if (event.source !== frame.contentWindow || result?.type !== "YAAM:mermaid:result" || result.id !== id) return;
        if (result.error || typeof result.svg !== "string" || result.svg.length > MAX_SVG) finish(new Error("Invalid diagram"));
        else finish(null, result.svg);
      };
      function finish(error, svg) {
        clearTimeout(timeout);
        window.removeEventListener("message", onResult);
        if (error) reject(error);
        else resolve(svg);
      }
      window.addEventListener("message", onResult);
      frame.contentWindow.postMessage({ type: "YAAM:mermaid:render", id, source }, "*");
    });
  }

  function previewSource(svg) {
    // Parse in a detached XML document. In addition to the image context's
    // script/navigation restrictions, remove active content and resource URLs.
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = doc.documentElement;
    if (doc.querySelector("parsererror") || root.localName !== "svg") throw new Error("Invalid SVG");
    root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    const viewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
    if (viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
      // Mermaid's width="100%" falls back to a 300px intrinsic image. Preserve
      // diagram dimensions so dense charts keep readable text when scrolled.
      const scale = Math.min(1, 12000 / Math.max(viewBox[2], viewBox[3]));
      root.setAttribute("width", String(Math.ceil(viewBox[2] * scale)));
      root.setAttribute("height", String(Math.ceil(viewBox[3] * scale)));
      root.style.removeProperty("max-width");
    }
    root.querySelectorAll("script,foreignObject,iframe,object,embed,audio,video,animate,animateMotion,animateTransform,set").forEach((node) => node.remove());
    for (const node of [root, ...root.querySelectorAll("*")]) {
      for (const attribute of [...node.attributes]) {
        const name = attribute.localName.toLowerCase();
        if (name.startsWith("on") || ((name === "href" || name === "src") && !attribute.value.startsWith("#"))) node.removeAttributeNode(attribute);
      }
    }
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
  }

  function resultFor(source, figure, state) {
    if (cache.has(source)) {
      const entry = cache.get(source);
      cache.delete(source);
      cache.set(source, entry);
      entry.consumers?.push({ figure, state });
      return entry.result;
    }
    // Mermaid has global parser/layout state. Serialize rendering across chat
    // and workflow; deduplicate identical source while a render is pending.
    const entry = { consumers: [{ figure, state }] };
    entry.result = serial.then(() => {
      const active = entry.consumers.some(({ figure: target, state: current }) => target.isConnected && states.get(target) === current);
      entry.consumers = null;
      if (!active) {
        if (cache.get(source) === entry) cache.delete(source);
        // Nothing failed: every consumer was parked before its turn. A later
        // visit must be able to enqueue this diagram again.
        return undefined;
      }
      return render(source).then(previewSource);
    }).catch(() => null);
    serial = entry.result.then(() => {});
    cache.set(source, entry);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    return entry.result;
  }

  async function preview(figure) {
    const source = figure.getAttribute("data-mermaid-source");
    if (states.get(figure)?.source === source) return;
    const state = { source };
    states.set(figure, state);
    const stage = figure.querySelector(".markdown-mermaid-stage");
    if (!stage) return;
    const status = document.createElement("span");
    status.className = "markdown-preview-status";
    status.textContent = localized("Loading...");
    stage.replaceChildren(status);
    figure.dataset.mermaidState = "loading";
    const src = source && source.length <= MAX_SOURCE ? await resultFor(source, figure, state) : null;
    // Streaming rerenders replace entire messages; never put stale output back
    // into a detached figure or one whose source has since changed.
    if (states.get(figure) !== state || figure.getAttribute("data-mermaid-source") !== source) return;
    if (!figure.isConnected || src === undefined) {
      states.delete(figure);
      if (figure.isConnected) void preview(figure);
      return;
    }
    if (!src) {
      status.classList.add("is-error");
      status.textContent = localized("Could not render the diagram.");
      figure.dataset.mermaidState = "error";
      return;
    }
    const image = document.createElement("img");
    image.className = "markdown-mermaid-image";
    image.alt = localized("Mermaid preview");
    image.decoding = "async";
    image.draggable = false;
    image.src = src;
    image.addEventListener("error", () => {
      if (!figure.isConnected || states.get(figure) !== state) return;
      status.classList.add("is-error");
      status.textContent = localized("Could not render the diagram.");
      stage.replaceChildren(status);
      figure.dataset.mermaidState = "error";
    }, { once: true });
    stage.replaceChildren(image);
    figure.dataset.mermaidState = "ready";
  }

  function scan(root = document) {
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.matches?.(SELECTOR)) void preview(root);
    root.querySelectorAll(SELECTOR).forEach((figure) => void preview(figure));
  }

  function start() {
    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") scan(record.target);
        else record.addedNodes.forEach(scan);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-mermaid-source"] });
    scan();
  }

  window.YAAMMermaidPreview = Object.freeze({ scan });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
