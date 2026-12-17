/* Isolated real Web Audio capture -> dictation -> IPC -> Python smoke test.
 * Audio is generated or read from the
 * explicit YAAM_DICTATION_AUDIO_MANIFEST synthetic-fixture manifest.
 * Default: generated tone and a deterministic ASR stub (no model required).
 * Opt in to local ASR with YAAM_DICTATION_REAL_ASR=1 and a fixture manifest.
 * With YAAM_DICTATION_DEVICE_WAV, Chromium exposes that WAV as a virtual microphone.
 * YAAM_CHAT_UI_TMPDIR selects private test state; no screenshots are published.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { transcribeAudio, stopTranscribeWorker } = require('../src/main/engine');

const root = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const scratch = fs.mkdtempSync(path.join(root, 'YAAM-dictation-live-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const real = process.env.YAAM_DICTATION_REAL_ASR === '1';
const manifestPath = process.env.YAAM_DICTATION_AUDIO_MANIFEST;
if (real && !manifestPath) throw Error('Real ASR requires an explicit synthetic audio manifest.');
const fixtures = real ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : [{ label: 'synthetic-tone', language: 'en', duration: 5 }];
const deviceFixture = process.env.YAAM_DICTATION_DEVICE_WAV;
if (deviceFixture && (!real || fixtures.length !== 1)) throw Error('A virtual microphone test needs one real ASR fixture.');
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
if (deviceFixture) {
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', deviceFixture);
  if (process.platform === 'darwin') app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox');
}
const calls = [];
let activeCalls = 0;
let maximumConcurrentCalls = 0;
let win;

ipcMain.handle('dictation-live:transcribe', async (_event, payload) => {
  const call = { streamId: payload.streamId, sequence: payload.sequence, final: payload.final === true,
    cancel: payload.cancel === true, language: payload.language, bytes: payload.bytes?.byteLength || 0,
    at: Date.now() };
  if (payload.bytes?.byteLength >= 44) {
    const wave = Buffer.from(payload.bytes);
    assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
    call.sampleRate = wave.readUInt32LE(24);
    call.audioDuration = (wave.length - 44) / (call.sampleRate * 2);
  }
  calls.push(call);
  activeCalls += 1;
  maximumConcurrentCalls = Math.max(maximumConcurrentCalls, activeCalls);
  try {
    const response = real ? await transcribeAudio(payload) : { ok: true,
      text: payload.cancel ? '' : payload.final ? 'hello from the live microphone' : 'hello from the live',
      streamId: payload.streamId, sequence: payload.sequence, final: !!payload.final, errors: [] };
    call.elapsed = Date.now() - call.at;
    call.text = response.text;
    call.device = response.device;
    call.bufferDuration = response.bufferDuration;
    call.duration = response.duration;
    assert.equal(response.ok, true, JSON.stringify(response));
    return response;
  } finally { activeCalls -= 1; }
});

const preload = path.join(scratch, 'preload.cjs');
fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('liveFixture',{transcribe:p=>ipcRenderer.invoke('dictation-live:transcribe',p)});`);
const page = path.join(scratch, 'capture.html');
fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><textarea id="input">Appunti: </textarea><script src="' +
  pathToFileURL(path.join(__dirname, '../src/renderer/js/chat-dictation.js')).href + '"></script>');

function normalizedWords(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) || [];
}
function wordErrorRate(reference, candidate) {
  const a = normalizedWords(reference), b = normalizedWords(candidate);
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return a.length ? row[b.length] / a.length : b.length ? 1 : 0;
}

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  // Chromium is restricted to virtual devices. Permit only audio capture in this window.
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(contents === win.webContents && permission === 'media' && !details.mediaTypes?.includes('video')));
  const results = [];
  for (const fixture of fixtures) {
    await win.loadFile(page);
    const start = calls.length;
    const audioPath = fixture.wav || (real ? path.join(path.dirname(manifestPath), fixture.label + '.wav') : null);
    const config = { virtualDevice: Boolean(deviceFixture), language: fixture.language, duration: fixture.duration,
      audio: audioPath ? fs.readFileSync(audioPath).toString('base64') : null };
    const result = await win.webContents.executeJavaScript(`(async config => {
      const input = document.getElementById('input');
      input.focus(); input.setSelectionRange(input.value.length,input.value.length);
      const sourceContext = new AudioContext({sampleRate:48000});
      await sourceContext.resume();
      const destination = sourceContext.createMediaStreamDestination();
      const node = config.audio ? sourceContext.createBufferSource() : sourceContext.createOscillator();
      if(config.audio) {
        const data = Uint8Array.from(atob(config.audio),char=>char.charCodeAt(0));
        node.buffer = await sourceContext.decodeAudioData(data.buffer);
      } else node.frequency.value=220;
      node.connect(destination);
      const states=[],errors=[],updates=[],heartbeat=[];
      let workletUsed=false;
      class TrackingWorklet extends AudioWorkletNode {
        constructor(...args) { super(...args); workletUsed=true; }
      }
      let started;
      input.addEventListener('input',()=>updates.push({at:performance.now()-started,text:input.value,recording:session.recording}));
      const session = window.YAAMChatDictation.create({input,
        media:config.virtualDevice ? navigator.mediaDevices : {getUserMedia:async()=>destination.stream},
        WorkletNode:TrackingWorklet,
        transcribe:p=>window.liveFixture.transcribe(p),
        onState:state=>states.push(state),onError:error=>errors.push(error),language:()=>config.language});
      const probe = window.YAAMChatDictation.create({media:navigator.mediaDevices});
      const inputs = await probe.listDevices();
      probe.destroy();
      if (!inputs.length) throw Error('No Chromium virtual microphone detected.');
      const selected = inputs.find(device=>device.id!=='default') || inputs[0];
      await session.startRecording(config.virtualDevice ? selected.id : 'synthetic',config.language);
      started=performance.now();
      let lastBeat=started;
      const heartbeatTimer=setInterval(()=>{const now=performance.now();heartbeat.push(now-lastBeat);lastBeat=now;},50);
      const ended = new Promise(resolve=>node.addEventListener('ended',resolve,{once:true}));
      node.start();
      if(!config.audio) node.stop(sourceContext.currentTime+config.duration);
      await ended;
      await new Promise(resolve=>setTimeout(resolve,180));
      const beforeStop=input.value;
      const stopAt=performance.now()-started;
      await session.stopRecording();
      const elapsed=performance.now()-started;
      clearInterval(heartbeatTimer);
      const result={text:input.value,devices:inputs.length,beforeStop,stopAt,elapsed,states,errors,updates,busy:session.busy,workletUsed,
        maximumHeartbeatGapMs:Math.max(0,...heartbeat)};
      session.destroy();
      await sourceContext.close();
      return result;
    })(${JSON.stringify(config)})`);
    result.label = fixture.label;
    result.calls = calls.slice(start);
    assert.equal(result.busy, false);
    assert.equal(result.workletUsed, true, 'This integration must exercise the real AudioWorklet capture');
    assert.ok(result.maximumHeartbeatGapMs < 500, 'Audio updates must not freeze the renderer event loop');
    assert.ok(result.text.startsWith('Appunti: '), 'Existing draft remains intact');
    assert.ok(result.calls.some(call => call.final), 'Stop flushes a final request');
    assert.deepEqual(result.calls.filter(call => !call.cancel).map(call => call.sequence),
      result.calls.filter(call => !call.cancel).map((_call, i) => i), 'Audio sequences are contiguous');
    if (fixture.label === 'silence') {
      assert.equal(result.text, 'Appunti: ');
      assert.ok(result.errors.every(error => error.startsWith('No speech detected.')));
    } else {
      assert.deepEqual(result.errors, []);
      // A cold model can finish its first request after a short device fixture ends.
      // Keep the live-update assertion whenever a spoken result arrived during capture.
      const firstCall = result.calls[0];
      const firstSpeech = result.calls.find(call => call.text);
      if (!deviceFixture || (firstSpeech && firstSpeech.at - firstCall.at + firstSpeech.elapsed + 2000 < result.stopAt)) {
        assert.ok(result.updates.some(update => update.recording && update.text.length > 'Appunti: '.length), 'Speech appears before Stop');
        assert.ok(result.beforeStop.length > 'Appunti: '.length);
      }
      if (fixture.baseline?.text) {
        result.wordErrorRateAgainstFullClip = wordErrorRate(fixture.baseline.text, result.text.slice('Appunti: '.length));
        assert.ok(result.wordErrorRateAgainstFullClip < .25, `Incremental transcript diverges too far: ${result.wordErrorRateAgainstFullClip}`);
      }
    }
    results.push(result);
    console.log(JSON.stringify({ label: result.label, devices:result.devices, firstTextMs: result.updates[0]?.at,
      updates: result.updates.length, stopAt: result.stopAt, elapsed: result.elapsed,
      maximumHeartbeatGapMs:result.maximumHeartbeatGapMs,
      inferenceMs: result.calls.filter(call => !call.cancel).map(call => call.elapsed),
      sampleRates:[...new Set(result.calls.map(call=>call.sampleRate).filter(Boolean))],
      wordErrorRateAgainstFullClip: result.wordErrorRateAgainstFullClip }));
  }
  assert.equal(maximumConcurrentCalls, 1, 'Only one transcription IPC is in flight');
  fs.writeFileSync(path.join(scratch, 'result.json'), JSON.stringify({ real, results, maximumConcurrentCalls }, null, 2));
  stopTranscribeWorker();
  win.destroy();
  app.exit(0);
}).catch(error => {
  console.error(error.stack || error);
  fs.writeFileSync(path.join(scratch, 'failure.json'), JSON.stringify({ error: String(error), calls }, null, 2));
  stopTranscribeWorker();
  win?.destroy();
  app.exit(1);
});
