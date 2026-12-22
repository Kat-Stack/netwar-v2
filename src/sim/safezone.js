import { CONFIG } from '../config.js';

export class SafezoneController {
  constructor(sim) {
    this.sim = sim;
    this.zone = null;
    this.cycleIndex = 0;
    this.spawnNext(Date.now());
  }

  spawnNext(now = Date.now()) {
    const hubs = this.sim.hubs;
    const hub = hubs.length ? hubs[this.cycleIndex % hubs.length] : { name: 'Central', x: this.sim.W / 2, y: this.sim.H / 2 };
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
      const t = Math.min(1, Math.max(0, (now - z.phaseStartedAt) / CONFIG.SAFEZONE_CLOSING_MS));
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
