const test = require("node:test");
const assert = require("node:assert/strict");
const dictation = require("../src/renderer/js/chat-dictation.js");

test("microphone permission follows Windows privacy settings, macOS consent and Linux capture", async () => {
  const { microphoneAccess } = require("../src/main/microphone-access");
  for (const status of ["granted", "denied", "restricted", "not-determined", "unknown"]) {
    const preferences = { getMediaAccessStatus: type => { assert.equal(type, "microphone"); return status; },
      askForMediaAccess: () => { throw Error("macOS-only API called on Windows"); } };
    assert.equal(await microphoneAccess("win32", preferences), !["denied", "restricted"].includes(status));
  }
  assert.equal(await microphoneAccess("darwin", { getMediaAccessStatus: () => "not-determined",
    askForMediaAccess: async type => type === "microphone" }), true);
  assert.equal(await microphoneAccess("linux", { getMediaAccessStatus: () => { throw Error("unsupported"); } }), true);
});

test("audioInputs keeps system microphones and labels unlabeled devices", () => {
  assert.deepEqual(dictation.audioInputs([
    { kind: "audiooutput", deviceId: "speakers", label: "Speakers" },
    { kind: "audioinput", deviceId: "mic-1", label: "Built-in Microphone" },
    { kind: "audioinput", deviceId: "", label: "ghost" },
    { kind: "audioinput", deviceId: "mic-2", label: "  " },
    { kind: "videoinput", deviceId: "cam", label: "Camera" },
  ]), [
    { id: "mic-1", label: "Built-in Microphone" },
    { id: "mic-2", label: "Microphone 2" },
  ]);
});

test("device enumeration retains permission until labels are read and releases the probe on failure", async () => {
  const track = { label: "System input", stopped: false, stop() { this.stopped = true; } };
  const media = {
    getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    enumerateDevices: async () => { assert.equal(track.stopped, false); return []; },
  };
  const session = dictation.create({ media });
  assert.deepEqual(await session.listDevices(), [{ id: "default", label: "System input" }]);
  assert.equal(track.stopped, true);
  track.stopped = false;
  media.enumerateDevices = async () => { throw Error("unavailable"); };
  await assert.rejects(session.listDevices(), /unavailable/);
  assert.equal(track.stopped, true);
});

test("applyTranscript inserts at the cursor without losing typed text on either side", () => {
  assert.equal(dictation.applyTranscript("Note: ", 6, "ciao mondo"), "Note: ciao mondo");
  assert.equal(dictation.applyTranscript("Note:", 5, "ciao"), "Note: ciao");
  assert.equal(dictation.applyTranscript("Hello", 5, "  "), "Hello");
  assert.equal(dictation.applyTranscript("", 0, "start"), "start");
  assert.equal(dictation.applyTranscript("Prima dopo", 6, "parole dettate"), "Prima parole dettate dopo");
  assert.equal(dictation.applyTranscript("Nota: fine.", 6, ""), "Nota: fine.");
});

test("previewLevel maps silence to zero and louder samples into the visible meter range", () => {
  assert.equal(dictation.previewLevel(new Float32Array(8)), 0);
  assert.equal(dictation.previewLevel(new Float32Array([0, 0, 0, 0])), 0);
  assert.ok(dictation.previewLevel(new Float32Array([0.5, -0.5, 0.5, -0.5])) > 0.7);
  assert.ok(dictation.previewLevel(new Float32Array([0.02, -0.02, 0.02, -0.02])) > 0);
  assert.ok(dictation.previewLevel(new Float32Array([0.02, -0.02, 0.02, -0.02])) <
    dictation.previewLevel(new Float32Array([0.5, -0.5, 0.5, -0.5])));
});

test("previewDevice listens to the selected microphone and stopPreview releases it", async () => {
  const tracks = [];
  const levels = [];
  let frames = 0;
  const media = {
    getUserMedia: async constraints => {
      const track = { stop() { track.stopped = true; } };
      tracks.push({ constraints, track });
      return { getTracks: () => [track] };
    },
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "mic-1", label: "Built-in" }],
  };
  class FakeContext {
    constructor() { this.state = "running"; this.closed = false; }
    resume() { return Promise.resolve(); }
    close() { this.closed = true; return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() {
      return {
        fftSize: 8,
        smoothingTimeConstant: 0,
        getFloatTimeDomainData(out) { out[0] = 0.4; out[1] = -0.4; out[2] = 0.4; out[3] = -0.4; },
      };
    }
  }
  const session = dictation.create({
    input: { value: "", selectionStart: 0, setSelectionRange() {}, dispatchEvent() {} },
    transcribe: async () => ({ ok: true, text: "" }),
    media,
    Recorder: class { static isTypeSupported() { return true; } addEventListener() {} start() {} stop() { this.state = "inactive"; } },
    Context: FakeContext,
    frame: {
      request(callback) { frames += 1; return setTimeout(callback, 0); },
      cancel(id) { clearTimeout(id); },
    },
    onPreviewLevel: level => levels.push(level),
  });
  await session.previewDevice("mic-1");
  assert.equal(tracks[0].constraints.audio.deviceId.exact, "mic-1");
  assert.equal(tracks[0].track.stopped, undefined);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(frames > 0);
  assert.ok(levels.some(value => value > 0));
  await session.previewDevice("mic-2");
  assert.equal(tracks[0].track.stopped, true);
  assert.equal(tracks[1].constraints.audio.deviceId.exact, "mic-2");
  session.stopPreview();
  assert.equal(tracks[1].track.stopped, true);
  session.destroy();
});

test("recorderMime prefers a Chromium-supported container Whisper already accepts", () => {
  assert.equal(dictation.recorderMime(type => type === "audio/webm"), "audio/webm");
  assert.equal(dictation.recorderMime(() => false), "");
});

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

function fakeSession({ transcribe, overrides = {}, clip = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }) } = {}) {
  const events = [];
  let activeRecorder = null;
  const listeners = new Set();
  const input = {
    value: "Note: ",
    selectionStart: 6,
    setSelectionRange() {},
    addEventListener(name, callback) { if (name === "input") listeners.add(callback); },
    removeEventListener(name, callback) { if (name === "input") listeners.delete(callback); },
    dispatchEvent() { events.push("input"); for (const callback of listeners) callback(); },
  };
  class Recorder {
    constructor(_stream, options) {
      this.mimeType = options?.mimeType || "audio/webm";
      this.state = "inactive";
      this._on = {};
      activeRecorder = this;
    }
    static isTypeSupported(type) { return type === "audio/webm" || type === "audio/webm;codecs=opus"; }
    addEventListener(name, fn) { (this._on[name] ||= []).push(fn); }
    removeEventListener(name, fn) { this._on[name] = (this._on[name] || []).filter(handler => handler !== fn); }
    start(timeslice) { this.state = "recording"; this.timeslice = timeslice; }
    pushClip(data) {
      for (const handler of this._on.dataavailable || []) handler({ data });
    }
    stop() {
      this.state = "inactive";
      for (const handler of this._on.dataavailable || []) handler({ data: clip });
      for (const handler of this._on.stop || []) handler();
    }
  }
  const errors = [];
  const states = [];
  const session = dictation.create({
    input,
    transcribe,
    media: {
      getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
      enumerateDevices: async () => [{ kind: "audioinput", deviceId: "mic", label: "Built-in" }],
    },
    Recorder,
    language: () => "it",
    onError: key => errors.push(key),
    onState: state => states.push(state),
    ...overrides,
  });
  return { input, session, errors, states, events, get recorder() { return activeRecorder; } };
}

test("stopRecording waits for Whisper and inserts the transcript once", async () => {
  const calls = [];
  const { input, session, errors, states } = fakeSession({
    transcribe: payload => {
      let finish;
      const promise = new Promise(resolve => { finish = resolve; });
      calls.push({ payload, finish });
      return promise;
    },
  });
  await session.startRecording("mic");
  const stopped = session.stopRecording();
  assert.equal(session.recording, false);
  assert.equal(session.busy, true, "pending final transcription must prevent pane eviction");
  let settled = false;
  stopped.then(() => { settled = true; });
  for (let i = 0; i < 20 && !calls.length; i++) await tick();
  assert.equal(calls.length, 1);
  assert.equal(settled, false);
  assert.equal(calls[0].payload.mime, "audio/webm;codecs=opus");
  assert.equal(calls[0].payload.language, "it");
  assert.equal(calls[0].payload.bytes.byteLength, 4);
  calls[0].finish({ ok: true, text: "ciao mondo" });
  await stopped;
  assert.equal(settled, true);
  assert.equal(session.busy, false);
  assert.equal(input.value, "Note: ciao mondo");
  assert.deepEqual(errors, []);
  assert.equal(states.at(-1), "idle");
});

test("legacy capture fallback accumulates complete WebM chunks until Stop", async () => {
  const calls = [];
  const fixture = fakeSession({ transcribe: async payload => {
    calls.push(payload);
    return { ok: true, text: "ciao mondo" };
  } });
  await fixture.session.startRecording("mic");
  assert.equal(fixture.recorder.timeslice, dictation.TIMESLICE_MS);
  for (let i = 0; i < 10; i++) fixture.recorder.pushClip(new Blob([new Uint8Array([1, 2, 3, 4])]));
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(fixture.input.value, "Note: ");
  await fixture.session.stopRecording();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bytes.byteLength, 44, "all chunks plus final container data are decoded together");
  assert.equal(fixture.input.value, "Note: ciao mondo");
  assert.deepEqual(fixture.errors, []);
});

function streamingSession(transcribe) {
  let node;
  let closed = 0;
  const connections = () => ({ connect() {}, disconnect() {} });
  class Context {
    constructor() { this.state = "running"; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
    createMediaStreamSource() { return connections(); }
    createGain() { return { ...connections(), gain: { value: 1 } }; }
    async close() { closed += 1; }
  }
  class WorkletNode {
    constructor() {
      node = this;
      this.port = { onmessage: null, postMessage: () => queueMicrotask(() => this.port.onmessage?.({ data: { type: "flush" } })), close() {} };
    }
    connect() {} disconnect() {}
  }
  const fixture = fakeSession({ transcribe, overrides: { Context, WorkletNode } });
  return { ...fixture, push(seconds = 1.5) { node.port.onmessage({ data: { samples: new Float32Array(Math.round(16000 * seconds)).fill(0.2) } }); },
    get closed() { return closed; } };
}

test("live PCM writes before Stop, revises its own text and finalizes without duplicates", async () => {
  const calls = [];
  const texts = ["ciao mon", "Ciao mondo", "Ciao mondo."];
  const fixture = streamingSession(async payload => { calls.push(payload); return { ok: true, text: texts[calls.length - 1] }; });
  await fixture.session.startRecording("mic", "it");
  fixture.push(); await tick();
  assert.equal(fixture.input.value, "Note: ciao mon");
  assert.equal(fixture.session.recording, true);
  fixture.push(); await tick();
  assert.equal(fixture.input.value, "Note: Ciao mondo");
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value, "Note: Ciao mondo.");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(item => item.sequence), [0, 1, 2]);
  assert.deepEqual(calls.map(item => item.final), [false, false, true]);
  assert.equal(calls[0].streamId, calls[2].streamId);
  assert.equal(calls[0].language, "it");
  assert.equal(calls[0].mime, "audio/wav");
  assert.equal(calls[0].bytes.length, 44 + 16000 * 1.5 * 2);
  assert.equal(calls[2].bytes.length, 0);
  assert.equal(fixture.closed, 1);
  assert.equal(fixture.session.busy, false);
});

test("only one recognition is in flight and Stop sends audio captured during it", async () => {
  const calls = [];
  const fixture = streamingSession(payload => new Promise(resolve => calls.push({ payload, resolve })));
  await fixture.session.startRecording("mic");
  fixture.push(); await tick();
  fixture.push(0.5); fixture.push(0.7); await tick();
  assert.equal(calls.length, 1);
  const stopped = fixture.session.stopRecording();
  assert.equal(fixture.session.busy, true);
  await tick();
  assert.equal(calls.length, 1);
  calls[0].resolve({ ok: true, text: "Prima frase" }); await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.final, true);
  assert.equal(calls[1].payload.bytes.length, 44 + 16000 * 1.2 * 2);
  calls[1].resolve({ ok: true, text: "Prima frase completa." });
  await stopped;
  assert.equal(fixture.input.value, "Note: Prima frase completa.");
  assert.equal(fixture.session.busy, false);
});

test("a slow recognition drains a backlog in bounded chunks without dropping audio", async () => {
  const calls = [];
  const fixture = streamingSession(payload => new Promise(resolve => calls.push({ payload, resolve })));
  await fixture.session.startRecording("mic");
  fixture.push(); await tick();
  fixture.push(45);
  const stopped = fixture.session.stopRecording(); await tick();
  for (let i = 0; i < 4; i += 1) { calls[i].resolve({ ok: true, text: `Parte ${i}` }); await tick(); }
  await stopped;
  assert.deepEqual(calls.map(call => (call.payload.bytes.length - 44) / 32000), [1.5, 20, 20, 5]);
  assert.deepEqual(calls.map(call => call.payload.final), [false, false, false, true]);
});

test("live revisions preserve manual corrections, external suffixes and the original prefix", async () => {
  let text = "ciao mondo";
  const fixture = streamingSession(async () => ({ ok: true, text }));
  fixture.input.value = "Prima dopo"; fixture.input.selectionStart = 6;
  await fixture.session.startRecording("mic");
  fixture.push(); await tick();
  assert.equal(fixture.input.value, "Prima ciao mondo dopo");
  fixture.input.value = "Nuova prima ciao bel mondo dopo e aggiunta";
  fixture.input.dispatchEvent(new Event("input"));
  text = "Ciao mondo come stai";
  fixture.push(); await tick();
  assert.equal(fixture.input.value, "Nuova prima Ciao bel mondo come stai dopo e aggiunta");
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value, "Nuova prima Ciao bel mondo come stai dopo e aggiunta");
});

test("manual edits outside the transcript survive subsequent ASR revisions", async () => {
  let text = "ciao mondo";
  const fixture = streamingSession(async () => ({ ok: true, text }));
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  fixture.input.value = "Nuove note: ciao mondo"; fixture.input.dispatchEvent(new Event("input"));
  fixture.input.value += " appunto manuale"; fixture.input.dispatchEvent(new Event("input"));
  text = "Ciao mondo come stai"; fixture.push(); await tick();
  assert.equal(fixture.input.value, "Nuove note: Ciao mondo come stai appunto manuale");
  await fixture.session.stopRecording();
});

test("live cancellation releases audio and ignores an obsolete response", async () => {
  let resolve;
  const calls = [];
  const fixture = streamingSession(payload => { calls.push(payload); return payload.cancel ? Promise.resolve({ ok: true }) : new Promise(done => { resolve = done; }); });
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  await fixture.session.stopRecording({ transcribe: false });
  assert.equal(calls.at(-1).cancel, true);
  assert.equal(fixture.closed, 1);
  resolve({ ok: true, text: "Obsolete" }); await tick();
  assert.equal(fixture.input.value, "Note: ");
  assert.equal(fixture.session.busy, false);
});

test("a live recognition failure cancels the backend and keeps already displayed words", async () => {
  let count = 0;
  const calls = [];
  const fixture = streamingSession(async payload => { calls.push(payload); count += 1;
    return count === 1 ? { ok: true, text: "Parole salvate" } : { ok: false, errors: [{ key: "Could not transcribe the audio." }] }; });
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  fixture.push(); await tick(); await tick();
  assert.equal(fixture.input.value, "Note: Parole salvate");
  assert.equal(fixture.session.busy, false);
  assert.equal(calls.at(-1).cancel, true);
  assert.deepEqual(fixture.errors, ["Could not transcribe the audio."]);
});

test("an empty live hypothesis is silent until finalization and does not erase the draft", async () => {
  const fixture = streamingSession(async () => ({ ok: true, text: "" }));
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  assert.deepEqual(fixture.errors, []);
  assert.equal(fixture.input.value, "Note: ");
  await fixture.session.stopRecording();
  assert.deepEqual(fixture.errors, ["No speech detected. Try speaking closer to the microphone."]);
});

test("WAV snapshots encode finite mono PCM with the capture sample rate", () => {
  const bytes = dictation.pcmWave(new Float32Array([-2, -0.5, 0, 0.5, 2, NaN]), 48000);
  const view = new DataView(bytes.buffer);
  assert.equal(Buffer.from(bytes.slice(0, 4)).toString(), "RIFF");
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(40, true), 12);
  assert.deepEqual(Array.from({ length: 6 }, (_, index) => view.getInt16(44 + index * 2, true)), [-32768, -16384, 0, 16384, 32767, 0]);
});

test("transcript merging keeps a user's correction while accepting a matching extension", () => {
  assert.equal(dictation.mergeTranscript("ciao monda", "ciao mondo come stai", "ciao mondo"), "ciao mondo come stai");
  assert.equal(dictation.mergeTranscript("ciao mondo", "Ciao mondo come stai", "ciao bel mondo"), "Ciao bel mondo come stai");
  assert.equal(dictation.mergeTranscript("ciao mondo", "Ciao mondo come stai", "salve mondo"), "salve mondo come stai");
});

test("clearing the draft during recording never resurrects the removed transcript", async () => {
  let text = "Ciao mondo";
  const fixture = streamingSession(async () => ({ ok: true, text }));
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  fixture.input.value = ""; fixture.input.dispatchEvent(new Event("input"));
  text = "Ciao mondo."; fixture.push(); await tick();
  assert.equal(fixture.input.value, "");
  text = "Ciao mondo. Nuove parole."; fixture.push(); await tick();
  assert.equal(fixture.input.value.trim(), "Nuove parole.");
  await fixture.session.stopRecording();
  assert.doesNotMatch(fixture.input.value, /Ciao|mondo/);
});

test("destroy during final backlog flush cancels once and cannot write into the retired pane", async () => {
  const requests = [];
  const fixture = streamingSession(payload => payload.cancel ? (requests.push({payload}), Promise.resolve({ok:true}))
    : new Promise(resolve => requests.push({payload,resolve})));
  await fixture.session.startRecording("mic"); fixture.push(); await tick();
  fixture.push(45);
  const stopped = fixture.session.stopRecording(); await tick();
  requests[0].resolve({ok:true,text:"Primo"}); await tick();
  assert.equal(requests[1].payload.final, false);
  fixture.session.destroy(); await tick();
  requests[1].resolve({ok:true,text:"Primo testo tardivo"});
  await stopped;
  assert.equal(fixture.input.value,"Note: Primo");
  assert.equal(requests.filter(item=>item.payload.cancel).length,1);
  assert.equal(fixture.closed,1);
});

test("the recording limit trims a final worklet block to exactly five minutes", async () => {
  const calls = [];
  const fixture = streamingSession(async payload => { calls.push(payload); return {ok:true,text:"Dettato lungo"}; });
  await fixture.session.startRecording("mic");
  fixture.push(300.25);
  await fixture.session.stopRecording();
  const samples = calls.reduce((sum, item) => sum + (item.bytes?.length ? (item.bytes.length - 44) / 2 : 0), 0);
  assert.equal(samples, 300 * 16000);
  assert.equal(calls.at(-1).final,true);
  assert.ok(calls.every(item=>item.bytes.length <= 44 + 20 * 16000 * 2));
});

test("failure to load an AudioWorklet falls back to live ScriptProcessor PCM", async () => {
  let processor;
  const connections=()=>({connect(){},disconnect(){}});
  class Context {
    constructor(){this.sampleRate=16000;this.destination={};this.audioWorklet={addModule:async()=>{throw new Error("worklet unsupported");}};}
    createMediaStreamSource(){return connections();}
    createScriptProcessor(){processor={...connections()};return processor;}
    createGain(){return {...connections(),gain:{value:1}};}
    async close(){}
  }
  const calls=[];
  const fixture=fakeSession({transcribe:async payload=>{calls.push(payload);return {ok:true,text:"Dal microfono"};},overrides:{Context,WorkletNode:class{}}});
  await fixture.session.startRecording("mic");
  processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(24000)}});
  await tick();
  assert.equal(fixture.input.value,"Note: Dal microfono");
  assert.equal(calls[0].mime,"audio/wav");
  assert.equal(calls[0].final,false);
  await fixture.session.stopRecording();
});

test("stopRecording without a capture does not report a transcription failure", async () => {
  const { session, errors } = fakeSession({
    transcribe: async () => ({ ok: false, text: "", errors: [{ key: "Could not transcribe the audio.", vars: {} }] }),
  });
  await session.stopRecording();
  assert.deepEqual(errors, []);
});

test("a failed final transcription surfaces the stable error key", async () => {
  const { session, errors, input } = fakeSession({
    transcribe: async () => ({ ok: false, text: "", errors: [{ key: "Could not transcribe the audio.", vars: {} }] }),
  });
  await session.startRecording();
  await session.stopRecording();
  assert.equal(input.value, "Note: ");
  assert.deepEqual(errors, ["Could not transcribe the audio."]);
});


test("the chosen spoken language stays fixed even if UI language changes", async () => {
  let uiLanguage = "it";
  let payload;
  const fixture = fakeSession({ transcribe: async value => { payload = value; return {ok:true,text:"Hello"}; },
    overrides: {language: () => uiLanguage} });
  await fixture.session.startRecording("mic", "en");
  uiLanguage = "it";
  await fixture.session.stopRecording();
  assert.equal(payload.language, "en");
});

test("speech language preference overrides the UI and invalid values fall back", () => {
  const store = new Map();
  const storage = {getItem:key => store.get(key),setItem:(key,value) => store.set(key,value)};
  assert.equal(dictation.preferredLanguage(storage, "it-IT"), "it");
  dictation.rememberLanguage(storage, "en");
  assert.equal(dictation.preferredLanguage(storage, "it-IT"), "en");
  assert.equal(dictation.preferredLanguage({getItem() {throw new Error("blocked");}}, "en-US"), "en");
  assert.equal(dictation.speechLanguage("it_IT"), "it");
  assert.equal(dictation.preferredLanguage({getItem:() => "xxx"}, "it"), "it");
});

test("typed suffix and edits made during the recording survive the final insertion", async () => {
  const fixture = fakeSession({transcribe:async()=>({ok:true,text:"dettato"})});
  fixture.input.value = "Prima dopo";
  fixture.input.selectionStart = 6;
  await fixture.session.startRecording("mic");
  fixture.input.value = "Prima dopo e aggiunta";
  fixture.input.dispatchEvent(new Event("input"));
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value, "Prima dettato dopo e aggiunta");
});

test("typing before the insertion point moves it without overwriting those edits", async () => {
  const fixture = fakeSession({transcribe:async()=>({ok:true,text:"dettato"})});
  await fixture.session.startRecording("mic");
  fixture.input.value = "Nuove note: ";
  fixture.input.dispatchEvent(new Event("input"));
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value, "Nuove note: dettato");
});

test("repeated Stop and hide join the final request instead of losing or duplicating it", async () => {
  let finish;
  let calls = 0;
  const fixture = fakeSession({transcribe:() => {calls += 1; return new Promise(resolve => {finish = resolve;});}});
  await fixture.session.startRecording("mic");
  const first = fixture.session.stopRecording();
  const second = fixture.session.stopRecording({transcribe:false});
  assert.equal(first, second);
  for (let i = 0; i < 20 && !finish; i++) await tick();
  assert.equal(fixture.session.busy,true);
  assert.equal(await fixture.session.startRecording("mic"),false, "new capture must not supersede pending text");
  finish({ok:true,text:"saluto"});
  await first;
  assert.equal(calls,1);
  assert.equal(fixture.input.value,"Note: saluto");
  assert.equal(fixture.events.length,1);
  assert.equal(fixture.session.busy,false);
});

test("destroy discards an in-flight recognition result", async () => {
  let finish;
  const fixture = fakeSession({transcribe:() => new Promise(resolve => {finish = resolve;})});
  await fixture.session.startRecording("mic");
  const stopped = fixture.session.stopRecording();
  for (let i = 0; i < 20 && !finish; i++) await tick();
  fixture.session.destroy();
  finish({ok:true,text:"must not appear"});
  await stopped;
  assert.equal(fixture.input.value,"Note: ");
  assert.deepEqual(fixture.errors,[]);
});

test("cancel during microphone permission waits closes the late stream", async () => {
  let release;
  let closed = 0;
  const fixture = fakeSession({overrides:{media:{getUserMedia:()=>new Promise(resolve => {release=resolve;})}}});
  const started = fixture.session.startRecording("mic");
  assert.equal(fixture.session.busy,true);
  await fixture.session.stopRecording({transcribe:false});
  release({getTracks:()=>[{stop:()=>{closed += 1;}}]});
  assert.equal(await started,false);
  assert.equal(closed,1);
  assert.equal(fixture.session.recording,false);
});

test("no speech has a useful message and keeps the original draft", async () => {
  const fixture = fakeSession({transcribe:async()=>({ok:true,text:"",noSpeech:true})});
  await fixture.session.startRecording();
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value,"Note: ");
  assert.deepEqual(fixture.errors,["No speech detected. Try speaking closer to the microphone."]);
});

test("maximum duration automatically finishes a single recognition", async () => {
  let timer;
  let delay;
  let calls = 0;
  const fixture = fakeSession({transcribe:async()=>{calls += 1;return {ok:true,text:"done"};},
    overrides:{timers:{set:(callback,ms)=>{timer=callback;delay=ms;return 1;},clear:()=>{}}}});
  await fixture.session.startRecording();
  assert.equal(delay,5*60*1000);
  timer();
  for (let i=0;i<20&&fixture.session.busy;i++) await tick();
  assert.equal(calls,1);
  assert.equal(fixture.session.busy,false);
  assert.equal(fixture.input.value,"Note: done");
});

test("oversized captures stop without sending an unbounded IPC payload", async () => {
  let calls=0;
  const fixture=fakeSession({transcribe:async()=>{calls+=1;return {ok:true,text:"bad"};}});
  await fixture.session.startRecording();
  fixture.recorder.pushClip(new Blob([new Uint8Array(dictation.MAX_AUDIO_BYTES+1)]));
  await fixture.session.stopRecording();
  assert.equal(calls,0);
  assert.deepEqual(fixture.errors,["The recording is too large."]);
  assert.equal(fixture.session.busy,false);
});


test("an old cancelled start cannot clear the busy state of a newer microphone request", async () => {
  const requests=[];
  let closed=0;
  const fixture=fakeSession({overrides:{media:{getUserMedia:()=>new Promise(resolve=>requests.push(resolve))}}});
  const first=fixture.session.startRecording("old");
  await fixture.session.stopRecording({transcribe:false});
  const second=fixture.session.startRecording("new");
  requests[0]({getTracks:()=>[{stop:()=>{closed+=1;}}]});
  assert.equal(await first,false);
  assert.equal(fixture.session.busy,true);
  assert.equal(fixture.session.recording,false);
  requests[1]({getTracks:()=>[{stop:()=>{closed+=1;}}]});
  assert.equal(await second,true);
  await fixture.session.stopRecording({transcribe:false});
  assert.equal(fixture.session.busy,false);
  assert.ok(closed>=2);
});

test("recognition failure releases the session and allows a new recording", async () => {
  let fail=true;
  const fixture=fakeSession({transcribe:async()=>{if(fail)throw new Error('model failed');return {ok:true,text:'recovered'};}});
  await fixture.session.startRecording();await fixture.session.stopRecording();
  assert.equal(fixture.session.busy,false);
  assert.deepEqual(fixture.errors,["Could not transcribe the audio."]);
  fail=false;
  assert.equal(await fixture.session.startRecording(),true);
  await fixture.session.stopRecording();
  assert.equal(fixture.input.value,'Note: recovered');
});
