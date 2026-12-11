// Tier 2 room siren and Tier 1 speech output. Both are local: no network, no TTS
// cloud call, and they keep working when the phone has no signal.

export class RoomSiren {
  private carrier: OscillatorNode | null = null;
  private lfo: OscillatorNode | null = null;
  private gain: GainNode | null = null;

  constructor(private ctx: AudioContext) {}

  get playing(): boolean {
    return this.carrier !== null;
  }

  start(level = 0.35): void {
    if (this.carrier) return;
    const t = this.ctx.currentTime;
    const carrier = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const lfo = this.ctx.createOscillator();
    const depth = this.ctx.createGain();

    carrier.type = 'sawtooth';
    carrier.frequency.setValueAtTime(2100, t);
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(3.2, t);
    depth.gain.setValueAtTime(550, t);
    lfo.connect(depth).connect(carrier.frequency);

    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(level, t + 0.25);
    carrier.connect(gain).connect(this.ctx.destination);

    carrier.start(t);
    lfo.start(t);

    this.carrier = carrier;
    this.lfo = lfo;
    this.gain = gain;
  }

  stop(): void {
    if (!this.carrier) return;
    const t = this.ctx.currentTime;
    try {
      this.gain?.gain.cancelScheduledValues(t);
      this.gain?.gain.setValueAtTime(Math.max(this.gain.gain.value, 0.0001), t);
      this.gain?.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      this.carrier.stop(t + 0.15);
      this.lfo?.stop(t + 0.15);
    } catch {
      // already stopped
    }
    this.carrier = null;
    this.lfo = null;
    this.gain = null;
  }
}

let speechActive = false;
let speechEndedAt = 0;

export function isTtsBlocked(nowMs = Date.now(), tailMs = 250): boolean {
  if (speechActive) return true;
  if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis.speaking) {
    return true;
  }
  return speechEndedAt > 0 && nowMs - speechEndedAt < tailMs;
}

/** Speak the Tier 1 check-in with the platform voice. */
export function speak(text: string, lang = 'en-US'): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    const synth = window.speechSynthesis;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = 0.95;
    u.pitch = 1;
    u.volume = 1;
    speechActive = true;
    u.onend = () => {
      speechActive = false;
      speechEndedAt = Date.now();
    };
    u.onerror = () => {
      speechActive = false;
      speechEndedAt = Date.now();
    };
    synth.speak(u);
  } catch {
    speechActive = false;
  }
}

export function stopSpeech(): void {
  speechActive = false;
  speechEndedAt = Date.now();
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // ignore
  }
}
