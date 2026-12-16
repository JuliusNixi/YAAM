// The indicator of a running answer: first «Thinking...», then light-hearted
// phrases that take turns every five seconds, in random order and without
// repeats until all of them have been shown. Each new phrase rises gently
// while the previous one fades away, then a light in YAAM's colours crosses
// it once, slowly. Right after the phrase, the time the answer has been
// running: seconds, then minutes, hours and days.
//
// It costs little. One timer serves every indicator of the window and is
// armed only for the indicators in sight: nothing runs while the window is
// hidden, the answer is out of view (another chat or section, scrolled away)
// or the model waits for an approval or an answer. It wakes once a second, to
// write the time in one attribute, and changes the phrase every five seconds.
// Only opacity and transform animate, on the compositor, for about 3.5 s in
// every 5 s; the rest of the time only the spinner turns. A change never
// inserts or removes nodes: two fixed slots take turns through attributes and
// the time is an attribute too, so the observers of the transcript (reading
// position, search, previews) are not woken.
//
// Screen readers hear «Thinking...» once: the phrases and the time are
// generated content of aria-hidden elements, so the text of the indicator and
// its live region stay the same. With "reduce motion" the phrase changes in
// place and the time does not glide.
//
// The sequence belongs to the answer, not to its element: when the transcript
// is rebuilt (a new tool call, another language) the new indicator shows the
// same phrase and time, and an animation in progress continues from where it
// was.
(function () {
  "use strict";

  // Group chat_thinking of the catalogs, in the same order (scripts/i18n-audit.js).
  const thinkingPhraseKeys = [
    "Warming up the neurons…",
    "Racking my brain…",
    "Connecting the dots…",
    "Thinking really, really hard…",
    "Tuning the synapses…",
    "Weighing the pros and cons…",
    "Overthinking, as usual…",
    "Channeling my inner philosopher…",
    "Letting the answer simmer…",
    "Turning coffee into answers…",
    "Adding a pinch of genius…",
    "Dusting off the encyclopedia…",
    "Assembling it without the manual…",
    "Polishing the answer…",
    "Screwing in the idea light bulb…",
    "Consulting the rubber duck…",
    "Counting tokens on my fingers…",
    "Asking the silicon nicely…",
    "Waking up the server hamsters…",
    "Counting to ten before replying…",
    "Herding stray ideas…",
    "Doing the math (twice)…",
    "Almost there… probably…",
    "Consulting the stars and the docs…",
    "Doing some mental gymnastics…",
  ];
  // The first phrase of every sequence: the label of the indicator.
  const FIRST = -1;

  // Timeline of a phrase, in ms from its change: the previous phrase leaves,
  // the new one arrives, then the light crosses it slowly and is gone about
  // 1.5 s before the next change, at PERIOD. A timer can fire a few ms early:
  // that close, a phrase or a second is due.
  const PERIOD = 5000, EARLY = 30, SECOND = 1000;
  const LEAVE = 260, ARRIVE_DELAY = 130, ARRIVE = 560;
  const SWEEP_DELAY = ARRIVE_DELAY + ARRIVE, SWEEP = 2800;
  const LEAVE_EASING = "cubic-bezier(0.4, 0, 1, 1)";
  const ARRIVE_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";
  // Gentle at both ends, steady over the middle of the phrase.
  const SWEEP_EASING = "cubic-bezier(0.37, 0, 0.63, 1)";
  const LEAVE_FRAMES = [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-0.4em)" }];
  const ARRIVE_FRAMES = [{ opacity: 0, transform: "translateY(0.4em)" }, { opacity: 1, transform: "none" }];
  // The window of the light and the coloured copy inside it move in opposite
  // directions, so the copy stays on the text (app.css: .chat-thinking-shine).
  // They cover only the stretch where the light touches the letters: its band
  // (32-68 % of the window) enters at -68 % and has left at +68 %, so the
  // whole sweep is spent on the text.
  const LIGHT_FRAMES = [{ transform: "translateX(-70%)" }, { transform: "translateX(70%)" }];
  const COPY_FRAMES = [{ transform: "translateX(70%)" }, { transform: "translateX(-70%)" }];

  const reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => Boolean(reducedMotion?.matches);

  // One sequence per answer: the message of the run, kept while it exists.
  // started: when the answer began, on the clock of Date.now().
  const sequences = new WeakMap();
  const sequence = () => ({ index: FIRST, since: performance.now(), started: Date.now() });
  function sequenceFor(key) {
    if (!key || typeof key !== "object") return sequence();
    let found = sequences.get(key);
    if (!found) sequences.set(key, found = sequence());
    return found;
  }

  // Random order without repeats, shared by every answer, so two indicators
  // in sight rarely show the same phrase. An answer never gets the phrase it
  // has just shown, not even across two rounds.
  let bag = [];
  function shuffled() {
    const order = thinkingPhraseKeys.map((_, index) => index);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  }
  function draw(previous) {
    let at = bag.findLastIndex(index => index !== previous);
    if (at < 0) {
      bag = shuffled();
      at = bag.findLastIndex(index => index !== previous);
    }
    return bag.splice(at, 1)[0];
  }

  // The time since the answer began: «12s», «1m 05s», «1h 02m 03s», «1d 02h
  // 03m 04s». The units are in the catalogs (group chat_timeline). After the
  // first unit each one has two digits, so the time widens only when a unit
  // is added.
  function elapsedText(t, milliseconds) {
    const total = Math.floor(Math.max(0, milliseconds) / SECOND);
    const days = Math.floor(total / 86400), hours = Math.floor(total / 3600) % 24;
    const minutes = Math.floor(total / 60) % 60, seconds = total % 60;
    const two = value => String(value).padStart(2, "0");
    if (days) return t("{days}d {hours}h {minutes}m {seconds}s", { days, hours: two(hours), minutes: two(minutes), seconds: two(seconds) });
    if (hours) return t("{hours}h {minutes}m {seconds}s", { hours, minutes: two(minutes), seconds: two(seconds) });
    if (minutes) return t("{minutes}m {seconds}s", { minutes, seconds: two(seconds) });
    return t("{seconds}s", { seconds });
  }

  // Indicators by weak reference: a removed one can be collected (the
  // observer does not keep it), while a parked chat that comes back finds
  // its own again. The state of each indicator lives as long as it does.
  const indicators = new Set();
  const states = new WeakMap();
  function* live() {
    for (const reference of indicators) {
      const indicator = reference.deref();
      const state = indicator && states.get(indicator);
      if (state) yield [indicator, state];
      else indicators.delete(reference);
    }
  }
  const running = (indicator, state) => state.visible && !state.waiting && indicator.isConnected;

  // An indicator is built before it enters the transcript: the first report
  // of the observer, once it is laid out, arms the timer for it.
  let observer = null;
  function visibility() {
    if (!observer && typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(records => {
        let known = false;
        for (const record of records) {
          const state = states.get(record.target);
          if (!state) continue;
          known = true;
          if (state.visible === record.isIntersecting) continue;
          state.visible = record.isIntersecting;
          // Back in sight: the phrase and the time of its answer, if they
          // changed meanwhile.
          if (state.visible) {
            show(state);
            count(state);
          }
        }
        if (known) arm();
      });
    }
    return observer;
  }

  // One timer, at the next change of an indicator in sight (a second of its
  // time or its phrase); none otherwise.
  let timer = 0;
  function arm() {
    let delay = Infinity;
    if (!document.hidden) {
      const now = performance.now(), wall = Date.now();
      for (const [indicator, state] of live()) {
        if (!running(indicator, state)) continue;
        const { since, started } = state.sequence;
        delay = Math.min(delay, since + PERIOD - now, SECOND - Math.max(0, wall - started + EARLY) % SECOND);
      }
    }
    clearTimeout(timer);
    timer = delay === Infinity ? 0 : setTimeout(tick, Math.max(0, delay));
  }

  function tick() {
    timer = 0;
    const now = performance.now(), wall = Date.now(), changed = new Set();
    for (const [indicator, state] of live()) {
      const current = state.sequence;
      if (!running(indicator, state) || changed.has(current) || now < current.since + PERIOD - EARLY) continue;
      current.index = draw(current.index);
      current.since = now;
      changed.add(current);
    }
    for (const [indicator, state] of live()) {
      if (changed.has(state.sequence)) show(state);
      if (running(indicator, state)) count(state, wall);
    }
    arm();
  }

  function play(element, keyframes, options, elapsed) {
    if (typeof element.animate !== "function") return null;
    const animation = element.animate(keyframes, options);
    if (elapsed > 0) animation.currentTime = elapsed;
    return animation;
  }

  // The time stays at the end of the phrase. When the phrases take another
  // width it glides there by transform instead of jumping: at once towards a
  // longer phrase, after the previous one has faded towards a shorter one.
  function follow(state, glide, change) {
    const { counter } = state;
    if (!glide || state.waiting) return change();
    // Where the time is on screen (a glide may be under way) and in the layout.
    const seen = counter.getBoundingClientRect().left, placed = counter.offsetLeft;
    change();
    if (counter.offsetLeft === placed) return;
    // A glide still in progress continues from where it was.
    for (const animation of counter.getAnimations?.() || []) animation.cancel();
    const shift = seen - counter.getBoundingClientRect().left;
    if (Math.abs(shift) >= 0.5) play(counter, [{ transform: `translateX(${shift}px)` }, { transform: "none" }], { duration: ARRIVE, easing: ARRIVE_EASING });
  }

  // Shows the phrase of the sequence: a new phrase takes the other slot.
  // The previous phrase keeps its place while it fades away, then leaves it
  // (hidden), so the time follows the current phrase. An indicator rebuilt
  // meanwhile starts where the animation had arrived.
  function show(state, { leave = true } = {}) {
    const { sequence: current, slots } = state;
    if (state.index === current.index && state.since === current.since) return;
    const leaving = state.index === undefined ? null : slots[state.current];
    if (leaving) state.current = 1 - state.current;
    const arriving = slots[state.current];
    state.index = current.index;
    state.since = current.since;
    for (const slot of slots) for (const part of [slot.phrase, slot.light, slot.copy]) {
      for (const animation of part.getAnimations?.() || []) animation.cancel();
    }
    const animate = state.visible && !reduced();
    const elapsed = performance.now() - current.since;
    const fading = Boolean(leaving && leave && animate && elapsed < LEAVE);
    follow(state, fading, () => {
      arriving.phrase.dataset.text = arriving.copy.dataset.text =
        state.t(current.index === FIRST ? "Thinking..." : thinkingPhraseKeys[current.index]);
      arriving.phrase.hidden = false;
      arriving.phrase.classList.add("is-current");
      if (!leaving) return;
      leaving.phrase.classList.remove("is-current");
      leaving.phrase.hidden = !fading;
    });
    if (!animate) return;
    if (fading) {
      play(leaving.phrase, LEAVE_FRAMES, { duration: LEAVE, easing: LEAVE_EASING }, elapsed)?.finished.then(() => {
        if (leaving.phrase.classList.contains("is-current")) return;
        follow(state, state.visible && !reduced(), () => { leaving.phrase.hidden = true; });
      }, () => {});
    }
    if (elapsed < ARRIVE_DELAY + ARRIVE) {
      play(arriving.phrase, ARRIVE_FRAMES, { duration: ARRIVE, delay: ARRIVE_DELAY, easing: ARRIVE_EASING, fill: "backwards" }, elapsed);
    }
    if (elapsed < SWEEP_DELAY + SWEEP) {
      const sweep = { duration: SWEEP, delay: SWEEP_DELAY, easing: SWEEP_EASING };
      play(arriving.light, LIGHT_FRAMES, sweep, elapsed);
      play(arriving.copy, COPY_FRAMES, sweep, elapsed);
    }
  }

  // Writes the time of the answer, only when its text changes.
  function count(state, wall = Date.now()) {
    const text = elapsedText(state.t, wall - state.sequence.started + EARLY);
    if (text !== state.elapsed) state.time.dataset.elapsed = state.elapsed = text;
    fit(state);
  }

  // The time is drawn in a box of its own size, laid out on its own
  // (app.css: .chat-thinking-elapsed-time.is-fitted): a new second lays out
  // that box alone, not the transcript, however long. Digits have one width,
  // so the box is measured again only when the time takes another shape (one
  // more digit, another unit) and the indicator is drawn.
  function fit(state) {
    const { time } = state, shape = state.elapsed.replace(/\d/g, "0");
    if (shape === state.shape) return;
    time.classList.remove("is-fitted");
    const width = time.isConnected ? time.getBoundingClientRect().width : 0;
    if (!width) return;
    time.style.setProperty("--chat-thinking-elapsed-width", `${(width + 1) / parseFloat(getComputedStyle(time).fontSize)}em`);
    time.classList.add("is-fitted");
    state.shape = shape;
  }

  // Adds the phrases and the time to an indicator built by chat.js (spinner
  // and label). key: the answer the sequence belongs to; t: the translation
  // function; started: when the answer began (ms of Date.now()), if known.
  // Without it the time counts from the first indicator of the answer.
  function attach(indicator, { key, t, started } = {}) {
    if (!indicator || states.has(indicator) || typeof t !== "function" || typeof WeakRef !== "function") return indicator;
    const doc = indicator.ownerDocument;
    const layer = doc.createElement("span");
    layer.className = "chat-thinking-phrases";
    layer.setAttribute("aria-hidden", "true");
    const slots = [0, 1].map(() => {
      const phrase = doc.createElement("span"), light = doc.createElement("span"), copy = doc.createElement("span");
      phrase.className = "chat-thinking-phrase";
      phrase.hidden = true;
      light.className = "chat-thinking-shine";
      copy.className = "chat-thinking-shine-text";
      light.append(copy);
      phrase.append(light);
      layer.append(phrase);
      return { phrase, light, copy };
    });
    const counter = doc.createElement("span"), time = doc.createElement("span");
    counter.className = "chat-thinking-elapsed";
    counter.setAttribute("aria-hidden", "true");
    time.className = "chat-thinking-elapsed-time";
    counter.append(time);
    indicator.classList.add("has-phrases");
    indicator.append(layer, counter);
    const answer = sequenceFor(key);
    if (Number.isFinite(started)) answer.started = Math.min(started, Date.now());
    const state = { sequence: answer, t, slots, counter, time, elapsed: "", shape: "", current: 0, index: undefined, since: 0,
      visible: true, waiting: false };
    states.set(indicator, state);
    indicators.add(new WeakRef(indicator));
    show(state);
    count(state);
    const watching = visibility();
    if (watching) watching.observe(indicator);
    else setTimeout(arm);
    return indicator;
  }

  // While the model waits for an approval or an answer, the label says so and
  // the phrases and the time stop. When it resumes, «Thinking...» comes first
  // again, with the time of the whole answer.
  function wait(indicator, waiting) {
    const state = indicator && states.get(indicator);
    if (!state || state.waiting === Boolean(waiting)) return;
    state.waiting = Boolean(waiting);
    if (!state.waiting) {
      Object.assign(state.sequence, { index: FIRST, since: performance.now() });
      for (const [, other] of live()) if (other.sequence === state.sequence) {
        show(other, { leave: false });
        count(other);
      }
    }
    arm();
  }

  // Back from a hidden window the time is current at once.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) for (const [indicator, state] of live()) if (running(indicator, state)) count(state);
    arm();
  });
  // armed(): whether the timer is set, for the checks of its cost.
  window.YAAMChatThinking = Object.freeze({ attach, wait, armed: () => timer !== 0, period: PERIOD,
    keys: Object.freeze([...thinkingPhraseKeys]) });
})();
