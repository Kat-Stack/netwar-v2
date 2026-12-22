// Lightweight zero-asset Web Audio tactical SFX synthesizer (muteable from HUD).
class SoundEngine {
  constructor() {
    this.enabled = true;
    this.ctx = null;
  }

  _ensureCtx() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  toggle() {
    this.enabled = !this.enabled;
    return this.enabled;
  }

  play(kind) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    const tone = (freq, endFreq, dur, type = 'sine', gainVal = 0.08, delay = 0) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + delay);
      if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + delay + dur);
      g.gain.setValueAtTime(0.0001, now + delay);
      g.gain.linearRampToValueAtTime(gainVal, now + delay + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
      osc.connect(g).connect(ctx.destination);
      osc.start(now + delay);
      osc.stop(now + delay + dur + 0.02);
    };

    if (kind === 'clash') {
      tone(220, 165, 0.22, 'sawtooth', 0.06, 0);
      tone(330, 440, 0.28, 'triangle', 0.07, 0.12);
    } else if (kind === 'flag') {
      tone(523, 523, 0.12, 'triangle', 0.08, 0);
      tone(659, 659, 0.12, 'triangle', 0.08, 0.1);
      tone(784, 1046, 0.24, 'triangle', 0.09, 0.2);
    } else if (kind === 'boom') {
      tone(150, 38, 0.35, 'sawtooth', 0.09, 0);
    } else if (kind === 'boost') {
      tone(360, 720, 0.18, 'sine', 0.07, 0);
    } else if (kind === 'vote') {
      tone(440, 440, 0.11, 'sine', 0.07, 0);
      tone(587, 587, 0.16, 'sine', 0.07, 0.13);
    } else if (kind === 'safezone') {
      tone(310, 465, 0.25, 'sine', 0.06, 0);
    }
  }
}

export const sfx = new SoundEngine();
