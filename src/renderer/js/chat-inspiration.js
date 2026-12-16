// The empty state of a chat: its inspiration sentence, animated.
//
// Once, when the empty chat first comes into view, the words rise one after
// another out of a light blur and a hairline is drawn under them in YAAM's
// colours; its two sparks light a few letters as they pass. Then, while the
// chat stays empty, a letter glints now and then, dust floats around the
// sentence (one canvas) and three dots orbit the chat tile.
//
// The loop costs nothing while it is out of view: the canvas and the glints
// stop, the CSS orbits pause. With "reduce motion" a still frame, already
// coloured, replaces both the entrance and the loop. The chat controller
// destroys the whole state with its first message: no timer, frame, observer
// or animation of it survives.
//
// Only opacity and transform animate (on the compositor), and the loop never
// inserts or removes nodes: the glints reuse a few spans, so the observers of
// the transcript (reading position, search, previews) are not woken.
//
// Its size follows the free area of the panel (CSS container units, app.css):
// the calm areas of the dust and the specks are measured from the tile.
(function () {
  "use strict";

  const TAU = Math.PI * 2;
  // One clock, in seconds, for every effect: what is rebuilt continues.
  const clock = () => performance.now() / 1000;
  const reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => Boolean(reducedMotion?.matches);

  // Timeline of the entrance, in ms from the moment the chat is first seen.
  const WORD_DELAY = 140, WORD_STEP = 60, WORD_RISE = 800;
  // The hairline starts as the last word lands (its motion is over by then).
  const TRACE_LEAD = 300, TRACE_DRAW = 1400, TRACE_COLOUR = 2400;
  const ORBITS_AFTER = 150, ORBITS_OPEN = 1600;
  // The loop: one glint every half second, each 1.8 s long.
  const GLINT_SLOT = 0.5, GLINT_LIFE = 1.8, IGNITE_LIFE = 1.7;
  const DUST_FRAME = 1000 / 30, GLINT_TICK = 100;
  const STAR_EVERY = 2.4, REVEAL_SOFT = 140, REVEAL_TIME = 2.4, STILL_TIME = 3.3;

  // The hairline is a pen stroke: a gentle start and a gentle stop.
  const PEN = [0.5, 0, 0.2, 1];
  const bezier = (u, a, b) => 3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
  // Fraction of the duration at which a CSS cubic-bezier reaches progress p.
  function timeAt(p, [x1, y1, x2, y2]) {
    let low = 0, high = 1;
    for (let i = 0; i < 32; i++) {
      const u = (low + high) / 2;
      if (bezier(u, y1, y2) < p) low = u; else high = u;
    }
    return bezier((low + high) / 2, x1, x2);
  }

  const smooth = v => v <= 0 ? 0 : v >= 1 ? 1 : v * v * (3 - 2 * v);
  const wrap = (a, n) => ((a % n) + n) % n;
  const random = seed => () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const hash = k => {
    let x = Math.imul(k | 0, 374761393) + 668265263 | 0;
    x = Math.imul(x ^ x >>> 13, 1274126177);
    return ((x ^ x >>> 16) >>> 0) / 4294967296;
  };
  const colourOf = k => `var(--ci-c${1 + Math.floor(hash(k * 5 + 3) * 4)})`;

  // Letters by grapheme, so an accent never lands in a span of its own.
  const segmenter = typeof Intl?.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  const graphemes = word => segmenter ? Array.from(segmenter.segment(word), part => part.segment) : Array.from(word);

  // CSS colours (oklab mixes) as "r,g,b" for the canvas.
  let probe2d = null;
  function rgbOf(color) {
    if (!probe2d) {
      const probe = document.createElement("canvas");
      probe.width = probe.height = 1;
      probe2d = probe.getContext("2d", { willReadFrequently: true });
    }
    probe2d.clearRect(0, 0, 1, 1);
    probe2d.fillStyle = "#000";
    probe2d.fillStyle = color;
    probe2d.fillRect(0, 0, 1, 1);
    const [r, g, b] = probe2d.getImageData(0, 0, 1, 1).data;
    return `${r},${g},${b}`;
  }
  // A soft speck of light; on white the glow is narrower.
  function sprite(rgb, light) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    const stops = light ? [[0, 1], [0.15, 0.95], [0.24, 0.3], [0.5, 0.06], [1, 0]] : [[0, 1], [0.13, 0.95], [0.22, 0.42], [0.48, 0.13], [1, 0]];
    for (const [offset, alpha] of stops) gradient.addColorStop(offset, `rgba(${rgb},${alpha})`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, 64, 64);
    return canvas;
  }

  const TWINKLE = [
    { opacity: 0, easing: "cubic-bezier(0.42, 0, 0.58, 1)" },
    { opacity: 1, offset: 0.38, easing: "cubic-bezier(0.42, 0, 0.58, 1)" },
    { opacity: 0 },
  ];
  // The sparks of the hairline strike faster.
  const IGNITE = [
    { opacity: 0, easing: "cubic-bezier(0.3, 0, 0.3, 1)" },
    { opacity: 1, offset: 0.12, easing: "cubic-bezier(0.45, 0, 0.55, 1)" },
    { opacity: 0 },
  ];
  const TRACE = '<span class="ci-line"><i class="ci-grey"></i><span class="ci-colour"><i class="ci-glow"></i><i class="ci-hue"></i></span></span>'
    + '<span class="ci-spark is-left"><i></i></span><span class="ci-spark is-right"><i></i></span>';
  const ORBITS = ["is-first", "is-second", "is-third"]
    .map(name => `<span class="ci-orb ${name}"><span class="ci-track"></span><span class="ci-ox"><span class="ci-oy"><i></i></span></span></span>`).join("");

  // ── Shared: one frame loop for every visible empty chat, the theme and the motion setting. ──
  const instances = new Set();
  let frame = 0;
  function loop(now) {
    frame = 0;
    if (document.visibilityState === "hidden") return;
    let running = false;
    for (const instance of instances) if (instance.step(now)) running = true;
    if (running) frame = requestAnimationFrame(loop);
  }
  function wake() {
    if (!frame && instances.size && document.visibilityState !== "hidden") frame = requestAnimationFrame(loop);
  }
  document.addEventListener("visibilitychange", wake);
  let themeWatch = null;
  function watch() {
    if (themeWatch || typeof MutationObserver !== "function") return;
    themeWatch = new MutationObserver(() => { for (const instance of instances) instance.restyle(); });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  function unwatch() {
    if (instances.size) return;
    themeWatch?.disconnect();
    themeWatch = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }
  reducedMotion?.addEventListener?.("change", () => { for (const instance of instances) instance.motionChanged(); });

  function create(initialText = "") {
    const element = document.createElement("div");
    element.className = "chat-empty chat-inspiration";
    const canvas = document.createElement("canvas");
    canvas.className = "ci-dust";
    canvas.setAttribute("aria-hidden", "true");
    const tile = document.createElement("span");
    tile.className = "chat-empty-icon";
    tile.setAttribute("aria-hidden", "true");
    const icon = document.createElement("span");
    icon.className = "chat-icon";
    tile.append(icon);
    const heading = document.createElement("h2");
    element.append(canvas, tile, heading);

    // idle (not seen yet) → entrance → loop; still with "reduce motion"; dead.
    let phase = "idle";
    let text = null, words = [], letters = [], trace = null, pool = [], orbits = null;
    let inView = false, interrupted = false, entranceUntil = 0;
    const timers = new Set();
    let glintsFrom = Infinity, glintsDone = -Infinity, glintTick = -1e9, headingBox = "";
    const dust = { context: null, width: 0, height: 0, dpr: 1, zones: [], center: { x: 0, y: 0 }, source: { x: 0, y: 0 },
      reach: 0, grain: 1, sprites: [], model: [], light: false, last: -1e9, revealAt: Infinity };

    const later = (ms, run) => {
      const id = setTimeout(() => { timers.delete(id); if (phase !== "dead") run(); }, ms);
      timers.add(id);
    };
    const clearTimers = () => { for (const id of timers) clearTimeout(id); timers.clear(); };

    // ── The sentence: words of letters, the hairline and the spans the glints reuse. ──
    function build(value) {
      heading.textContent = "";
      heading.setAttribute("aria-label", value);
      words = value.split(" ").map((word, index) => {
        if (index) heading.append(" ");
        const span = document.createElement("span");
        span.className = "ci-w";
        span.style.setProperty("--ci-i", String(index));
        span.setAttribute("aria-hidden", "true");
        for (const part of graphemes(word)) {
          const letter = document.createElement("span");
          letter.className = "ci-l";
          letter.textContent = part;
          span.append(letter);
        }
        heading.append(span);
        return span;
      });
      letters = [...heading.querySelectorAll(".ci-l")].filter(span => /[\p{L}\p{N}]/u.test(span.textContent));
      trace = document.createElement("span");
      trace.className = "ci-trace";
      trace.setAttribute("aria-hidden", "true");
      trace.innerHTML = TRACE;
      // The entrance needs up to ten glints at once, the loop four: none is added later.
      pool = Array.from({ length: 10 }, () => ({ span: glintSpan(), animation: null }));
      heading.append(trace, ...pool.map(slot => slot.span));
      headingBox = "";
    }
    function glintSpan() {
      const span = document.createElement("span");
      span.className = "ci-glint";
      span.setAttribute("aria-hidden", "true");
      return span;
    }
    // Layout position of a letter in the sentence, without the transforms of the entrance.
    function where(span) {
      let x = span.offsetLeft, y = span.offsetTop, parent = span.offsetParent;
      while (parent && parent !== heading) { x += parent.offsetLeft; y += parent.offsetTop; parent = parent.offsetParent; }
      return [x, y, span.offsetHeight];
    }
    const pick = k => letters[Math.floor(hash(k * 13 + 7) * letters.length)];
    // A coloured copy of a letter, on the same box and baseline, fades in and out over it:
    // the sentence itself is never repainted.
    function glint(letter, colour, kind, age = 0) {
      if (!letter) return;
      let slot = pool.find(item => !item.animation);
      if (!slot) {
        slot = { span: glintSpan(), animation: null };
        heading.append(slot.span);
        pool.push(slot);
      }
      const [x, y, height] = where(letter);
      const { span } = slot;
      span.dataset.ch = letter.textContent;
      span.style.left = `${x}px`;
      span.style.top = `${y}px`;
      span.style.height = span.style.lineHeight = `${height}px`;
      span.style.setProperty("--ci-col", colour);
      if (kind === "still") {
        span.style.opacity = "0.9";
        slot.animation = "still";
        return;
      }
      const ignite = kind === "ignite";
      const animation = span.animate(ignite ? IGNITE : TWINKLE, { duration: (ignite ? IGNITE_LIFE : GLINT_LIFE) * 1000, delay: -age * 1000 });
      slot.animation = animation;
      animation.onfinish = animation.oncancel = () => { if (slot.animation === animation) slot.animation = null; };
    }
    function clearGlints() {
      for (const slot of pool) {
        const animation = slot.animation;
        slot.animation = null;
        if (animation && animation !== "still") animation.cancel();
        // Back to the corner: a copy left where a letter of a larger sentence was
        // would widen the transcript of a smaller one (a horizontal scrollbar).
        slot.span.style.opacity = slot.span.style.left = slot.span.style.top = "";
      }
    }
    // From glintsFrom on, every slot of the clock one letter glints. The copies of a
    // slot already in progress start at their own point of the fade.
    function glints(t) {
      if (t < glintsFrom || !letters.length) return;
      const now = Math.floor(t / GLINT_SLOT);
      for (let k = Math.max(glintsDone + 1, now - Math.ceil(GLINT_LIFE / GLINT_SLOT)); k <= now; k++) {
        const age = t - k * GLINT_SLOT;
        if (age < GLINT_LIFE && k * GLINT_SLOT >= glintsFrom) glint(pick(k), colourOf(k), "twinkle", age);
      }
      glintsDone = now;
    }
    // A reflowed sentence moves its letters: the glints alight are placed again.
    function replaceGlints() {
      clearGlints();
      if (phase === "still") stillGlints();
      else glintsDone = Math.floor(clock() / GLINT_SLOT) - Math.ceil(GLINT_LIFE / GLINT_SLOT) - 1;
    }
    function stillGlints() { for (const k of [3, 8, 17]) glint(pick(k), colourOf(k), "still"); }
    // The two sparks of the hairline light a few letters as they pass under them, from the
    // centre outwards (azure and teal on the left, pink and indigo on the right): one letter
    // in six, from four to six.
    function ignite(traceAt) {
      const half = trace.offsetWidth / 2 || 1, centre = trace.offsetLeft + half;
      const candidates = letters.map(span => {
        const dx = (where(span)[0] + span.offsetWidth / 2 - centre) / half;
        return { span, side: dx < 0 ? 0 : 1, p: Math.abs(dx) };
      }).filter(letter => letter.p < 0.97);
      const colours = [["var(--ci-c2)", "var(--ci-c3)"], ["var(--ci-c4)", "var(--ci-c1)"]], used = new Set(), count = [0, 0];
      const n = Math.max(4, Math.min(6, Math.round(candidates.length / 6)));
      for (let j = 0; j < n; j++) {
        const p = (j + 0.6) / n * 0.92, side = 1 - j % 2;
        let best = null;
        for (const letter of candidates) {
          if (letter.side !== side || used.has(letter) || Math.abs(letter.p - p) >= 0.12) continue;
          if (!best || Math.abs(letter.p - p) < Math.abs(best.p - p)) best = letter;
        }
        if (!best) continue;
        used.add(best);
        const colour = colours[side][count[side]++ % 2];
        // Lit a moment before the spark passes: the quick attack peaks right under it.
        later(Math.max(0, Math.round(traceAt + TRACE_DRAW * timeAt(best.p, PEN) - 190)), () => glint(best.span, colour, "ignite"));
      }
    }

    // ── The orbits: copies behind and in front of the tile; their phase follows the clock. ──
    function addOrbits(opening) {
      if (orbits) {
        for (const group of orbits) group.classList.remove("is-opening");
        return;
      }
      const t0 = `${(-clock()).toFixed(3)}s`;
      orbits = ["is-back", "is-front"].map(side => {
        const group = document.createElement("span");
        group.className = `ci-orbs ${side}${opening ? " is-opening" : ""}`;
        group.style.setProperty("--ci-t0", t0);
        group.innerHTML = ORBITS;
        return group;
      });
      tile.prepend(...orbits);
      if (opening) later(ORBITS_OPEN + 50, () => { for (const group of orbits || []) group.classList.remove("is-opening"); });
    }

    // ── The dust: a pure function of the clock, so a rebuilt canvas continues. ──
    // A little sparser than a starfield, one brighter speck every 2.4 s, a calm area around the
    // sentence and the orbits; on arrival it appears from the middle of the hairline outwards.
    function measure() {
      if (phase !== "loop" && phase !== "still") return;
      const box = canvas.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return;
      const width = box.width, height = box.height;
      dust.width = width;
      dust.height = height;
      dust.dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dust.dpr);
      canvas.height = Math.round(height * dust.dpr);
      dust.context = canvas.getContext("2d");
      const sentence = heading.getBoundingClientRect(), mark = tile.getBoundingClientRect(), state = element.getBoundingClientRect();
      const tx = mark.left + mark.width / 2 - box.left, ty = mark.top + mark.height / 2 - box.top;
      // The tile and the sentence grow with the panel (CSS): the calm areas and the
      // specks with them, so that the whole scene keeps its proportions.
      const scale = Math.max(1, (parseFloat(getComputedStyle(tile).fontSize) || 16) / (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));
      dust.grain = scale;
      dust.zones = [
        { l: sentence.left - box.left - 4 * scale, t: sentence.top - box.top - 4 * scale, r: sentence.right - box.left + 4 * scale, b: sentence.bottom - box.top + 4 * scale, soft: 22 * scale },
        { l: tx - 68 * scale, r: tx + 68 * scale, t: ty - 36 * scale, b: ty + 36 * scale, soft: 20 * scale },
      ];
      dust.center = { x: state.left + state.width / 2 - box.left, y: state.top + state.height / 2 - box.top };
      dust.source = { x: sentence.left + sentence.width / 2 - box.left, y: sentence.bottom + 7 * scale - box.top };
      dust.reach = Math.max(...[[0, 0], [width, 0], [0, height], [width, height]]
        .map(([x, y]) => Math.hypot(x - dust.source.x, y - dust.source.y))) + REVEAL_SOFT;
      // The theme's colours, resolved on the canvas itself: no probe node enters the transcript.
      const palette = ["--ci-p1", "--ci-p2", "--ci-p3", "--ci-p4"].map(name => {
        canvas.style.color = `var(${name})`;
        return rgbOf(getComputedStyle(canvas).color);
      });
      canvas.style.color = "";
      dust.light = (document.documentElement.getAttribute("data-theme") || getComputedStyle(element).colorScheme) === "light";
      dust.sprites = palette.map(rgb => sprite(rgb, dust.light));
      const r = random(7), count = Math.max(30, Math.min(84, Math.round(width * height / 3000)));
      dust.model = Array.from({ length: count }, (_, i) => ({ x: r() * width, y: r() * height, vx: (r() - 0.5) * 7, vy: -2 - r() * 6,
        ax: 5 + r() * 16, ay: 3 + r() * 10, wx: 0.12 + r() * 0.3, wy: 0.1 + r() * 0.26, px: r() * TAU, py: r() * TAU,
        rad: 0.6 + r() ** 2 * 1.6, c: i % 4, tw: 0.5 + r() * 1.3, tp: r() * TAU, a: 0.4 + r() * 0.6 }));
      draw(phase === "still" ? STILL_TIME : clock());
    }
    // Out of view (a parked pane, another section) the canvas keeps no pixels.
    function release() {
      dust.context = null;
      if (canvas.width || canvas.height) canvas.width = canvas.height = 0;
    }
    const edge = (x, y, m = 26) => smooth(Math.min(x, dust.width - x, y, dust.height - y) / m);
    function clearance(x, y) {
      let f = 1;
      for (const z of dust.zones) {
        const dx = Math.max(z.l - x, 0, x - z.r), dy = Math.max(z.t - y, 0, y - z.b);
        f = Math.min(f, smooth(Math.hypot(dx, dy) / z.soft));
      }
      return f;
    }
    function draw(t) {
      const context = dust.context;
      if (!context) return;
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.globalAlpha = 1;
      context.globalCompositeOperation = "source-over";
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (t < dust.revealAt) return;
      context.setTransform(dust.dpr, 0, 0, dust.dpr, 0, 0);
      const { width, height, model } = dust, frozen = phase === "still";
      let radius = (t - dust.revealAt) / REVEAL_TIME * dust.reach;
      if (!(radius < dust.reach)) radius = Infinity;
      if (!dust.light) context.globalCompositeOperation = "lighter";
      const slot = Math.floor(t / STAR_EVERY), burstAt = (t - slot * STAR_EVERY) / 0.9, star = Math.floor(hash(slot) * model.length);
      for (let i = 0; i < model.length; i++) {
        const p = model[i];
        const x = wrap(p.x + p.vx * t + p.ax * Math.sin(p.wx * t + p.px), width + 24) - 12;
        const y = wrap(p.y + p.vy * t + p.ay * Math.sin(p.wy * t + p.py), height + 24) - 12;
        // Brighter around the empty state, dimmer towards the edges: the dust frames the sentence.
        const focus = 1 - 0.6 * smooth(Math.hypot((x - dust.center.x) / (width * 0.5), (y - dust.center.y) / (height * 0.5)) - 0.15);
        let seen = edge(x, y) * clearance(x, y) * focus;
        if (radius !== Infinity) seen *= smooth((radius - Math.hypot(x - dust.source.x, y - dust.source.y)) / REVEAL_SOFT);
        if (seen < 0.02) continue;
        const burst = !frozen && i === star && burstAt < 1 ? Math.sin(Math.PI * burstAt) : 0;
        const alpha = seen * (p.a * (0.5 + 0.5 * Math.sin(p.tw * t + p.tp)) + 0.7 * burst);
        if (alpha < 0.02) continue;
        // On white the specks glow less: slightly larger ones keep the same presence.
        const size = p.rad * (1 + burst) * (dust.light ? 8.6 : 7.2) * dust.grain;
        context.globalAlpha = Math.min(1, alpha);
        context.drawImage(dust.sprites[p.c], x - size / 2, y - size / 2, size, size);
      }
      context.globalAlpha = 1;
      context.globalCompositeOperation = "source-over";
    }

    // ── Phases ──
    function start() {
      phase = "entrance";
      interrupted = false;
      const t0 = clock();
      const settled = WORD_DELAY + (words.length - 1) * WORD_STEP + WORD_RISE;
      const traceAt = settled - TRACE_LEAD;
      // The dust starts when the hairline is half drawn, the orbits right after it.
      const loopAt = traceAt + Math.round(TRACE_DRAW * timeAt(0.45, PEN));
      entranceUntil = t0 + Math.max(traceAt + TRACE_COLOUR, loopAt + ORBITS_AFTER + ORBITS_OPEN) / 1000 + 0.1;
      element.classList.remove("is-waiting");
      element.classList.add("is-entering");
      later(settled + 60, () => element.classList.remove("is-entering"));
      later(traceAt, () => trace.classList.add("is-drawing"));
      later(traceAt + TRACE_COLOUR + 60, settleTrace);
      ignite(traceAt);
      glintsFrom = t0 + (traceAt + TRACE_DRAW) / 1000;
      glintsDone = -Infinity;
      dust.revealAt = t0 + loopAt / 1000;
      later(loopAt, enterLoop);
      later(loopAt + ORBITS_AFTER, () => addOrbits(true));
    }
    function settleTrace() {
      trace.classList.remove("is-drawing");
      trace.classList.add("is-drawn");
    }
    function enterLoop() {
      phase = "loop";
      element.classList.add("is-looping");
      element.classList.toggle("is-paused", !inView);
      measure();
      wake();
    }
    // Straight to the loop: after an entrance interrupted out of view, a new sentence
    // during it, or motion allowed again.
    function finishEntrance() {
      clearTimers();
      clearGlints();
      interrupted = false;
      entranceUntil = 0;
      element.classList.remove("is-waiting", "is-entering", "is-still");
      settleTrace();
      dust.revealAt = -Infinity;
      glintsFrom = clock();
      glintsDone = -Infinity;
      addOrbits(false);
      enterLoop();
    }
    function still() {
      clearTimers();
      clearGlints();
      phase = "still";
      interrupted = false;
      element.classList.remove("is-waiting", "is-entering", "is-looping", "is-paused");
      element.classList.add("is-still");
      settleTrace();
      addOrbits(false);
      stillGlints();
      dust.revealAt = -Infinity;
      measure();
    }

    const visibility = new IntersectionObserver(entries => {
      if (phase === "dead") return;
      inView = entries[entries.length - 1].isIntersecting;
      if (phase === "loop") element.classList.toggle("is-paused", !inView);
      if (!inView) {
        // Hidden or detached, the CSS of the entrance is cancelled: it must not replay.
        if (phase === "entrance" || clock() < entranceUntil) interrupted = true;
        release();
        return;
      }
      if (phase === "idle") { if (reduced()) still(); else start(); }
      else if (interrupted && phase !== "still") finishEntrance();
      else if (phase === "loop") { measure(); wake(); }
      else if (phase === "still") measure();
    });
    const resize = new ResizeObserver(() => {
      if (phase === "dead") return;
      measure();
      // Its letters move with a new width, or with a new size of the sentence (it
      // follows the panel), even when a wrapped sentence keeps the same width.
      const box = `${heading.offsetWidth}x${heading.offsetHeight}`;
      if (box !== headingBox) {
        const first = !headingBox;
        headingBox = box;
        if (!first && phase !== "idle") replaceGlints();
      }
    });

    const api = {
      element,
      get text() { return text; },
      get pixels() { return canvas.width * canvas.height; },
      // A new language: the same state with the translated sentence, without a new entrance.
      setText(value) {
        value = String(value ?? "");
        if (value === text || phase === "dead") return;
        text = value;
        clearGlints();
        build(value);
        if (phase === "entrance") finishEntrance();
        else if (phase === "loop") {
          settleTrace();
          glintsFrom = clock();
          glintsDone = -Infinity;
          measure();
        } else if (phase === "still") {
          settleTrace();
          stillGlints();
          measure();
        }
      },
      // Called when the chat is shown again: an entrance cut short out of view ends at once,
      // before the first frame, instead of starting over.
      sync() {
        if (phase === "dead") return;
        if (interrupted && phase !== "still" && phase !== "idle" && element.isConnected) finishEntrance();
      },
      step(now) {
        if (phase !== "loop" || !inView || !element.isConnected) return false;
        if (now - dust.last >= DUST_FRAME - 4) {
          dust.last = now;
          if (dust.dpr !== Math.min(2, window.devicePixelRatio || 1)) measure();
          else draw(clock());
        }
        if (now - glintTick >= GLINT_TICK - 4) {
          glintTick = now;
          glints(clock());
        }
        return true;
      },
      restyle() { if (phase === "loop" || phase === "still") measure(); },
      motionChanged() {
        if (phase === "dead") return;
        if (phase === "idle") { element.classList.toggle("is-waiting", !reduced()); return; }
        if (reduced()) { if (phase !== "still") still(); }
        else if (phase === "still") finishEntrance();
      },
      destroy() {
        if (phase === "dead") return;
        phase = "dead";
        clearTimers();
        clearGlints();
        visibility.disconnect();
        resize.disconnect();
        instances.delete(api);
        unwatch();
        dust.context = null;
        dust.sprites = [];
        dust.model = [];
        canvas.width = canvas.height = 0;
        element.remove();
      },
    };

    api.setText(initialText);
    if (!reduced()) element.classList.add("is-waiting");
    instances.add(api);
    watch();
    visibility.observe(element);
    resize.observe(canvas);
    resize.observe(heading);
    return api;
  }

  // stats(): the empty states alive (parked panes included), whether their frame
  // loop is scheduled and the canvas pixels they hold. A chat's first message
  // removes its own state; with no empty chat left all three are zero.
  window.YAAMChatInspiration = Object.freeze({ create, stats: () => ({ live: instances.size, frame: frame !== 0,
    pixels: [...instances].reduce((sum, instance) => sum + instance.pixels, 0) }) });
})();
