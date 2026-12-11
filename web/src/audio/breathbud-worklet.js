// BreathBud AudioWorklet: 8 x 128-sample render quanta -> one 1024-sample WASM
// frame. This file is loaded with `audioWorklet.addModule()`, so it must stay a
// self-contained ES module: no imports, no wasm-bindgen, no TextDecoder.
//
// Everything on the hot path uses pre-allocated buffers. The telemetry message
// object and its typed arrays are created once in the constructor and reused;
// `postMessage` clones them, so no transfer list is passed.
//
// The same file is imported by Vitest, which is why the pure framing helpers are
// exported and the processor registers only when a worklet scope exists.

export const FRAME_N = 1024;
export const QUANTUM = 128;
export const QUANTA_PER_FRAME = FRAME_N / QUANTUM;
export const WATERFALL_BINS = 512;
export const WAVEFORM_LEN = 256;
export const TELEM_LEN = 40;

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);

/** Accumulates render quanta into one engine frame, then serves TX quanta back. */
export class FrameFramer {
  constructor(frameN = FRAME_N, quantum = QUANTUM) {
    if (frameN % quantum !== 0) throw new Error('frameN must be a multiple of quantum');
    this.frameN = frameN;
    this.quantum = quantum;
    this.rx = new Float32Array(frameN);
    this.tx = new Float32Array(frameN);
    this.writeAt = 0;
    this.readAt = frameN;
    this.frameCount = 0;
  }

  /** Copy one render quantum into the RX frame. True when the frame is full. */
  writeQuantum(input) {
    const q = this.quantum;
    const at = this.writeAt;
    if (input && input.length >= q) {
      for (let i = 0; i < q; i++) this.rx[at + i] = input[i];
    } else {
      for (let i = 0; i < q; i++) this.rx[at + i] = 0;
    }
    this.writeAt = at + q;
    if (this.writeAt >= this.frameN) {
      this.writeAt = 0;
      this.frameCount += 1;
      return true;
    }
    return false;
  }

  /** Load the 1024-sample TX frame the engine just produced. */
  loadTx(src) {
    if (!src || src.length < this.frameN) throw new Error('tx frame too short');
    for (let i = 0; i < this.frameN; i++) this.tx[i] = src[i];
    this.readAt = 0;
  }

  /** Copy the next render quantum of TX audio into the output channels. */
  readQuantum(left, right) {
    const q = this.quantum;
    const at = this.readAt;
    if (!left || at + q > this.frameN) {
      if (left) left.fill(0);
      if (right) right.fill(0);
      this.readAt = this.frameN;
      return;
    }
    for (let i = 0; i < q; i++) {
      const v = this.tx[at + i];
      left[i] = v;
      if (right) right[i] = v;
    }
    this.readAt = at + q;
  }

  reset() {
    this.rx.fill(0);
    this.tx.fill(0);
    this.writeAt = 0;
    this.readAt = this.frameN;
    this.frameCount = 0;
  }
}

/** Returns true once every `every` frames. */
export class TelemetryThrottle {
  constructor(every = 2) {
    this.every = Math.max(1, Math.floor(every));
    this.count = 0;
  }

  tick() {
    this.count += 1;
    if (this.count >= this.every) {
      this.count = 0;
      return true;
    }
    return false;
  }
}

const ProcessorBase =
  typeof AudioWorkletProcessor !== 'undefined'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { postMessage() {}, onmessage: null };
        }
      };

export class BreathBudProcessor extends ProcessorBase {
  constructor() {
    super();
    this.framer = new FrameFramer(FRAME_N, QUANTUM);
    this.throttle = new TelemetryThrottle(2);
    this.exp = null;
    this.memBuf = null;
    this.rx = null;
    this.tx = null;
    this.telem = null;
    this.wf = null;
    this.wave = null;
    this.running = false;
    this.frames = 0;
    this.frameMs = 0;
    this.micRms = 0;
    this.pendingEvent = 0;
    // Stage 4 passive tap: a dedicated port straight to the bioacoustics
    // worker. The buffer is allocated once so `process()` never allocates.
    this.tapPort = null;
    this.tapBuf = new Float32Array(FRAME_N);
    this.msg = {
      type: 'frame',
      t: new Float32Array(TELEM_LEN),
      w: new Float32Array(WATERFALL_BINS),
      wave: new Float32Array(WAVEFORM_LEN),
      frameMs: 0,
      micRms: 0,
      frames: 0,
    };
    this.port.onmessage = (e) => {
      this.onMessage(e.data, e.ports);
    };
    this.port.postMessage({ type: 'boot', sampleRate: this.sampleRate });
  }

  get sampleRate() {
    return typeof sampleRate === 'number' ? sampleRate : 48000;
  }

  async onMessage(m, ports) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'wasm') {
      try {
        const bytes = m.bytes;
        if (!(bytes instanceof ArrayBuffer)) throw new Error('wasm ArrayBuffer missing');
        const result = await WebAssembly.instantiate(bytes, {});
        this.exp = result.instance.exports;
        this.memBuf = null;
        this.refreshViews();
        this.port.postMessage({
          type: 'wasm-ready',
          abiVersion: this.exp.bb_abi_version(),
          frameN: this.exp.bb_frame_n(),
        });
      } catch (err) {
        this.port.postMessage({ type: 'error', message: `wasm load failed: ${String(err)}` });
      }
      return;
    }
    if (m.type === 'start') {
      if (!this.exp) {
        this.port.postMessage({ type: 'error', message: 'engine start before wasm load' });
        return;
      }
      try {
        const code = this.exp.bb_init(
          Math.round(m.sampleRate || this.sampleRate),
          m.mode === 'white_noise' ? 1 : 0,
          m.age | 0,
          m.fLow,
          m.fHigh,
          m.apneaSec,
          m.cpap ? 1 : 0,
        );
        if (code !== 0) {
          this.port.postMessage({ type: 'error', message: `bb_init rejected the config (${code})` });
          return;
        }
        this.memBuf = null;
        this.refreshViews();
        this.framer.reset();
        this.frames = 0;
        this.running = true;
        this.port.postMessage({ type: 'started', sampleRate: m.sampleRate || this.sampleRate });
      } catch (err) {
        this.port.postMessage({ type: 'error', message: `engine start failed: ${String(err)}` });
      }
      return;
    }
    if (m.type === 'stop') {
      this.running = false;
      this.framer.reset();
      return;
    }
    if (m.type === 'ack' && this.exp) {
      this.exp.bb_ack_ok();
      return;
    }
    if (m.type === 'imu' && this.exp) {
      this.exp.bb_set_imu(m.rms);
      return;
    }
    if (m.type === 'tap') {
      const port = m.port || (ports && ports[0]);
      if (port && typeof port.postMessage === 'function') this.tapPort = port;
      return;
    }
    if (m.type === 'passive' && this.exp) {
      this.exp.bb_set_passive_audio(
        m.g,
        m.ge ? 1 : 0,
        m.s,
        m.w,
        m.c,
        m.ce ? 1 : 0,
        m.gate ? 1 : 0,
        m.drop,
        m.rec ? 1 : 0,
        m.leak ? 1 : 0,
        m.hw,
        m.hh ? 1 : 0,
      );
    }
  }

  /** Recreate typed-array views if the WASM heap moved. */
  refreshViews() {
    if (!this.exp) return;
    const buf = this.exp.memory.buffer;
    if (buf === this.memBuf && this.rx) return;
    this.memBuf = buf;
    this.rx = new Float32Array(buf, this.exp.bb_rx_ptr(), FRAME_N);
    this.tx = new Float32Array(buf, this.exp.bb_tx_ptr(), FRAME_N);
    this.telem = new Float32Array(buf, this.exp.bb_telemetry_ptr(), TELEM_LEN);
    this.wf = new Float32Array(buf, this.exp.bb_waterfall_ptr(), WATERFALL_BINS);
    this.wave = new Float32Array(buf, this.exp.bb_waveform_ptr(), WAVEFORM_LEN);
  }

  process(inputs, outputs) {
    const out = outputs && outputs[0] ? outputs[0] : null;
    const left = out ? out[0] : null;
    const right = out && out.length > 1 ? out[1] : null;

    if (!this.running || !this.exp) {
      if (left) left.fill(0);
      if (right) right.fill(0);
      return true;
    }

    const chans = inputs && inputs[0] ? inputs[0] : null;
    const inQ = chans && chans[0] && chans[0].length ? chans[0] : null;

    if (this.framer.writeQuantum(inQ)) {
      this.refreshViews();

      let acc = 0;
      const rxSrc = this.framer.rx;
      for (let i = 0; i < FRAME_N; i++) acc += rxSrc[i] * rxSrc[i];
      this.micRms = Math.sqrt(acc / FRAME_N);

      const rx = this.rx;
      for (let i = 0; i < FRAME_N; i++) rx[i] = rxSrc[i];

      // Feed the passive tap straight from the worklet. This is a structured
      // clone over the dedicated port; no sample ever reaches the main thread.
      if (this.tapPort) {
        const tap = this.tapBuf;
        for (let i = 0; i < FRAME_N; i++) tap[i] = rxSrc[i];
        this.tapPort.postMessage(tap);
      }

      const t0 = now();
      const code = this.exp.bb_process_frame();
      const t1 = now();

      if (code === 0) {
        this.frames += 1;
        this.frameMs = t1 - t0;
        this.framer.loadTx(this.tx);

        const ev = this.telem ? Math.round(this.telem[2]) : 0;
        if (ev > 0) this.pendingEvent = ev;

        if (this.throttle.tick()) {
          const tel = this.telem;
          for (let i = 0; i < TELEM_LEN; i++) this.msg.t[i] = tel[i];
          if (this.msg.t[2] === 0 && this.pendingEvent !== 0) {
            this.msg.t[2] = this.pendingEvent;
          }
          this.pendingEvent = 0;
          const wf = this.wf;
          for (let i = 0; i < WATERFALL_BINS; i++) this.msg.w[i] = wf[i];
          const wave = this.wave;
          for (let i = 0; i < WAVEFORM_LEN; i++) this.msg.wave[i] = wave[i];
          this.msg.frameMs = this.frameMs;
          this.msg.micRms = this.micRms;
          this.msg.frames = this.frames;
          this.port.postMessage(this.msg);
        }
      }
    }

    this.framer.readQuantum(left, right);
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('breathbud-processor', BreathBudProcessor);
}
