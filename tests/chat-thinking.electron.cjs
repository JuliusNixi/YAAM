/* The indicator of a running answer in a separate, real YAAM instance: real
 * main, preload, renderer, storage, run pool and Python engine. A synthetic
 * Claude peer keeps the answer running until the test releases it. HOME,
 * profile and project are temporary: no account, network or running YAAM is
 * touched.
 * Run: node_modules/.bin/electron tests/chat-thinking.electron.cjs
 * YAAM_THINKING_ARTIFACT_DIR keeps frames of the animation (PNG).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launch } = require('./code-editor-app.cjs');
const groups = require('../src/i18n/default-translations.json');
const repository = path.resolve(__dirname, '..');
const artifacts = process.env.YAAM_THINKING_ARTIFACT_DIR || '';
const keys = Object.keys(groups.en.chat_thinking);
const phrases = { it: Object.values(groups.it.chat_thinking), en: Object.values(groups.en.chat_thinking) };
// chat-thinking.js: a phrase every 5 s; its light starts 690 ms after the
// change and crosses the letters slowly, in 2.8 s. The time after the phrase
// changes every second, a little early (30 ms), and glides in 560 ms when the
// phrase takes another width: at once towards a longer phrase, once the
// previous one has faded (260 ms) towards a shorter one.
const PERIOD = 5000, SWEEP_START = 690, SWEEP = 2800, SWEEP_END = SWEEP_START + SWEEP;
const SECOND = 1000, EARLY = 30, LEAVE = 260, GLIDE = 560;
const ELAPSED_UNITS = ['{seconds}s', '{minutes}m {seconds}s', '{hours}h {minutes}m {seconds}s', '{days}d {hours}h {minutes}m {seconds}s'];
let release = '';

// Holds every turn until the release file exists, then answers.
const peer = String.raw`
import asyncio, json, os, sys, time
from tests.fixtures.title_summary_peer import submit_sources, submit_title
sid = 'thinking-session'
release = __RELEASE__
def emit(value):
    print(json.dumps(value), flush=True)
for line in sys.stdin:
    event = json.loads(line)
    if event.get('type') == 'control_request':
        emit({'type':'control_response','response':{'request_id':event['request_id'],'subtype':'success'}})
        if event['request']['subtype'] == 'interrupt':
            emit({'type':'result','is_error':True,'result':'Interrupted by user','session_id':sid})
    elif event.get('type') == 'user':
        emit({'type':'system','subtype':'init','session_id':sid})
        if '[YAAM first message title]' in json.dumps(event):
            asyncio.run(submit_title(sys.argv, 'Frasi di attesa'))
        while not os.path.exists(release):
            time.sleep(0.05)
        asyncio.run(submit_sources(sys.argv, []))
        emit({'type':'assistant','message':{'id':'a1','content':[{'type':'text','text':'Risposta pronta.'}]}})
        emit({'type':'result','is_error':False,'result':'Risposta pronta.','session_id':sid})
`;
const driver = String.raw`
import sys
from unittest.mock import patch
from engine.permission_rpc import JSONLineProcess
from engine.chat import main
def factory(argv, cwd, timeout_ms=0, extra_env=None):
    return JSONLineProcess([sys.executable, '-u', '-c', sys.argv[1], *argv[1:]], cwd, 180000, extra_env)
with patch('engine.providers.resolve_binary', return_value='/synthetic-cli'), \
     patch('engine.permission_clis.JSONLineProcess', side_effect=factory):
    raise SystemExit(main())
`;

const harness = launch({ language: 'it', theme: 'dark', connectors: { claude: 'connected' }, beforeMain({ scratch }) {
  release = path.join(scratch, 'release-answer');
  const connectors = require('../src/shared/connectors');
  connectors.listProviderModels = async () => ({ ok: true, defaultModel: 'thinking-model',
    models: [{ id: 'thinking-model', label: 'Thinking fixture', efforts: ['high'] }], efforts: ['high'] });
  connectors.listProviderUsage = async () => ({ ok: true });
  const runner = require('../src/main/chat-run');
  Object.assign(runner, runner.createChatRunPool({
    resolvePython: async () => path.join(repository, 'engine/.venv/bin/python'),
    idleTimeoutMs: 200,
    spawn: (bin, args, options) => spawn(bin, ['-u', '-c', driver, peer.replace('__RELEASE__', JSON.stringify(release))], options),
  }));
} });
const { page, until, wait } = harness;
let failures = 0;
async function check(name, run) {
  try { await run(); console.log('PASS ' + name); }
  catch (error) { failures++; console.error('FAIL ' + name, error); }
}

// The indicator as the user and the tests see it.
const view = () => page(`(() => {
  const loader = document.querySelector('#chat-thread .chat-thinking');
  if (!loader) return null;
  const current = loader.querySelector('.chat-thinking-phrase.is-current');
  const timing = element => element.getAnimations().map(animation => {
    const { duration, delay } = animation.effect.getTiming();
    return { duration, delay };
  });
  const slots = [...loader.querySelectorAll('.chat-thinking-phrase')];
  const label = loader.querySelector('.chat-thinking-label');
  const counter = loader.querySelector('.chat-thinking-elapsed'), time = counter?.querySelector('.chat-thinking-elapsed-time');
  // The width of the time as plain text in the same font, to check its box.
  const natural = () => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;white-space:nowrap';
    const style = getComputedStyle(time);
    for (const property of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariantNumeric', 'letterSpacing']) probe.style[property] = style[property];
    probe.textContent = time.dataset.elapsed;
    document.body.append(probe);
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    return width;
  };
  return { text: loader.textContent, role: loader.getAttribute('role'),
    hidden: loader.querySelector('.chat-thinking-phrases')?.getAttribute('aria-hidden'),
    phrase: current?.dataset.text, copy: current?.querySelector('.chat-thinking-shine-text')?.dataset.text,
    current: current && { phrase: timing(current), light: timing(current.querySelector('.chat-thinking-shine')),
      copy: timing(current.querySelector('.chat-thinking-shine-text')) },
    leaving: slots.filter(slot => slot !== current).flatMap(timing),
    otherHidden: slots.filter(slot => slot !== current).every(slot => slot.hidden),
    label: { text: label.textContent, width: label.getBoundingClientRect().width, clip: getComputedStyle(label).clipPath },
    layer: getComputedStyle(loader.querySelector('.chat-thinking-phrases')).display,
    elapsed: counter && { text: time.dataset.elapsed, width: counter.getBoundingClientRect().width,
      hidden: counter.getAttribute('aria-hidden'), display: getComputedStyle(counter).display, glides: counter.getAnimations().length,
      fitted: time.classList.contains('is-fitted'), contain: getComputedStyle(time).contain,
      box: time.getBoundingClientRect().width, natural: getComputedStyle(counter).display === 'none' ? 0 : natural() },
    armed: YAAMChatThinking.armed() };
})()`);
// The motion of the light on the current phrase: its window and the coloured
// copy inside it, as keyframe offsets in % of their width.
const motion = () => page(`(() => {
  const current = document.querySelector('#chat-thread .chat-thinking .chat-thinking-phrase.is-current');
  const shift = value => Number(/translateX\\((-?[\\d.]+)%\\)/.exec(value)?.[1]);
  const effect = element => element.getAnimations().map(animation => ({ easing: animation.effect.getTiming().easing,
    shifts: animation.effect.getKeyframes().map(frame => shift(frame.transform)) }));
  return { light: effect(current.querySelector('.chat-thinking-shine')), copy: effect(current.querySelector('.chat-thinking-shine-text')) };
})()`);
// Widths of the current phrase, its text and its light while the other slot
// still holds a longer phrase (as during a change from a longer one).
const widths = longer => page(`(() => {
  const loader = document.querySelector('#chat-thread .chat-thinking');
  const current = loader.querySelector('.chat-thinking-phrase.is-current');
  const other = [...loader.querySelectorAll('.chat-thinking-phrase')].find(slot => slot !== current);
  const kept = { text: other.dataset.text, hidden: other.hidden };
  other.dataset.text = ${JSON.stringify(longer)};
  other.hidden = false;
  // The text measured outside the transcript, in the same font.
  const probe = document.createElement('span');
  probe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;white-space:nowrap';
  probe.style.font = getComputedStyle(current).font;
  probe.textContent = current.dataset.text;
  document.body.append(probe);
  const width = element => element.getBoundingClientRect().width;
  const result = { text: width(probe), phrase: width(current), light: width(current.querySelector('.chat-thinking-shine')),
    layer: width(loader.querySelector('.chat-thinking-phrases')) };
  probe.remove();
  if (kept.text === undefined) delete other.dataset.text; else other.dataset.text = kept.text;
  other.hidden = kept.hidden;
  return result;
})()`);
// Where the time stands: the space between the end of the current phrase and
// the time, against the gap of the indicator, and the width of the phrases.
const placement = (selector = '#chat-thread .chat-thinking') => page(`(() => {
  const loader = document.querySelector(${JSON.stringify(selector)});
  const current = loader.querySelector('.chat-thinking-phrase.is-current');
  const counter = loader.querySelector('.chat-thinking-elapsed');
  const box = element => element.getBoundingClientRect();
  return { space: box(counter).left - box(current).right, gap: parseFloat(getComputedStyle(loader).columnGap),
    layer: box(loader.querySelector('.chat-thinking-phrases')).width, phrase: box(current).width,
    loader: box(loader).right, counter: box(counter).right, glides: counter.getAnimations().length };
})()`);
// Changes of phrase and of the time, timed in the page: no polling delay in
// the intervals.
const changes = () => page('window.__thinking.changes.slice()');
async function nextChange(after, label, timeout = PERIOD + 3000) {
  await until(async () => (await changes()).length > after, label, timeout);
  return (await changes())[after];
}
const ticks = () => page(`window.__thinking.ticks.map(({ at, wall, text, node }) => ({ at, wall, text, live: node === document.querySelector('#chat-thread .chat-thinking') }))`);
// The time shown, in seconds: «12s», «1m 05s», «1h 02m 03s», «1g 02h 03m 04s».
const seconds = text => {
  const match = /^(?:(\d+)[dg] )?(?:(\d+)h )?(?:(\d+)m )?(\d+)s$/.exec(text || '');
  if (!match) return NaN;
  const [, days = 0, hours = 0, minutes = 0, rest] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(rest);
};
// When the run began (Date.now()), as the phase of its seconds shows it, and
// whether a time read at an instant is the one of that run: the estimate is
// within a few tenths of a second.
let startWall = 0;
const current = (text, wall) => {
  const ahead = (wall - startWall + EARLY) / SECOND - seconds(text);
  return ahead > -0.25 && ahead < 1.25;
};
// The region of the indicator, for frames of its animation.
async function capture(name, selector = '#chat-thread .chat-thinking') {
  if (!artifacts) return;
  const box = await page(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: Math.max(0, Math.floor(r.left) - 14), y: Math.max(0, Math.floor(r.top) - 10), width: 460, height: Math.ceil(r.height) + 20 }; })()`);
  fs.mkdirSync(artifacts, { recursive: true });
  // A hidden window can return an earlier frame: capture until two frames,
  // a few rendered frames apart, are the same (the indicator is held still).
  let image = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    await page('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const next = (await harness.win.webContents.capturePage(box)).toPNG();
    if (image?.equals(next)) break;
    image = next;
  }
  fs.writeFileSync(path.join(artifacts, name + '.png'), image);
}
// Frames at fixed points of the timeline: every animation of the phrases and
// of the time is held at the same time and the spinner stands still; then
// they are finished and the spinner turns again. The time glides towards a
// longer phrase from the change (its glide moves it right), towards a shorter
// one once the previous phrase has faded (LEAVE): that fade is let finish and
// the glide it starts is held from then on.
async function frames(prefix) {
  if (!artifacts) return;
  const loader = `document.querySelector('#chat-thread .chat-thinking')`;
  const counter = `${loader}.querySelector('.chat-thinking-elapsed')`;
  const longer = await page(`(() => { const glide = ${counter}.getAnimations()[0];
    return Boolean(glide) && parseFloat(glide.effect.getKeyframes()[0].transform.replace('translateX(', '')) < 0; })()`);
  for (const time of [0, 120, 260, 420, 690, 1250, 1810, 2370, 2930, 3490]) {
    await page(`(() => { for (const animation of ${loader}.getAnimations({ subtree: true })) {
      const target = animation.effect.target;
      if (target.classList.contains('chat-thinking-elapsed')) continue;
      animation.pause();
      if (!target.closest('.chat-thinking-phrases')) continue;
      const fading = target.classList.contains('chat-thinking-phrase') && !target.classList.contains('is-current');
      if (fading && ${time} >= ${LEAVE}) animation.finish();
      else animation.currentTime = ${time};
    } })()`);
    await page(`(() => { for (const animation of ${counter}.getAnimations()) {
      animation.pause(); animation.currentTime = Math.max(0, ${time} - ${longer ? 0 : LEAVE}); } })()`);
    await capture(`${prefix}-${String(time).padStart(4, '0')}`);
  }
  await page(`(() => { for (const animation of ${loader}.getAnimations({ subtree: true })) {
    if (animation.effect.target.closest('.chat-thinking-phrases, .chat-thinking-elapsed')) animation.finish(); else animation.play(); } })()`);
}
// Indicators outside the transcript, built like chat.js builds them, in a
// corner of the window: phrases chosen by the test (texts: «Thinking...»,
// then every other phrase) and an answer begun at a given time.
const probe = (texts, started) => `(() => {
  let box = document.getElementById('thinking-probes');
  if (!box) {
    box = document.createElement('div');
    box.id = 'thinking-probes';
    box.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;padding:0 12px;background:var(--color-base-100)';
    document.body.append(box);
  }
  const loader = document.createElement('div');
  loader.className = 'chat-thinking';
  loader.setAttribute('role', 'status');
  const spinner = document.createElement('span');
  spinner.className = 'chat-thinking-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'chat-thinking-label';
  label.textContent = t('Thinking...');
  loader.append(spinner, label);
  const texts = ${JSON.stringify(texts)};
  const translate = texts ? (key, vars) => key === 'Thinking...' ? texts[0] : YAAMChatThinking.keys.includes(key) ? texts[1] : t(key, vars) : t;
  YAAMChatThinking.attach(loader, { key: {}, t: translate, started: ${started} });
  box.append(loader);
  loader.id = 'thinking-probe-' + box.children.length;
  return loader.id;
})()`;

(async () => {
  await harness.start();
  const cdp = harness.win.webContents.debugger;
  cdp.attach('1.3');
  await cdp.sendCommand('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.sendCommand('Performance.getMetrics')).metrics.map(item => [item.name, item.value]));

  await check('installed catalogs of the separate instance contain the 25 phrases and the units of the time in both languages', async () => {
    for (const id of ['it', 'en']) {
      const pack = JSON.parse(fs.readFileSync(path.join(harness.home, '.YAAM/lang', id + '.json'), 'utf8'));
      assert.deepEqual(pack.translations.chat_thinking, groups[id].chat_thinking);
      for (const unit of ELAPSED_UNITS) assert.equal(pack.translations.chat_timeline[unit], groups[id].chat_timeline[unit]);
    }
    assert.equal(keys.length, 25);
    assert.equal(groups.it.chat_thinking['Warming up the neurons…'], 'Scaldo i neuroni…');
    assert.equal(groups.it.chat_timeline['{days}d {hours}h {minutes}m {seconds}s'], '{days}g {hours}h {minutes}m {seconds}s');
    assert.deepEqual(await page('YAAMChatThinking.keys'), keys);
  });

  await page(`document.getElementById('nav-chat').click();0`);
  await until(() => page(`Boolean(window.YAAMChat?.active())&&!document.getElementById('chat-model').disabled`), 'ready composer');
  // Every change of the visible phrase and of the time, the glides of the
  // time, and any node or text changed inside an indicator once it exists.
  await page(`(() => {
    const thread = document.getElementById('chat-thread');
    window.__thinking = { created: [], createdWall: 0, changes: [], ticks: [], nodes: 0, texts: 0, glides: [] };
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      if (this.classList?.contains('chat-thinking-elapsed')) window.__thinking.glides.push({ at: performance.now(), node: this,
        from: keyframes[0].transform, duration: options.duration, easing: options.easing });
      return animate.call(this, keyframes, options);
    };
    new MutationObserver(records => {
      const at = performance.now(), wall = Date.now();
      for (const record of records) {
        if (record.type === 'childList') {
          for (const node of record.addedNodes) if (node.nodeType === 1 && (node.matches('.chat-thinking') || node.querySelector('.chat-thinking'))) {
            window.__thinking.created.push(at);
            window.__thinking.createdWall ||= wall;
          }
          // The label is rewritten by renderInteractions, as before the phrases.
          if (record.target.closest?.('.chat-thinking-phrases, .chat-thinking-elapsed')) window.__thinking.nodes++;
        } else if (record.type === 'characterData') {
          if (record.target.parentElement?.closest('.chat-thinking')) window.__thinking.texts++;
        } else if (record.attributeName === 'data-elapsed') {
          if (record.target.isConnected) window.__thinking.ticks.push({ at, wall, text: record.target.dataset.elapsed, node: record.target.closest('.chat-thinking') });
        } else if (record.target.classList.contains('is-current') && record.target.classList.contains('chat-thinking-phrase') && record.target.isConnected) {
          window.__thinking.changes.push({ at, text: record.target.dataset.text, node: record.target.closest('.chat-thinking') });
        }
      }
    }).observe(thread, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-elapsed'] });
  })()`);
  const sentWall = await page('Date.now()');
  await page(`(() => { const input = document.getElementById('chat-input'); input.value = 'Mostra le frasi di attesa.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`);
  await until(() => page(`Boolean(document.querySelector('#chat-thread .chat-thinking'))`), 'the thinking indicator');
  const createdWall = await page('window.__thinking.createdWall');

  await check('the indicator starts with «Sto pensando...» and 0s, fades it in, then the light crosses it', async () => {
    // Built before it enters the transcript, it arms the timer once laid out.
    await until(() => page('YAAMChatThinking.armed()'), 'the timer of the new indicator', 2000);
    const first = await view();
    assert.equal(first.text, 'Sto pensando...');
    assert.equal(first.role, 'status');
    assert.equal(first.hidden, 'true');
    assert.equal(first.phrase, 'Sto pensando...');
    assert.equal(first.copy, 'Sto pensando...');
    assert.match(first.elapsed.text, /^[01]s$/);
    assert.ok(first.elapsed.width > 5, 'the time is drawn');
    assert.equal(first.elapsed.hidden, 'true');
    assert.deepEqual(first.current, { phrase: [{ duration: 560, delay: 130 }], light: [{ duration: SWEEP, delay: SWEEP_START }], copy: [{ duration: SWEEP, delay: SWEEP_START }] });
    // The light is gone well before the next phrase; it travels only where it
    // touches the letters (its band covers 32-68 % of its window) and the
    // copy moves the other way, so the colours stay on the letters.
    assert.ok(SWEEP_END <= PERIOD - 1000, `the light ends at ${SWEEP_END} ms`);
    const moving = await motion();
    assert.deepEqual(moving.light.map(effect => effect.shifts), [[-70, 70]]);
    assert.deepEqual(moving.copy.map(effect => effect.shifts), [[70, -70]]);
    assert.equal(moving.light[0].easing, moving.copy[0].easing);
    assert.equal(first.label.clip, 'inset(50%)');
    assert.ok(first.label.width <= 1);
    assert.equal(first.armed, true);
    await frames('1-sto-pensando');
  });

  await check('the time counts every second from the start of the answer, right after the phrase, through attributes only', async () => {
    await until(async () => (await ticks()).filter(tick => tick.live).length >= 3, 'three seconds of the answer', 5000);
    const counted = (await ticks()).filter(tick => tick.live);
    // One second after the other, never skipped, all at the same phase: the
    // start of the run, after the message was sent and before the indicator
    // entered the transcript (a timer is never early, sometimes late).
    for (const [index, tick] of counted.entries()) {
      assert.ok(Number.isInteger(seconds(tick.text)), tick.text);
      if (index) assert.equal(seconds(tick.text), seconds(counted[index - 1].text) + 1, JSON.stringify(counted.map(item => item.text)));
    }
    const starts = counted.map(tick => tick.wall - (seconds(tick.text) * SECOND - EARLY));
    startWall = Math.min(...starts);
    const phases = JSON.stringify({ sent: 0, starts: starts.map(start => start - sentWall), created: createdWall - sentWall });
    assert.ok(Math.max(...starts) - startWall < 200, phases);
    assert.ok(startWall >= sentWall - 20 && startWall <= createdWall + 60, phases);
    const placed = await placement();
    assert.equal(placed.glides, 0);
    assert.ok(Math.abs(placed.space - placed.gap) <= 1, JSON.stringify(placed));
    assert.ok(Math.abs(placed.layer - placed.phrase) <= 1, JSON.stringify(placed));
    assert.equal(await page('window.__thinking.nodes'), 0);
    assert.equal(await page('window.__thinking.texts'), 0);
    // Drawn once, the time has a box of its own size and layout, as wide as
    // its text: a new second lays out that box alone.
    const shown = await view();
    assert.equal(shown.text, 'Sto pensando...');
    assert.equal(shown.elapsed.fitted, true);
    assert.deepEqual(shown.elapsed.contain.split(' ').filter(value => ['size', 'layout'].includes(value)), ['size', 'layout']);
    assert.ok(shown.elapsed.box >= shown.elapsed.natural - 0.5 && shown.elapsed.box <= shown.elapsed.natural + 2, JSON.stringify(shown.elapsed));
  });

  let previous;
  await check('after 5 s a random phrase replaces it, with no node inserted and the same accessible text; the time follows it', async () => {
    const [created] = await page('window.__thinking.created');
    const change = await nextChange(0, 'the first phrase');
    assert.ok(Math.abs(change.at - created - PERIOD) < 250, `first change after ${Math.round(change.at - created)} ms`);
    assert.ok(phrases.it.includes(change.text), change.text);
    const now = await view();
    assert.equal(now.text, 'Sto pensando...');
    assert.equal(now.phrase, change.text);
    assert.deepEqual(now.leaving, [{ duration: 260, delay: 0 }]);
    assert.deepEqual(now.current.light, [{ duration: SWEEP, delay: SWEEP_START }]);
    await frames('2-prima-frase');
    // While the previous phrase fades, a longer one keeps the cell, but the
    // phrase and its light stay as wide as the letters: the light crosses
    // them at the same pace.
    const sized = await widths('Una frase di prova più lunga di tutte le frasi di attesa…');
    assert.ok(sized.layer > sized.phrase + 10, JSON.stringify(sized));
    assert.ok(Math.abs(sized.phrase - sized.text) <= 1, JSON.stringify(sized));
    assert.ok(Math.abs(sized.light - sized.phrase) <= 0.5, JSON.stringify(sized));
    // Once it has faded, its slot is hidden and the time stands right after
    // the new phrase, with no glide left.
    const settle = change.at + LEAVE + GLIDE + 150 - await page('performance.now()');
    if (settle > 0) await wait(settle);
    const placed = await placement();
    assert.equal((await view()).otherHidden, true);
    assert.equal(placed.glides, 0);
    assert.ok(Math.abs(placed.space - placed.gap) <= 1, JSON.stringify(placed));
    assert.ok(Math.abs(placed.layer - placed.phrase) <= 1, JSON.stringify(placed));
    assert.equal(await page('window.__thinking.nodes'), 0);
    previous = change;
  });

  await check('the time glides to the end of a longer phrase at once, and to a shorter one after the previous has faded', async () => {
    const started = await page('Date.now()');
    const [growing, shrinking] = [
      await page(probe(['Breve…', 'Una frase molto più lunga della prima…'], started)),
      await page(probe(['Una frase molto più lunga della seconda…', 'Breve…'], started)),
    ];
    const marks = await page(`(() => {
      const marks = window.__probeMarks = {};
      new MutationObserver(records => { for (const record of records) {
        const loader = record.target.closest('.chat-thinking');
        if (record.target.classList.contains('is-current') && !marks[loader.id]) marks[loader.id] = performance.now();
      } }).observe(document.getElementById('thinking-probes'), { subtree: true, attributes: true, attributeFilter: ['class'] });
      return Object.keys(marks).length;
    })()`);
    assert.equal(marks, 0);
    await until(() => page(`Object.keys(window.__probeMarks).length === 2`), 'the first change of the probes', PERIOD + 2000);
    const changed = await page('window.__probeMarks');
    await wait(LEAVE + GLIDE + 300);
    const glides = await page(`window.__thinking.glides.filter(glide => glide.node.closest('#thinking-probes')).map(glide =>
      ({ id: glide.node.closest('.chat-thinking').id, at: glide.at, shift: Number(/translateX\\((-?[\\d.]+)px\\)/.exec(glide.from)?.[1]),
        duration: glide.duration, easing: glide.easing }))`);
    const of = id => glides.filter(glide => glide.id === id);
    assert.equal(of(growing).length, 1, JSON.stringify(glides));
    assert.equal(of(shrinking).length, 1, JSON.stringify(glides));
    const [right, left] = [of(growing)[0], of(shrinking)[0]];
    // Towards the longer phrase: from the end of the short one, at once.
    assert.ok(right.shift < -100, JSON.stringify(right));
    assert.ok(Math.abs(right.at - changed[growing]) < 50, `glide ${Math.round(right.at - changed[growing])} ms after the change`);
    // Towards the shorter one: after the long phrase has faded.
    assert.ok(left.shift > 100, JSON.stringify(left));
    assert.ok(Math.abs(left.at - changed[shrinking] - LEAVE) < 80, `glide ${Math.round(left.at - changed[shrinking])} ms after the change`);
    for (const glide of [right, left]) {
      assert.equal(glide.duration, GLIDE);
      assert.equal(glide.easing, 'cubic-bezier(0.16, 1, 0.3, 1)');
    }
    for (const id of [growing, shrinking]) {
      const placed = await placement('#' + id);
      assert.equal(placed.glides, 0);
      assert.ok(Math.abs(placed.space - placed.gap) <= 1, JSON.stringify(placed));
    }
    await capture('3-scorrimento-tempo', '#thinking-probes');
    await page(`document.getElementById('thinking-probes').replaceChildren();0`);
  });

  await check('a narrow indicator shortens the phrase, never the time', async () => {
    const narrow = await page(`(() => {
      const loader = document.querySelector('#chat-thread .chat-thinking');
      const counter = loader.querySelector('.chat-thinking-elapsed');
      const width = counter.getBoundingClientRect().width;
      loader.style.maxWidth = '120px';
      const current = loader.querySelector('.chat-thinking-phrase.is-current');
      // Layout boxes: a glide in progress moves the time only on screen.
      const result = { before: width, after: counter.getBoundingClientRect().width, counter: counter.offsetLeft + counter.offsetWidth,
        loader: loader.clientWidth, phrase: current.getBoundingClientRect().width, text: current.scrollWidth };
      loader.style.maxWidth = '';
      return result;
    })()`);
    assert.ok(Math.abs(narrow.after - narrow.before) <= 0.5, JSON.stringify(narrow));
    assert.ok(narrow.counter <= narrow.loader + 1, JSON.stringify(narrow));
    assert.ok(narrow.phrase < narrow.text, JSON.stringify(narrow));
  });

  await check('the time reads seconds, then minutes, hours and days in Italian, and never runs backwards', async () => {
    const texts = await page(`(async () => {
      const texts = [];
      for (const seconds of [7, 65, 3662, 2 * 86400 + 3 * 3600 + 4 * 60 + 5, -60]) {
        const id = ${probe(null, 'Date.now() - seconds * 1000').replace(/\n/g, ' ')};
        texts.push(document.getElementById(id).querySelector('.chat-thinking-elapsed-time').dataset.elapsed);
      }
      document.getElementById('thinking-probes').replaceChildren();
      return texts;
    })()`);
    assert.deepEqual(texts, ['7s', '1m 05s', '1h 01m 02s', '2g 03h 04m 05s', '0s']);
    // A frame of the four shapes, each after a phrase, in both themes: the
    // phrases have arrived, the light is at rest and the spinner stands still.
    if (artifacts) for (const theme of ['dark', 'light']) {
      await page(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      for (const [texts, seconds] of [[null, 7], [[phrases.it[2]], 65], [[phrases.it[8]], 3662], [[phrases.it[22]], 2 * 86400 + 3 * 3600 + 4 * 60 + 5]])
        await page(probe(texts, `Date.now() - ${seconds * SECOND}`));
      await page(`(() => { for (const animation of document.getElementById('thinking-probes').getAnimations({ subtree: true })) {
        if (animation.effect.target.classList.contains('chat-thinking-spinner')) animation.pause(); else animation.finish(); } })()`);
      await capture(`3b-formati-${theme === 'dark' ? 'tema-scuro' : 'tema-chiaro'}`, '#thinking-probes');
      await page(`document.getElementById('thinking-probes').replaceChildren(); document.documentElement.setAttribute('data-theme', 'dark')`);
    }
  });

  let costs;
  await check('the next phrases differ and come every 5 s; the light adds no work per frame to the main thread, the time one short layout a second', async () => {
    const count = (await changes()).length;
    const before = (await changes())[count - 1];
    const change = await nextChange(count, 'the next phrase');
    // The same span of time while the light crosses the phrase and at rest:
    // other parts of the page may animate too, the difference is the light's.
    const span = async (from, to) => {
      const now = await page('performance.now()');
      if (change.at + from > now) await wait(change.at + from - now);
      const before = await metrics();
      await wait(to - from);
      const after = await metrics();
      return { recalcs: after.RecalcStyleCount - before.RecalcStyleCount, layouts: after.LayoutCount - before.LayoutCount,
        layoutMs: Math.round((after.LayoutDuration - before.LayoutDuration) * 10000) / 10,
        taskMs: Math.round((after.TaskDuration - before.TaskDuration) * 1000) };
    };
    const crossing = await span(SWEEP_START + 300, SWEEP_START + 1500);
    const rest = await span(SWEEP_END + 100, SWEEP_END + 1300);
    const second = await nextChange(count + 1, 'the phrase after it');
    assert.notEqual(change.text, before.text);
    assert.notEqual(second.text, change.text);
    for (const [from, to] of [[before, change], [change, second]]) assert.ok(Math.abs(to.at - from.at - PERIOD) < 250, `interval ${Math.round(to.at - from.at)} ms`);
    const running = await page(`[...new Set(document.getAnimations().map(animation => animation.animationName || 'script'))]`);
    costs = { crossing, rest, framesPerSecond: await page(`new Promise(resolve => { let count = 0; const start = performance.now();
      const step = () => { count++; if (performance.now() - start < 1000) requestAnimationFrame(step); else resolve(count); };
      requestAnimationFrame(step); })`), animationsInPage: running };
    console.log('COSTS ' + JSON.stringify(costs));
    assert.ok(crossing.recalcs - rest.recalcs < 30, JSON.stringify(costs));
    assert.ok(crossing.layouts - rest.layouts < 5, JSON.stringify(costs));
    // In 1.2 s at rest: the one or two seconds of the time, each the layout of
    // its own box. With two digits now, the box was measured again.
    assert.ok(rest.layouts <= 3, JSON.stringify(costs));
    assert.ok(rest.layoutMs <= 1, JSON.stringify(costs));
    const shown = (await view()).elapsed;
    assert.ok(seconds(shown.text) >= 10 && shown.fitted, JSON.stringify(shown));
    assert.ok(shown.box >= shown.natural - 0.5 && shown.box <= shown.natural + 2, JSON.stringify(shown));
    assert.equal(await page('window.__thinking.nodes'), 0);
    previous = second;
  });

  await check('a rebuilt transcript continues the same phrase, schedule and time', async () => {
    // One second after a change: the arrival is over, the light is crossing.
    const count = (await changes()).length;
    const change = await nextChange(count, 'a phrase to rebuild');
    const pause = change.at + 1000 - await page('performance.now()');
    if (pause > 0) await wait(pause);
    const rebuilt = await page(`(() => {
      const old = document.querySelector('#chat-thread .chat-thinking');
      const before = old.querySelector('.chat-thinking-elapsed-time').dataset.elapsed;
      const elapsed = performance.now() - ${change.at};
      YAAMChat.active().refreshLanguage();
      const loader = document.querySelector('#chat-thread .chat-thinking'), current = loader.querySelector('.is-current');
      const light = current.querySelector('.chat-thinking-shine').getAnimations()[0];
      return { replaced: loader !== old && !old.isConnected, phrase: current.dataset.text, arrival: current.getAnimations().length, elapsed,
        before, after: loader.querySelector('.chat-thinking-elapsed-time').dataset.elapsed, wall: Date.now(),
        light: light && { duration: light.effect.getTiming().duration, delay: light.effect.getTiming().delay, time: light.currentTime } };
    })()`);
    assert.equal(rebuilt.replaced, true);
    assert.equal(rebuilt.phrase, change.text);
    assert.equal(rebuilt.arrival, 0, 'the arrival was already over');
    assert.equal(rebuilt.light?.duration, SWEEP);
    assert.equal(rebuilt.light.delay, SWEEP_START);
    assert.ok(Math.abs(rebuilt.light.time - rebuilt.elapsed) < 100, `light resumed at ${Math.round(rebuilt.light.time)} ms of ${Math.round(rebuilt.elapsed)}`);
    // The time of the answer, not of the new element.
    assert.ok([0, 1].includes(seconds(rebuilt.after) - seconds(rebuilt.before)), `${rebuilt.before} → ${rebuilt.after}`);
    assert.ok(current(rebuilt.after, rebuilt.wall), rebuilt.after);
    const next = await nextChange(count + 1, 'the phrase after the rebuild');
    assert.ok(Math.abs(next.at - change.at - PERIOD) < 250, `interval ${Math.round(next.at - change.at)} ms`);
    previous = next;
  });

  await check('changing language shows the same phrase and time in English, then in Italian again', async () => {
    const key = keys[phrases.it.indexOf(previous.text)];
    await page(`YAAM.setLanguage('en')`);
    await until(async () => (await view())?.text === 'Thinking...', 'English indicator');
    const english = await view();
    assert.equal(english.phrase, groups.en.chat_thinking[key]);
    assert.ok(seconds(english.elapsed.text) >= 20, english.elapsed.text);
    const texts = await page(`(() => {
      const texts = [];
      for (const seconds of [7, 65, 3662, 2 * 86400 + 3 * 3600 + 4 * 60 + 5]) {
        const id = ${probe(null, 'Date.now() - seconds * 1000').replace(/\n/g, ' ')};
        texts.push(document.getElementById(id).querySelector('.chat-thinking-elapsed-time').dataset.elapsed);
      }
      document.getElementById('thinking-probes').replaceChildren();
      return texts;
    })()`);
    assert.deepEqual(texts, ['7s', '1m 05s', '1h 01m 02s', '2d 03h 04m 05s']);
    await page(`YAAM.setLanguage('it')`);
    await until(async () => (await view())?.text === 'Sto pensando...', 'Italian indicator');
    assert.equal((await view()).phrase, previous.text);
  });

  await check('out of view the timer stops; back in view a new phrase arrives and the time is current at once', async () => {
    const count = (await changes()).length;
    await page(`document.getElementById('nav-workflow').click();0`);
    await until(async () => !(await page('YAAMChatThinking.armed()')), 'the timer stops while the chat is hidden');
    const hiddenTicks = (await ticks()).length;
    await wait(PERIOD + 800);
    assert.equal((await changes()).length, count, 'no phrase changed while hidden');
    assert.equal((await ticks()).length, hiddenTicks, 'the time was not written while hidden');
    const back = await page(`(() => { document.getElementById('nav-chat').click(); return performance.now(); })()`);
    const change = await nextChange(count, 'the phrase on return', 3000);
    assert.ok(change.at - back < 1000, `new phrase ${Math.round(change.at - back)} ms after the return`);
    const [returned] = (await ticks()).slice(hiddenTicks);
    assert.ok(returned && returned.at - back < 500, `time written ${Math.round(returned?.at - back)} ms after the return`);
    assert.ok(current(returned.text, returned.wall), returned.text);
    assert.equal(await page('YAAMChatThinking.armed()'), true);
    previous = change;
  });

  await check('a hidden window stops the timer; shown again, the time is current at once', async () => {
    await page(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange')); })()`);
    assert.equal(await page('YAAMChatThinking.armed()'), false);
    const hiddenTicks = (await ticks()).length;
    await wait(1600);
    assert.equal((await ticks()).length, hiddenTicks, 'the time was not written while hidden');
    const shown = await page(`(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); return performance.now(); })()`);
    assert.equal(await page('YAAMChatThinking.armed()'), true);
    const [returned] = (await ticks()).slice(hiddenTicks);
    assert.ok(returned && returned.at - shown < 50, `time written ${Math.round(returned?.at - shown)} ms after the window returned`);
    assert.ok(current(returned.text, returned.wall), returned.text);
  });

  await check('while the model waits for the user the label returns, the phrases and the time stop, then «Sto pensando...» comes first again with the time of the whole answer', async () => {
    const count = (await changes()).length;
    await page(`(() => { const loader = document.querySelector('#chat-thread .chat-thinking');
      const label = loader.querySelector('.chat-thinking-label'); label.dataset.i18n = 'Waiting for approval…'; label.textContent = t('Waiting for approval…');
      loader.classList.add('is-awaiting-input'); YAAMChatThinking.wait(loader, true); })()`);
    const waiting = await view();
    assert.equal(waiting.armed, false);
    assert.equal(waiting.layer, 'none');
    assert.equal(waiting.elapsed.display, 'none');
    assert.equal(waiting.label.text, 'In attesa di approvazione…');
    assert.ok(waiting.label.width > 50);
    await capture('4-in-attesa');
    const waitingTicks = (await ticks()).length;
    await wait(1600);
    assert.equal((await ticks()).length, waitingTicks, 'the time was not written while waiting');
    await page(`(() => { const loader = document.querySelector('#chat-thread .chat-thinking');
      const label = loader.querySelector('.chat-thinking-label'); label.dataset.i18n = 'Thinking...'; label.textContent = t('Thinking...');
      loader.classList.remove('is-awaiting-input'); YAAMChatThinking.wait(loader, false); })()`);
    const resumed = await view();
    const wall = await page('Date.now()');
    assert.equal(resumed.phrase, 'Sto pensando...');
    assert.deepEqual(resumed.leaving, [], 'the hidden phrase leaves at once');
    assert.equal(resumed.otherHidden, true);
    assert.deepEqual(resumed.current.phrase, [{ duration: 560, delay: 130 }]);
    assert.equal(resumed.elapsed.display, 'block', 'shown again (a flex item)');
    assert.equal(resumed.elapsed.glides, 0, 'the time reappears in place');
    assert.ok(current(resumed.elapsed.text, wall), resumed.elapsed.text);
    assert.equal(resumed.armed, true);
    const change = await nextChange(count + 1, 'a phrase after the wait');
    assert.ok(phrases.it.includes(change.text));
    previous = change;
  });

  await check('with "reduce motion" the phrase changes in place and the time moves without gliding', async () => {
    await cdp.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const count = (await changes()).length;
    const glides = (await page('window.__thinking.glides.length'));
    const change = await nextChange(count, 'a phrase with reduced motion');
    const still = await view();
    assert.notEqual(change.text, previous.text);
    assert.deepEqual(still.current, { phrase: [], light: [], copy: [] });
    assert.deepEqual(still.leaving, []);
    assert.equal(still.otherHidden, true);
    assert.equal(await page('window.__thinking.glides.length'), glides);
    const placed = await placement();
    assert.ok(Math.abs(placed.space - placed.gap) <= 1, JSON.stringify(placed));
    await cdp.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    previous = change;
  });

  await check('the light theme uses its own colour mix', async () => {
    await page(`document.documentElement.setAttribute('data-theme', 'light')`);
    assert.equal(await page(`getComputedStyle(document.querySelector('#chat-thread .chat-thinking')).getPropertyValue('--chat-thinking-mix').trim()`), '86%');
    const count = (await changes()).length;
    await nextChange(count, 'a phrase in the light theme');
    await frames('5-tema-chiaro');
    await page(`document.documentElement.setAttribute('data-theme', 'dark')`);
    assert.equal(await page(`getComputedStyle(document.querySelector('#chat-thread .chat-thinking')).getPropertyValue('--chat-thinking-mix').trim()`), '62%');
  });

  await check('when the answer arrives the indicator goes away and no timer is left', async () => {
    fs.writeFileSync(release, '');
    await until(() => page(`!YAAMChat.active().isRunning && !document.querySelector('#chat-thread .chat-thinking')`), 'the answer', 20000);
    assert.match(await page(`document.getElementById('chat-thread').textContent`), /Risposta pronta\./);
    await until(async () => !(await page('YAAMChatThinking.armed()')), 'no timer after the answer', PERIOD + 1000);
    assert.deepEqual(harness.native.consoleErrors, []);
  });
  if (costs) console.log('COSTS ' + JSON.stringify(costs));
})().catch(error => { failures++; console.error(error); }).finally(() => {
  try { fs.writeFileSync(release || path.join(harness.scratch, 'release-answer'), ''); } catch { /* scratch already gone */ }
  harness.win?.destroy(); harness.cleanup(); harness.app.exit(failures ? 1 : 0);
});
