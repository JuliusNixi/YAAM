// Capture runs on the audio thread. Only short transferable PCM buffers cross
// into the renderer; inference and session history stay outside the UI process.
class YAAMDictationPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(4096);
    this.used = 0;
    this.port.onmessage = event => {
      if (event.data?.type === "flush") {
        this.flush();
        this.port.postMessage({ type: "flush" });
      }
    };
  }

  flush() {
    if (!this.used) return;
    const samples = this.used === this.buffer.length ? this.buffer : this.buffer.slice(0, this.used);
    this.port.postMessage({ samples }, [samples.buffer]);
    this.buffer = new Float32Array(4096);
    this.used = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const count = channels[0].length;
    for (let i = 0; i < count; i += 1) {
      let mono = 0;
      for (const channel of channels) mono += channel[i] || 0;
      this.buffer[this.used++] = mono / channels.length;
      if (this.used === this.buffer.length) this.flush();
    }
    return true;
  }
}

registerProcessor("YAAM-dictation-pcm", YAAMDictationPCM);
