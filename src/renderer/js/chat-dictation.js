(function () {
  const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  // PCM updates are small independent WAVs; the Python session owns ASR context.
  const TIMESLICE_MS = 1000;
  const STREAM_INTERVAL_SECONDS = 1.5;
  const MAX_STREAM_CHUNK_SECONDS = 20;
  const WORKLET_URL = typeof document === "object" && document.currentScript?.src
    ? new URL("dictation-pcm-worklet.js", document.currentScript.src).href : "js/dictation-pcm-worklet.js";
  const MAX_RECORDING_MS = 5 * 60 * 1000;
  const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
  const LANGUAGE_KEY = "YAAM.dictation.language";

  function speechLanguage(value) {
    const code = String(value || "").toLowerCase().split(/[-_]/)[0];
    return code === "it" || code === "auto" ? code : "en";
  }

  function preferredLanguage(storage, uiLanguage) {
    try {
      const stored = storage?.getItem(LANGUAGE_KEY);
      if (stored === "it" || stored === "en" || stored === "auto") return stored;
    } catch { /* storage can be unavailable */ }
    return speechLanguage(uiLanguage);
  }

  function rememberLanguage(storage, language) {
    try { storage?.setItem(LANGUAGE_KEY, speechLanguage(language)); } catch { /* optional preference */ }
  }

  function audioInputs(devices, translate = (key, vars) => typeof t === "function" ? t(key, vars) : key.replace("{number}", String(vars.number))) {
    return (Array.isArray(devices) ? devices : [])
      .filter((item) => item && item.kind === "audioinput" && item.deviceId)
      .map((item, index) => ({
        id: String(item.deviceId),
        label: String(item.label || "").trim() || translate("Microphone {number}", { number: index + 1 }),
      }));
  }

  function recorderMime(supported) {
    const check = typeof supported === "function" ? supported : () => false;
    return MIME_CANDIDATES.find((type) => check(type)) || "";
  }

  function applyTranscript(value, start, text) {
    const current = String(value || "");
    const at = Math.max(0, Math.min(current.length, Number(start) || 0));
    const prefix = current.slice(0, at);
    const suffix = current.slice(at);
    const spoken = String(text || "").trim();
    if (!spoken) return current;
    const before = prefix && !/\s$/.test(prefix) ? " " : "";
    const after = suffix && !/^[\s.,!?;:)]/.test(suffix) ? " " : "";
    return prefix + before + spoken + after + suffix;
  }

  // Keep the insertion point attached to the surrounding text while the user types.
  function movedAnchor(previous, current, at) {
    if (previous === current) return at;
    let prefix = 0;
    while (prefix < previous.length && prefix < current.length && previous[prefix] === current[prefix]) prefix += 1;
    let oldEnd = previous.length;
    let newEnd = current.length;
    while (oldEnd > prefix && newEnd > prefix && previous[oldEnd - 1] === current[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    if (oldEnd <= at) return Math.max(0, at + newEnd - oldEnd);
    if (prefix < at) return newEnd;
    return at;
  }

  function changedSpan(before, after) {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
    let end = before.length;
    let nextEnd = after.length;
    while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end -= 1; nextEnd -= 1; }
    return { start, end, text: after.slice(start, nextEnd) };
  }

  // Reconcile model revisions with manual edits. Matching source characters act
  // as anchors; changes overlapping a user's correction are kept conservative.
  function transcriptChanges(before, after) {
    const span = changedSpan(before, after);
    let start = span.start; let end = span.end;
    while (start > 0 && !/\s/.test(before[start - 1])) start -= 1;
    while (end < before.length && !/\s/.test(before[end])) end += 1;
    const tokens = value => Array.from(value.matchAll(/\s+|[^\s]+/g), match => ({ text: match[0], at: start + match.index }));
    const a = tokens(before.slice(start, end));
    const b = tokens(after.slice(start, after.length - (before.length - end)));
    if (!a.length || !b.length || a.length * b.length > 262144) return [span];
    const width = b.length + 1;
    const table = new Uint16Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        table[i * width + j] = a[i].text === b[j].text ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    const edits = [];
    let i = 0; let j = 0; let edit = null;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i].text === b[j].text) {
        if (edit) { edits.push(edit); edit = null; }
        i += 1; j += 1;
      } else {
        const at = i < a.length ? a[i].at : end;
        edit ||= { start: at, end: at, text: "" };
        if (j < b.length && (i >= a.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) edit.text += b[j++].text;
        else { edit.end = a[i].at + a[i].text.length; i += 1; }
      }
    }
    if (edit) edits.push(edit);
    return edits;
  }

  function mergeTranscript(before, after, displayed) {
    if (displayed === before) return after;
    if (after === before) return displayed;
    const manual = changedSpan(before, displayed);
    const delta = manual.text.length - (manual.end - manual.start);
    let result = displayed;
    for (const edit of transcriptChanges(before, after).reverse()) {
      if (edit.start >= manual.end) {
        result = result.slice(0, edit.start + delta) + edit.text + result.slice(edit.end + delta);
      } else if (edit.end <= manual.start) {
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
      } else if (edit.start <= manual.start && edit.end >= manual.end) {
        const corrected = before.slice(edit.start, manual.start) + manual.text + before.slice(manual.end, edit.end);
        if (corrected && edit.text.startsWith(corrected)) {
          result = result.slice(0, edit.start) + edit.text + result.slice(edit.end + delta);
        }
      }
    }
    return result;
  }

  function pcmWave(samples, sampleRate) {
    const bytes = new Uint8Array(44 + samples.length * 2);
    const view = new DataView(bytes.buffer);
    const label = (at, text) => { for (let i = 0; i < text.length; i += 1) bytes[at + i] = text.charCodeAt(i); };
    label(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); label(8, "WAVE"); label(12, "fmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); label(36, "data"); view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
      view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
    return bytes;
  }

  function previewLevel(samples) {
    const length = samples?.length || 0;
    if (!length) return 0;
    let sum = 0;
    for (let i = 0; i < length; i += 1) {
      const value = samples[i];
      if (typeof value === "number" && Number.isFinite(value)) sum += value * value;
    }
    const rms = Math.sqrt(sum / length);
    if (!(rms > 0)) return 0;
    return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 50) / 44));
  }

  function audioConstraints(deviceId) {
    return deviceId && deviceId !== "default"
      ? { deviceId: { exact: deviceId }, channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      : { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  }

  function create({ input, transcribe, requestAccess, media, Recorder, translate, language, onError, onState, onPreviewLevel, Context, WorkletNode, frame, timers }) {
    const devicesApi = media || (typeof navigator !== "undefined" ? navigator.mediaDevices : null);
    const RecorderType = Recorder || (typeof MediaRecorder !== "undefined" ? MediaRecorder : null);
    let capture = null;
    let recording = false;
    let starting = false;
    let finishing = null;
    let generation = 0;
    let destroyed = false;
    const schedule = timers?.set || ((callback, delay) => setTimeout(callback, delay));
    const cancel = timers?.clear || (id => clearTimeout(id));
    let previewStream = null;
    let previewContext = null;
    let previewFrame = 0;
    let previewGeneration = 0;
    let previewSmoothed = 0;
    const ContextType = Context
      || (typeof AudioContext !== "undefined" ? AudioContext : typeof webkitAudioContext !== "undefined" ? webkitAudioContext : null);
    const WorkletType = WorkletNode || (typeof AudioWorkletNode !== "undefined" ? AudioWorkletNode : null);
    const requestFrame = frame?.request
      || (typeof requestAnimationFrame === "function" ? callback => requestAnimationFrame(callback) : callback => setTimeout(callback, 16));
    const cancelFrame = frame?.cancel
      || (typeof cancelAnimationFrame === "function" ? id => cancelAnimationFrame(id) : id => clearTimeout(id));

    function setState(state) {
      onState?.(state);
    }

    function stopTracks(stream) {
      try { stream?.getTracks?.().forEach((track) => track.stop()); } catch { /* already ended */ }
    }

    function writeInput(text, captured) {
      if (destroyed || !input) return;
      captured.trackEdits();
      const previous = String(input.value || "");
      const next = applyTranscript(previous, captured.anchor, text);
      if (next === previous) return;
      const at = captured.anchor + next.length - previous.length;
      input.value = next;
      try { input.setSelectionRange(at, at); } catch { /* not focused */ }
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function writeProgress(text, captured) {
      if (destroyed || captured.cancelled || !input || captured.request !== generation) return;
      captured.trackEdits();
      const previous = String(input.value || "");
      const spoken = String(text || "").trim();
      let next;
      if (!captured.inserted) {
        if (!spoken) return;
        const before = previous.slice(0, captured.anchor);
        const padding = before && !/\s$/.test(before) ? 1 : 0;
        next = applyTranscript(previous, captured.anchor, spoken);
        captured.rangeStart = captured.anchor + padding;
        captured.rangeEnd = captured.rangeStart + spoken.length;
        captured.inserted = true;
      } else {
        const current = previous.slice(captured.rangeStart, captured.rangeEnd);
        let replacement = mergeTranscript(captured.recognized, spoken, current);
        if (!current && !/[\p{L}\p{N}]/u.test(replacement)) replacement = "";
        next = previous.slice(0, captured.rangeStart) + replacement + previous.slice(captured.rangeEnd);
        captured.rangeEnd = captured.rangeStart + replacement.length;
      }
      captured.recognized = spoken;
      if (previous === next) return;
      const start = Number.isInteger(input.selectionStart) ? movedAnchor(previous, next, input.selectionStart) : null;
      const end = Number.isInteger(input.selectionEnd) ? movedAnchor(previous, next, input.selectionEnd) : start;
      input.value = next;
      captured.previous = next; // Our synthetic input event is not a manual edit.
      if (start !== null) { try { input.setSelectionRange(start, end); } catch { /* detached textarea */ } }
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function captureState(stream, request, selectedLanguage) {
      const captured = {
        stream, request, timer: null, chunks: [], bytes: 0,
        language: speechLanguage(selectedLanguage || language?.()),
        anchor: Number.isInteger(input?.selectionStart) ? input.selectionStart : String(input?.value || "").length,
        previous: String(input?.value || ""), recognized: "", inserted: false,
      };
      captured.trackEdits = () => {
        const current = String(input?.value || "");
        if (captured.inserted && captured.previous !== current) {
          for (const edit of transcriptChanges(captured.previous, current).reverse()) {
            const delta = edit.text.length - (edit.end - edit.start);
            if (edit.end <= captured.rangeStart) {
              captured.rangeStart += delta; captured.rangeEnd += delta;
            } else if (edit.start < captured.rangeEnd) {
              captured.rangeStart = Math.min(captured.rangeStart, edit.start);
              captured.rangeEnd = Math.max(captured.rangeStart, captured.rangeEnd + delta);
            }
          }
        }
        captured.anchor = movedAnchor(captured.previous, current, captured.anchor);
        captured.previous = current;
      };
      return captured;
    }

    function takeSamples(captured, count) {
      const samples = new Float32Array(count);
      let offset = 0;
      while (offset < count) {
        const part = captured.pending[0];
        const take = Math.min(count - offset, part.length);
        samples.set(part.subarray(0, take), offset);
        if (take === part.length) captured.pending.shift();
        else captured.pending[0] = part.subarray(take);
        offset += take;
      }
      captured.pendingSamples -= count;
      return samples;
    }

    function drainStreaming(captured, final = false) {
      if (captured.inFlight) return captured.inFlight;
      captured.inFlight = (async () => {
        // Assign inFlight before an immediate test/native result can settle it.
        await Promise.resolve();
        const minimum = Math.ceil(captured.sampleRate * STREAM_INTERVAL_SECONDS);
        while (!captured.cancelled && !destroyed && captured.request === generation &&
          (final ? !captured.finalSent : recording && captured.pendingSamples >= minimum)) {
          const count = Math.min(captured.pendingSamples, Math.floor(captured.sampleRate * MAX_STREAM_CHUNK_SECONDS));
          const isFinal = final && count === captured.pendingSamples;
          const bytes = count ? pcmWave(takeSamples(captured, count), captured.sampleRate) : new Uint8Array();
          const result = await transcribe?.({ streamId: captured.streamId, sequence: captured.sequence++, final: isFinal,
            bytes, mime: "audio/wav", language: captured.language });
          if (destroyed || captured.cancelled || captured.request !== generation) return;
          if (!result?.ok) throw new Error(result?.errors?.[0]?.key || "Could not transcribe the audio.");
          if (typeof result.text === "string") writeProgress(result.text, captured);
          if (isFinal) {
            captured.finalSent = true;
            if (!captured.recognized && !captured.inserted) onError?.("No speech detected. Try speaking closer to the microphone.");
          }
        }
      })().catch(error => {
        if (!destroyed && !captured.cancelled && captured.request === generation) {
          captured.failed = true;
          onError?.(error?.message || "Could not transcribe the audio.");
          if (recording) void stopRecording({ transcribe: false });
        }
      }).finally(() => { captured.inFlight = null; });
      return captured.inFlight;
    }

    function cancelStream(captured) {
      // Cancellation is control traffic, never a second recognition. It must be
      // allowed to overtake a slow result when the originating pane is destroyed.
      if (!captured.cancelPromise) captured.cancelPromise = Promise.resolve().then(() =>
        transcribe?.({ streamId: captured.streamId, cancel: true })).catch(() => {});
      return captured.cancelPromise;
    }

    async function setupPCM(captured) {
      if (!ContextType) return false;
      let context;
      try {
        context = new ContextType({ sampleRate: 16000 });
        if (context.state === "suspended") await context.resume();
        const source = context.createMediaStreamSource(captured.stream);
        captured.sampleRate = context.sampleRate;
        captured.pending = []; captured.pendingSamples = 0; captured.sequence = 0; captured.totalSamples = 0;
        captured.streamId = globalThis.crypto?.randomUUID?.() || `dictation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const accept = samples => {
          if (captured.cancelled || captured.audioClosed || destroyed || captured.request !== generation || !samples?.length) return;
          const remaining = Math.max(0, Math.floor(captured.sampleRate * MAX_RECORDING_MS / 1000) - captured.totalSamples);
          if (samples.length > remaining) samples = samples.slice(0, remaining);
          captured.totalSamples += samples.length;
          captured.pending.push(samples); captured.pendingSamples += samples.length;
          if (!remaining || samples.length === remaining) {
            if (recording) void stopRecording();
          } else if (captured.pendingSamples * 4 > MAX_AUDIO_BYTES) {
            onError?.("The recording is too large.");
            void stopRecording();
          } else if (recording) void drainStreaming(captured);
        };
        let node;
        let flush;
        if (context.audioWorklet?.addModule && WorkletType) {
          try {
            await context.audioWorklet.addModule(WORKLET_URL);
            node = new WorkletType(context, "YAAM-dictation-pcm", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
            node.port.onmessage = event => {
              if (event.data?.type === "flush") flush?.();
              else if (event.data?.samples) accept(event.data.samples);
            };
            captured.flushAudio = () => new Promise(resolve => {
              const timeout = setTimeout(() => { flush = null; resolve(); }, 1000);
              flush = () => { clearTimeout(timeout); flush = null; resolve(); };
              node.port.postMessage({ type: "flush" });
            });
          } catch (error) { if (!context.createScriptProcessor) throw error; }
        }
        if (!node && context.createScriptProcessor) {
          // Older WebAudio runtimes still stream PCM; no growing WebM snapshots.
          node = context.createScriptProcessor(4096, 1, 1);
          node.onaudioprocess = event => accept(event.inputBuffer.getChannelData(0).slice());
        } else if (!node) { await context.close?.(); return false; }
        const mute = context.createGain(); mute.gain.value = 0;
        source.connect(node); node.connect(mute); mute.connect(context.destination);
        captured.streaming = true;
        captured.closeAudio = async () => {
          try { await captured.flushAudio?.(); } finally {
            captured.audioClosed = true;
            try { source.disconnect(); node.disconnect(); mute.disconnect(); node.port?.close(); } catch { /* already disconnected */ }
            try { await context.close(); } catch { /* already closed */ }
          }
        };
        return true;
      } catch (error) {
        try { await context?.close?.(); } catch { /* failed setup */ }
        // Test/minimal runtimes may expose AudioContext without a usable input.
        if (!RecorderType) throw error;
        return false;
      }
    }

    function haltPreview() {
      if (previewFrame) {
        cancelFrame(previewFrame);
        previewFrame = 0;
      }
      try { previewStream?.getTracks?.().forEach(track => track.stop()); } catch { /* already ended */ }
      previewStream = null;
      const context = previewContext;
      previewContext = null;
      previewSmoothed = 0;
      onPreviewLevel?.(0);
      if (context) {
        try { context.close?.(); } catch { /* already closed */ }
      }
    }

    function stopPreview() {
      previewGeneration += 1;
      haltPreview();
    }

    async function previewDevice(deviceId) {
      const request = ++previewGeneration;
      haltPreview();
      if (destroyed || !devicesApi?.getUserMedia) return;
      const stream = await devicesApi.getUserMedia({ audio: audioConstraints(deviceId) });
      if (destroyed || request !== previewGeneration) {
        try { stream.getTracks?.().forEach(track => track.stop()); } catch { /* superseded */ }
        return;
      }
      previewStream = stream;
      if (!ContextType) return;
      try {
        const context = new ContextType();
        if (context.state === "suspended" && typeof context.resume === "function") await context.resume();
        if (destroyed || request !== previewGeneration) {
          try { context.close?.(); } catch { /* superseded */ }
          try { stream.getTracks?.().forEach(track => track.stop()); } catch { /* superseded */ }
          return;
        }
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0;
        context.createMediaStreamSource(stream).connect(analyser);
        previewContext = context;
        const samples = new Float32Array(analyser.fftSize);
        const tick = () => {
          if (destroyed || request !== previewGeneration) return;
          analyser.getFloatTimeDomainData(samples);
          const instant = previewLevel(samples);
          previewSmoothed = instant > previewSmoothed
            ? instant
            : previewSmoothed * 0.72 + instant * 0.28;
          onPreviewLevel?.(previewSmoothed);
          previewFrame = requestFrame(tick);
        };
        previewFrame = requestFrame(tick);
      } catch {
        onPreviewLevel?.(0);
      }
    }

    async function listDevices() {
      if (!devicesApi?.getUserMedia || !devicesApi.enumerateDevices) {
        throw new Error("Could not access the microphone.");
      }
      const access = await requestAccess?.();
      if (access && access.ok === false) throw new Error("Could not access the microphone.");
      const probe = await devicesApi.getUserMedia({ audio: true });
      try {
        const devices = audioInputs(await devicesApi.enumerateDevices());
        if (devices.length) return devices;
        // A live input may be available even when the OS withholds device IDs.
        const track = probe.getAudioTracks?.()[0];
        return track ? audioInputs([{ kind: "audioinput", deviceId: "default", label: track.label }], translate) : [];
      } finally { stopTracks(probe); }
    }

    async function startRecording(deviceId, selectedLanguage) {
      if (destroyed || starting || recording || finishing) return false;
      if (!devicesApi?.getUserMedia || (!RecorderType && !ContextType)) throw new Error("Could not access the microphone.");
      const request = ++generation;
      starting = true;
      setState("starting");
      stopPreview();
      let stream;
      try {
        stream = await devicesApi.getUserMedia({ audio: audioConstraints(deviceId) });
        if (destroyed || request !== generation) { stopTracks(stream); return false; }
        const captured = captureState(stream, request, selectedLanguage);
        if (await setupPCM(captured)) {
          if (destroyed || request !== generation) { await captured.closeAudio(); stopTracks(stream); return false; }
          capture = captured;
          input?.addEventListener?.("input", captured.trackEdits);
          recording = true;
          captured.timer = schedule(() => { void stopRecording(); }, MAX_RECORDING_MS);
          setState("recording");
          return true;
        }
        if (destroyed || request !== generation) { stopTracks(stream); return false; }
        const mime = recorderMime(RecorderType.isTypeSupported?.bind(RecorderType));
        const recorder = new RecorderType(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 128000 });
        captured.recorder = recorder;
        input?.addEventListener?.("input", captured.trackEdits);
        recorder.addEventListener("dataavailable", event => {
          if (request !== generation || destroyed || !event?.data?.size) return;
          captured.chunks.push(event.data);
          captured.bytes += event.data.size;
          if (captured.bytes > MAX_AUDIO_BYTES && recording) {
            onError?.("The recording is too large.");
            void stopRecording({ transcribe: false });
          }
        });
        recorder.addEventListener("error", () => {
          if (request !== generation || destroyed) return;
          onError?.("Could not access the microphone.");
          void stopRecording({ transcribe: false });
        });
        capture = captured;
        recorder.start(TIMESLICE_MS);
        recording = true;
        captured.timer = schedule(() => { void stopRecording(); }, MAX_RECORDING_MS);
        setState("recording");
        return true;
      } catch (error) {
        stopTracks(stream);
        if (capture?.request === request) {
          input?.removeEventListener?.("input", capture.trackEdits);
          capture = null;
        }
        if (destroyed || request !== generation) return false;
        setState("idle");
        throw error;
      } finally { if (request === generation) starting = false; }
    }

    function stopRecording({ transcribe: recognize = true } = {}) {
      // Repeated Stop/hide/send calls join the same finalization, never cancel it.
      if (finishing) return finishing;
      const captured = capture;
      if (!captured) {
        if (starting) { generation += 1; starting = false; setState("idle"); }
        return Promise.resolve();
      }
      recording = false;
      if (captured.timer !== null) cancel(captured.timer);
      const active = captured.recorder;
      if (!recognize) captured.cancelled = true;
      setState(recognize ? "transcribing" : "idle");
      finishing = (async () => {
        // Yield once so a synchronous fake/native Stop cannot precede assignment.
        await Promise.resolve();
        if (captured.streaming) {
          await captured.closeAudio();
          stopTracks(captured.stream);
          if (!recognize || destroyed || captured.request !== generation) {
            await cancelStream(captured);
            return;
          }
          await captured.inFlight;
          if (destroyed || captured.cancelled || captured.request !== generation) {
            await cancelStream(captured);
            return;
          }
          if (!captured.failed) await drainStreaming(captured, true);
          if (captured.failed) await cancelStream(captured);
          return;
        }
        if (active.state !== "inactive") {
          await new Promise(resolve => {
            const done = () => { active.removeEventListener?.("stop", done); resolve(); };
            active.addEventListener("stop", done);
            try { active.stop(); } catch { done(); }
          });
        }
        stopTracks(captured.stream);
        if (!recognize || destroyed || captured.request !== generation) return;
        const type = active.mimeType || "audio/webm";
        const blob = new Blob(captured.chunks, { type });
        if (!blob.size) { onError?.("No speech detected. Try speaking closer to the microphone."); return; }
        if (blob.size > MAX_AUDIO_BYTES) { onError?.("The recording is too large."); return; }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (destroyed || captured.request !== generation) return;
        const result = await transcribe?.({ bytes, mime: type, language: captured.language });
        if (destroyed || captured.request !== generation) return;
        const text = typeof result?.text === "string" ? result.text.trim() : "";
        if (result?.ok && text) writeInput(text, captured);
        else if (result?.ok) onError?.("No speech detected. Try speaking closer to the microphone.");
        else onError?.(result?.errors?.[0]?.key || "Could not transcribe the audio.");
      })().catch(() => {
        if (!destroyed && captured.request === generation) onError?.("Could not transcribe the audio.");
      }).finally(async () => {
        stopTracks(captured.stream);
        if (captured.streaming && !captured.finalSent) await cancelStream(captured);
        input?.removeEventListener?.("input", captured.trackEdits);
        captured.chunks = [];
        captured.pending = [];
        if (capture === captured) capture = null;
        finishing = null;
        if (!destroyed) setState("idle");
      });
      return finishing;
    }

    function destroy() {
      destroyed = true;
      generation += 1;
      if (capture?.streaming) { capture.cancelled = true; void cancelStream(capture); }
      stopPreview();
      void stopRecording({ transcribe: false });
    }

    return {
      listDevices,
      previewDevice,
      stopPreview,
      startRecording,
      stopRecording,
      destroy,
      get recording() { return recording; },
      get busy() { return Boolean(recording || starting || finishing); },
      audioInputs,
      applyTranscript,
    };
  }

  const api = { audioInputs, applyTranscript, movedAnchor, mergeTranscript, pcmWave, previewLevel, recorderMime, speechLanguage, preferredLanguage, rememberLanguage, create, TIMESLICE_MS, STREAM_INTERVAL_SECONDS, MAX_STREAM_CHUNK_SECONDS, MAX_RECORDING_MS, MAX_AUDIO_BYTES };
  if (typeof window === "object" && window) window.YAAMChatDictation = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
