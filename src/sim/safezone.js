import { CONFIG } from '../config.js';

export class SafezoneController {
  constructor(sim) {
    this.sim = sim;
    this.zone = null;
    this.cycleIndex = 0;
    this.spawnNext(Date.now());
  }

  spawnNext(now = Date.now()) {
    const unlocked =
      typeof this.sim.getUnlockedHubs === 'function' ? this.sim.getUnlockedHubs() : this.sim.hubs;
    let hub;
    if (unlocked.length) {
      hub = unlocked[this.cycleIndex % unlocked.length];
    } else {
      const st = this.sim.frontierStages?.[0];
      const pos = this.sim.snapToPlayableLand(st?.cx ?? this.sim.W / 2, st?.cy ?? this.sim.H / 2);
      hub = { name: st?.name || 'Central', x: pos.x, y: pos.y };
    }
    this.cycleIndex++;

    this.zone = {
      id: this.cycleIndex,
      hubName: hub.name,
      x: hub.x,
      y: hub.y,
      radius: CONFIG.SAFEZONE_START_RADIUS,
      startRadius: CONFIG.SAFEZONE_START_RADIUS,
      endRadius: CONFIG.SAFEZONE_END_RADIUS,
      phase: 'SANCTUARY', // SANCTUARY -> CLOSING -> SHOWDOWN
      phaseStartedAt: now,
      phaseEndsAt: now + CONFIG.SAFEZONE_SANCTUARY_MS
    };
  }

  exportState() {
    return this.zone ? { zone: { ...this.zone }, cycleIndex: this.cycleIndex } : null;
  }

  importState(saved) {
    if (!saved || !saved.zone) return false;
    const z = saved.zone;
    if (!Number.isFinite(z.x) || !Number.isFinite(z.y)) return false;
    const gx = Math.round(z.x);
    const gy = Math.round(z.y);
    if (gx < 0 || gx >= this.sim.W || gy < 0 || gy >= this.sim.H) {
      this.spawnNext(Date.now());
      return false;
    }
    // Ensure saved zone sits inside currently unlocked frontier; otherwise respawn cleanly
    if (typeof this.sim.isPlayable === 'function' && !this.sim.frontierMask[gy * this.sim.W + gx]) {
      this.spawnNext(Date.now());
      return false;
    }
    this.zone = { ...z };
    this.cycleIndex = Number(saved.cycleIndex || 1);
    return true;
  }

  step(now = Date.now()) {
    if (!this.zone) this.spawnNext(now);
    const z = this.zone;
    let phaseChanged = false;

    if (z.phase === 'SANCTUARY') {
      z.radius = z.startRadius;
      if (now >= z.phaseEndsAt) {
        z.phase = 'CLOSING';
        z.phaseStartedAt = now;
        z.phaseEndsAt = now + CONFIG.SAFEZONE_CLOSING_MS;
        phaseChanged = true;
      }
    } else if (z.phase === 'CLOSING') {
      const t = Math.min(1, Math.max(0, (now - z.phaseStartedAt) / Math.max(1, CONFIG.SAFEZONE_CLOSING_MS)));
      z.radius = z.startRadius + (z.endRadius - z.startRadius) * t;
      if (now >= z.phaseEndsAt) {
        z.phase = 'SHOWDOWN';
        z.radius = z.endRadius;
        z.phaseStartedAt = now;
        z.phaseEndsAt = now + CONFIG.SAFEZONE_SHOWDOWN_MS;
        phaseChanged = true;
      }
    } else if (z.phase === 'SHOWDOWN') {
      z.radius = z.endRadius;
      if (now >= z.phaseEndsAt) {
        this.spawnNext(now);
        phaseChanged = true;
      }
    }

    return { zone: this.zone, phaseChanged };
  }

  isInside(x, y) {
    if (!this.zone || x == null || y == null) return false;
    return Math.hypot(x - this.zone.x, y - this.zone.y) <= this.zone.radius;
  }

  isSanctuaryProtected(x, y) {
    if (!this.zone || this.zone.phase === 'SHOWDOWN') return false;
    return this.isInside(x, y);
  }

  getPublic() {
    if (!this.zone) return null;
    return {
      id: this.zone.id,
      hubName: this.zone.hubName,
      x: this.zone.x,
      y: this.zone.y,
      radius: Number(this.zone.radius.toFixed(2)),
      phase: this.zone.phase,
      phaseEndsAt: this.zone.phaseEndsAt
    };
  }
}
