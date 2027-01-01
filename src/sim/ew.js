import { CONFIG } from '../config.js';

/**
 * Electronic Warfare (EW) System — Arquilla & Ronfeldt Information Dominance.
 * - Signal Jammer ($45): Creates a 90s electronic fog zone (R=16) hiding your faction's
 *   Streamers & Troopers from ENEMY Satellite View & Ground Radar (counterplay: Bunker Buster!).
 * - Ghost Decoy ($25): Deploys a marching fake LIVE Streamer beacon (75s) that enemy factions
 *   see as a real streamer on their Satellite Map, Compass, and Radar — pure ambush bait!
 */
export class ElectronicWarfareSystem {
  constructor(sim) {
    this.sim = sim;
    this.jammers = [];
    this.decoys = [];
    this.nextId = 1;
  }

  reset() {
    this.jammers = [];
    this.decoys = [];
  }

  deployJammer({ x, y, factionId, ownerPlayerId = null, now = Date.now() }) {
    const activeForFac = this.jammers.filter((j) => j.factionId === factionId && j.expiresAt > now);
    if (activeForFac.length >= 1) {
      return { ok: false, reason: 'Your faction already has an active Signal Jammer!' };
    }
    const jammer = {
      id: `jam_${this.nextId++}`,
      x: Number(x.toFixed(3)),
      y: Number(y.toFixed(3)),
      radius: CONFIG.JAMMER_RADIUS || 16,
      factionId: Number(factionId),
      ownerPlayerId,
      createdAt: now,
      expiresAt: now + (CONFIG.JAMMER_DURATION_MS || 90_000)
    };
    this.jammers.push(jammer);
    return { ok: true, jammer };
  }

  deployDecoy({ x, y, factionId, ownerPlayerId = null, handle = null, now = Date.now() }) {
    const activeForFac = this.decoys.filter((d) => d.factionId === factionId && d.expiresAt > now);
    if (activeForFac.length >= 2) {
      return { ok: false, reason: 'Max 2 active Ghost Decoys per faction!' };
    }
    // Give the decoy a believable marching heading toward a nearby random playable cell
    const ang = Math.random() * Math.PI * 2;
    const rawTx = x + Math.cos(ang) * 24;
    const rawTy = y + Math.sin(ang) * 24;
    const dest = this.sim.snapToPlayableLand(rawTx, rawTy);
    const callsign = handle || `Ghost_${this.nextId}`;

    const decoy = {
      id: `dec_${this.nextId++}`,
      handle: String(callsign).slice(0, 20),
      faction_id: Number(factionId),
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      targetX: dest.x,
      targetY: dest.y,
      ownerPlayerId,
      createdAt: now,
      expiresAt: now + (CONFIG.DECOY_DURATION_MS || 75_000)
    };
    this.decoys.push(decoy);
    return { ok: true, decoy };
  }

  destroyJammersNear(x, y, radius = 6, onlyFactionId = null) {
    const before = this.jammers.length;
    this.jammers = this.jammers.filter((j) => {
      if (onlyFactionId != null && j.factionId !== onlyFactionId) return true;
      return Math.hypot(j.x - x, j.y - y) > radius + 3;
    });
    return before - this.jammers.length;
  }

  /**
   * Returns true if a unit belonging to `unitFactionId` at (x, y) is concealed from
   * `viewerFactionId` by an active friendly Signal Jammer.
   * Spectators (`viewerFactionId == null`) always see through Jammers for broadcast drama!
   */
  isJammedForViewer(x, y, unitFactionId, viewerFactionId, now = Date.now()) {
    if (viewerFactionId == null || viewerFactionId === unitFactionId) return false;
    for (const j of this.jammers) {
      if (j.expiresAt <= now) continue;
      if (j.factionId !== unitFactionId) continue;
      if (Math.hypot(x - j.x, y - j.y) <= j.radius) return true;
    }
    return false;
  }

  step(now = Date.now()) {
    this.jammers = this.jammers.filter((j) => j.expiresAt > now);
    this.decoys = this.decoys.filter((d) => d.expiresAt > now);

    const stepDist = Math.max(0.03, CONFIG.BASE_SPEED * 1.15);
    for (const d of this.decoys) {
      if (d.targetX == null || d.targetY == null) continue;
      const dx = d.targetX - d.x;
      const dy = d.targetY - d.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= stepDist) {
        d.x = d.targetX;
        d.y = d.targetY;
        const ang = Math.random() * Math.PI * 2;
        const next = this.sim.snapToPlayableLand(d.x + Math.cos(ang) * 18, d.y + Math.sin(ang) * 18);
        d.targetX = next.x;
        d.targetY = next.y;
      } else {
        d.x = Number((d.x + (dx / dist) * stepDist).toFixed(4));
        d.y = Number((d.y + (dy / dist) * stepDist).toFixed(4));
      }
    }
  }

  getPublicJammers() {
    return this.jammers.map((j) => ({
      id: j.id,
      x: j.x,
      y: j.y,
      radius: j.radius,
      factionId: j.factionId,
      expiresAt: j.expiresAt
    }));
  }

  /**
   * Build decoy streamer entries tailored to the viewer's faction:
   * - Enemy faction sees a convincing fake LIVE streamer (no `isDecoy` flag!)
   * - Own faction & Spectators see `isDecoy: true` (`👻 DECOY`)
   */
  getDecoysForViewer(viewerFactionId = null) {
    return this.decoys.map((d) => {
      const revealAsDecoy = viewerFactionId == null || viewerFactionId === d.faction_id;
      return {
        id: d.id,
        handle: d.handle,
        role: 'streamer',
        faction_id: d.faction_id,
        x: d.x,
        y: d.y,
        targetX: d.targetX,
        targetY: d.targetY,
        is_bot: false,
        presence: 'live',
        isLive: true,
        hasFlag: true,
        stolenFlags: [],
        gangCount: 0,
        gangMult: 1.0,
        chatHype: 0,
        isDecoy: revealAsDecoy
      };
    });
  }
}
