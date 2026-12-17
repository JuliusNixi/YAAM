const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const { PassThrough, Writable } = require("stream");
const engineSource = fs.readFileSync(path.join(__dirname, "../src/main/engine.js"), "utf8");
const paths = require("../src/main/paths");

function isolatedEngine(response, options = {}) {
  const calls = [];
  const children = [];
  const payloads = [];
  const timers = [];
  const spawn = (_binary, args) => {
    calls.push(args);
    const child = new EventEmitter();
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kills: [], buffer: "" });
    children.push(child);
    child.kill = signal => {
      child.kills.push(signal); child.killed = true;
      if (!options.ignoreKill) queueMicrotask(() => child.emit("close", null, signal));
    };
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      child.input = (child.input || "") + chunk;
      const lines = child.input.split("\n");
      child.input = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const payload = JSON.parse(line);
        payloads.push(payload);
        queueMicrotask(() => {
          if (typeof response === "function") response(child, payload, payloads.length);
          else child.stdout.write(`${JSON.stringify(response)}\n`);
        });
      }
      done();
    } });
    return child;
  };
  const context = vm.createContext({
    module: { exports: {} }, process, Buffer,
    setTimeout: options.manualTimers ? (fn, ms) => {
      const timer = { fn, ms, unref() {} };
      timers.push(timer);
      return timer;
    } : setTimeout,
    clearTimeout: options.manualTimers ? timer => { if (timer) timer.cancelled = true; } : clearTimeout,
    require(name) {
      if (name === "./engine-service") return require("../src/main/engine-service");
      if (name === "fs" && options.fs) return options.fs;
      if (name === "child_process") return { spawn, spawnSync: () => { throw Error("transcribe must be async"); } };
      if (name === "../shared/connectors") return { cliEnv: () => ({}) };
      if (name === "./paths") return paths;
      return require(name);
    },
  });
  vm.runInContext(engineSource, context);
  vm.runInContext('resolvedPython = "fixture-python";', context);
  return { api: context.module.exports, calls, children, payloads, timers };
}

test("transcribe transport writes bytes then calls the Whisper CLI", async () => {
  const fixture = isolatedEngine({ ok: true, text: "ciao dal microfono", errors: [] });
  const result = await fixture.api.transcribeAudio({ bytes: new Uint8Array([1, 2, 3, 4]), mime: "audio/webm", language: "it" });
  assert.equal(result.ok, true);
  assert.equal(result.text, "ciao dal microfono");
  assert.deepEqual([...fixture.calls[0]], ["-m", "engine", "transcribe-loop"]);
  assert.equal(fixture.payloads[0].language, "it");
  assert.equal(fs.existsSync(fixture.payloads[0].source), false, "private recording removed after response");
});

test("transcribe transport can pass a file path without wrapping bytes", async () => {
  const fixture = isolatedEngine({ ok: true, text: "hello", errors: [] });
  const file = path.join(os.tmpdir(), "YAAM-transcribe-fixture.wav");
  const result = await fixture.api.transcribeAudio({ source: file, language: "en" });
  assert.equal(result.ok, true);
  assert.equal(result.text, "hello");
  assert.deepEqual(fixture.payloads[0], { source: file, language: "en" });
});

test("successive dictation clips reuse the warm Whisper worker", async () => {
  const fixture = isolatedEngine({ ok: true, text: "ciao", errors: [] });
  await fixture.api.transcribeAudio({ bytes: new Uint8Array([1, 2, 3, 4]), mime: "audio/webm" });
  const second = await fixture.api.transcribeAudio({ bytes: new Uint8Array([5, 6, 7, 8]), mime: "audio/webm" });
  assert.equal(second.ok, true);
  assert.equal(second.text, "ciao");
  assert.equal(fixture.calls.length, 1);
});

test("no speech and actual backend metadata survive the transport", async () => {
  const fixture = isolatedEngine({ ok: true, text: "", noSpeech: true, backend: "mlx-whisper", device: "metal", errors: [] });
  const result = await fixture.api.transcribeAudio({ source: "silence.wav", language: "it" });
  assert.equal(result.ok, true);
  assert.equal(result.noSpeech, true);
  assert.equal(result.device, "metal");
});

test("warm requests do not accumulate error listeners", async () => {
  const fixture = isolatedEngine({ ok: true, text: "hello", errors: [] });
  for (let index = 0; index < 15; index += 1) await fixture.api.transcribeAudio({ source: "clip.wav" });
  assert.equal(fixture.children.length, 1);
  assert.equal(fixture.children[0].stdin.listenerCount("error"), 1);
  assert.equal(fixture.children[0].stdout.listenerCount("data"), 0);
});

test("bad protocol retires the worker and the next request can succeed", async () => {
  const fixture = isolatedEngine((child, _payload, index) => child.stdout.write(index === 1
    ? "unstructured library output\n"
    : JSON.stringify({ ok: true, text: "recovered", errors: [] }) + "\n"));
  assert.equal((await fixture.api.transcribeAudio({ source: "clip.wav" })).ok, false);
  assert.equal((await fixture.api.transcribeAudio({ source: "clip.wav" })).text, "recovered");
  assert.equal(fixture.children.length, 2);
  assert.deepEqual(fixture.children[0].kills, ["SIGTERM"]);
});

test("worker crash preserves bounded diagnostic information", async () => {
  const fixture = isolatedEngine(child => {
    child.stderr.write("GPU model loading failed");
    child.emit("close", 1);
  });
  const result = await fixture.api.transcribeAudio({ source: "clip.wav" });
  assert.equal(result.ok, false);
  assert.match(result.detail, /GPU model loading failed/);
});

test("Stop cancels queued requests without restarting the worker", async () => {
  const fixture = isolatedEngine(() => {});
  const first = fixture.api.transcribeAudio({ source: "first.wav" });
  const second = fixture.api.transcribeAudio({ source: "second.wav" });
  await new Promise(resolve => setImmediate(resolve));
  fixture.api.stopTranscribeWorker();
  assert.deepEqual((await Promise.all([first, second])).map(result => result.ok), [false, false]);
  assert.equal(fixture.calls.length, 1);
});

test("idle worker unloads its model and reloads on demand", async () => {
  const fixture = isolatedEngine({ ok: true, text: "hello", errors: [] }, { manualTimers: true });
  await fixture.api.transcribeAudio({ source: "clip.wav" });
  const idle = fixture.timers.find(timer => timer.ms === 120000 && !timer.cancelled);
  assert.ok(idle);
  idle.fn();
  assert.deepEqual(fixture.children[0].kills, ["SIGTERM"]);
  await fixture.api.transcribeAudio({ source: "clip.wav" });
  assert.equal(fixture.calls.length, 2);
});

test("Stop settles immediately even if a native inference ignores SIGTERM", async () => {
  const fixture = isolatedEngine(() => {}, { ignoreKill: true, manualTimers: true });
  const pending = fixture.api.transcribeAudio({ source: "clip.wav" });
  await new Promise(resolve => setImmediate(resolve));
  fixture.api.stopTranscribeWorker();
  assert.equal((await pending).ok, false);
  assert.doesNotThrow(() => fixture.children[0].stdin.emit("error", Error("EPIPE")));
  const forced = fixture.timers.find(timer => timer.ms === 5000 && !timer.cancelled);
  assert.ok(forced);
  forced.fn();
  assert.deepEqual(fixture.children[0].kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(fixture.children[0].stdout.listenerCount("data"), 0);
});

test("24 MiB recording limit is checked before starting inference", async () => {
  const fixture = isolatedEngine({ ok: true, text: "hello", errors: [] });
  const result = await fixture.api.transcribeAudio({ bytes: Buffer.alloc(24 * 1024 * 1024 + 1) });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].key, "The recording is too large.");
  assert.equal(fixture.calls.length, 0);
});

test("live WAV increments preserve stream identity, sequence and empty finalization", async () => {
  const fixture = isolatedEngine((child, payload) => {
    if (payload.source) assert.equal(fs.readFileSync(payload.source).toString(), "audio");
    child.stdout.write(JSON.stringify({ ok: true, text: payload.final ? "Ciao mondo." : "Ciao", errors: [],
      streamId: payload.streamId, sequence: payload.sequence, final: payload.final }) + "\n");
  });
  const first = await fixture.api.transcribeAudio({ streamId: "live-it", sequence: 0, final: false,
    bytes: Buffer.from("audio"), mime: "audio/wav", language: "it" });
  assert.equal(first.text, "Ciao");
  assert.equal(first.sequence, 0);
  assert.equal(fixture.payloads[0].language, "it");
  assert.equal(path.extname(fixture.payloads[0].source), ".wav");
  assert.equal(fs.existsSync(fixture.payloads[0].source), false);
  const final = await fixture.api.transcribeAudio({ streamId: "live-it", sequence: 1, final: true, language: "it" });
  assert.equal(final.text, "Ciao mondo.");
  assert.equal(final.final, true);
  assert.deepEqual(fixture.payloads[1], { streamId: "live-it", sequence: 1, final: true, language: "it" });
  assert.equal(fixture.children.length, 1, "model stays warm between live updates");
  fixture.api.stopTranscribeWorker();
});

test("live stream metadata is validated before worker startup", async () => {
  const fixture = isolatedEngine({ ok: true, text: "", errors: [] });
  for (const payload of [
    { streamId: "", sequence: 0 }, { streamId: "x", sequence: -1 },
    { streamId: "x", sequence: 0.5 }, { streamId: "x", sequence: "0" },
    { streamId: "x", sequence: 0, final: "true" }, { streamId: "x", cancel: "true" },
    { streamId: "x" }, { streamId: "x", sequence: 0 },
    { sequence: 0 }, { final: true }, { cancel: true },
  ]) {
    assert.equal((await fixture.api.transcribeAudio(payload)).ok, false, JSON.stringify(payload));
  }
  assert.equal(fixture.children.length, 0);
});

test("cancelling an unused stream does not launch Python", async () => {
  const fixture = isolatedEngine({ ok: true, text: "", errors: [] });
  assert.equal((await fixture.api.transcribeAudio({ streamId: "never-started", cancel: true })).ok, true);
  assert.equal(fixture.children.length, 0);
});

test("cancel follows its pending audio-file write and cleans the private chunk", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const fixture = isolatedEngine({ ok: true, text: "Ciao", errors: [] }, {
    fs: { ...fs, promises: { ...fs.promises, writeFile: async (...args) => {
      await fs.promises.writeFile(...args);
      started();
      await gate;
    } } },
  });
  const audio = fixture.api.transcribeAudio({ streamId: "cancel-order", sequence: 0,
    bytes: Buffer.from("audio"), mime: "audio/wav", language: "en" });
  await ready;
  const cancelled = fixture.api.transcribeAudio({ streamId: "cancel-order", cancel: true });
  assert.equal(fixture.payloads.length, 0);
  release();
  assert.deepEqual((await Promise.all([audio, cancelled])).map(value => value.ok), [true, true]);
  assert.equal(fixture.payloads[0].sequence, 0);
  assert.deepEqual(fixture.payloads[1], { streamId: "cancel-order", cancel: true });
  assert.equal(fs.existsSync(fixture.payloads[0].source), false);
  fixture.api.stopTranscribeWorker();
});

test("parallel live sessions stay serialized and retain independent identities", async () => {
  let active = 0;
  let peak = 0;
  const fixture = isolatedEngine((child, payload) => {
    peak = Math.max(peak, ++active);
    setImmediate(() => {
      active -= 1;
      child.stdout.write(JSON.stringify({ ok: true, text: payload.streamId, errors: [] }) + "\n");
    });
  });
  const results = await Promise.all(["italian", "english"].map(streamId => fixture.api.transcribeAudio({
    streamId, sequence: 0, source: "fixture.wav", language: streamId === "italian" ? "it" : "en",
  })));
  assert.deepEqual(results.map(value => value.text), ["italian", "english"]);
  assert.equal(peak, 1);
  assert.equal(fixture.children.length, 1);
  fixture.api.stopTranscribeWorker();
});
