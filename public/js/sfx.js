// Lightweight zero-asset Web Audio tactical SFX synthesizer (muteable from HUD).
class SoundEngine {
  constructor() {
    this.enabled = true;
    this.ctx = null;
    this._noiseBuf = null;
    this._unlocked = false;

    if (typeof window !== 'undefined') {
      const unlockHandler = () => {
        this._unlock();
        if (this.ctx && this.ctx.state === 'running') {
          window.removeEventListener('pointerdown', unlockHandler, true);
          window.removeEventListener('keydown', unlockHandler, true);
        }
      };
      window.addEventListener('pointerdown', unlockHandler, true);
      window.addEventListener('keydown', unlockHandler, true);
    }
  }

  _unlock() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx
        .resume()
        .then(() => {
          this._unlocked = this.ctx?.state === 'running';
        })
        .catch(() => {});
    } else if (this.ctx.state === 'running') {
      this._unlocked = true;
    }
  }

  _ensureCtx() {
    if (!this.enabled) return null;
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    if (this.ctx.state !== 'running') return null;
    return this.ctx;
  }

  _getNoiseBuffer(ctx) {
    if (this._noiseBuf && this._noiseBuf.sampleRate === ctx.sampleRate) {
      return this._noiseBuf;
    }
    const len = Math.floor(ctx.sampleRate * 0.85);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this._noiseBuf = buf;
    return buf;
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
    } else if (kind === 'breach') {
      // Heavy wall crunch: low sub thud + fractured masonry noise burst
      tone(138, 30, 0.34, 'sawtooth', 0.13, 0);
      tone(285, 68, 0.14, 'square', 0.06, 0.01);

      const noiseBuf = this._getNoiseBuffer(ctx);

      const crunchSrc = ctx.createBufferSource();
      crunchSrc.buffer = noiseBuf;
      const crunchFilter = ctx.createBiquadFilter();
      crunchFilter.type = 'bandpass';
      crunchFilter.Q.setValueAtTime(1.5, now);
      crunchFilter.frequency.setValueAtTime(980, now);
      crunchFilter.frequency.exponentialRampToValueAtTime(240, now + 0.26);
      const crunchGain = ctx.createGain();
      crunchGain.gain.setValueAtTime(0.0001, now);
      crunchGain.gain.linearRampToValueAtTime(0.15, now + 0.012);
      crunchGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
      crunchSrc.connect(crunchFilter).connect(crunchGain).connect(ctx.destination);
      crunchSrc.start(now);
      crunchSrc.stop(now + 0.3);

      // Pressurized water / ooze flood rush sweep
      const floodSrc = ctx.createBufferSource();
      floodSrc.buffer = noiseBuf;
      const floodFilter = ctx.createBiquadFilter();
      floodFilter.type = 'bandpass';
      floodFilter.Q.setValueAtTime(2.4, now + 0.07);
      floodFilter.frequency.setValueAtTime(210, now + 0.07);
      floodFilter.frequency.exponentialRampToValueAtTime(1480, now + 0.32);
      floodFilter.frequency.exponentialRampToValueAtTime(340, now + 0.72);
      const floodGain = ctx.createGain();
      floodGain.gain.setValueAtTime(0.0001, now + 0.07);
      floodGain.gain.linearRampToValueAtTime(0.11, now + 0.18);
      floodGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.74);
      floodSrc.connect(floodFilter).connect(floodGain).connect(ctx.destination);
      floodSrc.start(now + 0.07);
      floodSrc.stop(now + 0.76);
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
