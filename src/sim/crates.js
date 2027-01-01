import { CONFIG } from '../config.js';

/**
 * SafeZone-style Live Supply Crates / Care Packages.
 * Drops glowing golden crates inside the active Frontier.
 * Players CANNOT ninja-claim a crate in a conflict zone:
 *   1. No rival LIVE streamer contesting within CRATE_CONTEST_STREAMER_RADIUS (6 cells)
 *   2. Zero hostile goo inside CRATE_CLAIM_RADIUS (4 cells)
 *   3. Claimer's faction must own >= 75% of playable land cells inside CRATE_CLAIM_RADIUS
 */
export class CrateController {
  constructor(sim) {
    this.sim = sim;
    this.crates = [];
    this.nextId = 1;
    this.lastSpawnAt = 0;
  }

  reset() {
    this.crates = [];
    this.lastSpawnAt = 0;
  }

  getSpawnIntervalMs() {
    return CONFIG.PACING === 'blitz' ? 35_000 : 4 * 60_000;
  }

  /**
   * Measure territory control and conflict around (cx, cy) for `factionId`.
   */
  evaluateZoneControl(cx, cy, factionId, liveStreamers = []) {
    const R = CONFIG.CRATE_CLAIM_RADIUS || 4;
    const rSq = R * R;
    const gx = Math.round(cx);
    const gy = Math.round(cy);

    let playableCells = 0;
    let ownCells = 0;
    let enemyCells = 0;
    const facCounts = {};

    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        if (dx * dx + dy * dy > rSq) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 0 || nx >= this.sim.W || ny < 0 || ny >= this.sim.H) continue;
        const idx = ny * this.sim.W + nx;
        if (!this.sim.playable[idx]) continue;

        playableCells++;
        const f = this.sim.faction[idx];
        const amt = this.sim.ooze[idx];
        if (f > 0 && amt > 0.25) {
          facCounts[f] = (facCounts[f] || 0) + 1;
          if (factionId != null) {
            if (f === factionId) ownCells++;
            else enemyCells++;
          }
        }
      }
    }

    const activeFactions = Object.keys(facCounts).length;
    const contestR = CONFIG.CRATE_CONTEST_STREAMER_RADIUS || 6;
    const rivalStreamerNearby =
      factionId != null &&
      liveStreamers.some(
        (p) => p.faction_id !== factionId && Math.hypot(p.x - cx, p.y - cy) <= contestR
      );

    const ownershipRatio = playableCells > 0 ? ownCells / playableCells : 0;
    const neededRatio = CONFIG.CRATE_CLAIM_OWNERSHIP_RATIO || 0.75;
    const hasConflict = enemyCells > 0 || rivalStreamerNearby || activeFactions > 1;
    const canClaim = !hasConflict && ownershipRatio >= neededRatio;

    let reason = null;
    if (rivalStreamerNearby) reason = 'rival_nearby';
    else if (enemyCells > 0) reason = 'enemy_goo';
    else if (ownershipRatio < neededRatio) reason = 'need_territory';

    return {
      playableCells,
      ownCells,
      enemyCells,
      activeFactions,
      rivalStreamerNearby,
      ownershipRatio,
      controlPct: Math.round(ownershipRatio * 100),
      neededPct: Math.round(neededRatio * 100),
      hasConflict,
      canClaim,
      reason
    };
  }

  _refreshCrateStatus(crate, liveStreamers) {
    const R = CONFIG.CRATE_CLAIM_RADIUS || 4;
    const rSq = R * R;
    const gx = Math.round(crate.x);
    const gy = Math.round(crate.y);
    let playableCells = 0;
    const facCounts = {};

    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        if (dx * dx + dy * dy > rSq) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 0 || nx >= this.sim.W || ny < 0 || ny >= this.sim.H) continue;
        const idx = ny * this.sim.W + nx;
        if (!this.sim.playable[idx]) continue;
        playableCells++;
        const f = this.sim.faction[idx];
        if (f > 0 && this.sim.ooze[idx] > 0.25) {
          facCounts[f] = (facCounts[f] || 0) + 1;
        }
      }
    }

    const contestR = CONFIG.CRATE_CONTEST_STREAMER_RADIUS || 6;
    const nearbyFactions = new Set();
    for (const p of liveStreamers) {
      if (Math.hypot(p.x - crate.x, p.y - crate.y) <= contestR) {
        nearbyFactions.add(p.faction_id);
      }
    }

    const gooFactions = Object.keys(facCounts).map(Number);
    let leadingFactionId = 0;
    let leadCells = 0;
    for (const [fId, cnt] of Object.entries(facCounts)) {
      if (cnt > leadCells) {
        leadCells = cnt;
        leadingFactionId = Number(fId);
      }
    }

    const conflict = gooFactions.length > 1 || nearbyFactions.size > 1;
    crate.leadingFactionId = leadingFactionId;
    crate.controlPct = playableCells > 0 ? Math.round((leadCells / playableCells) * 100) : 0;
    crate.status = conflict ? 'contested' : crate.controlPct >= Math.round((CONFIG.CRATE_CLAIM_OWNERSHIP_RATIO || 0.75) * 100) ? 'ready' : 'unsecured';
  }

  pickSpawnLocation() {
    let pool = this.sim.playableCells;
    if (!pool || pool.length === 0) {
      const list = [];
      for (let y = 2; y < this.sim.H - 2; y++) {
        const row = y * this.sim.W;
        for (let x = 2; x < this.sim.W - 2; x++) {
          if (this.sim.playable[row + x]) list.push(row + x);
        }
      }
      pool = list;
    }

    if (pool.length > 0) {
      let best = null;
      let bestMinDist = -1;
      for (let tries = 0; tries < 80; tries++) {
        const idx = pool[Math.floor(Math.random() * pool.length)];
        const x = idx % this.sim.W;
        const y = Math.floor(idx / this.sim.W);
        if (x < 2 || x >= this.sim.W - 2 || y < 2 || y >= this.sim.H - 2) continue;
        let minDist = Infinity;
        for (const c of this.crates) {
          minDist = Math.min(minDist, Math.hypot(c.x - x, c.y - y));
        }
        if (minDist >= 16) return { x, y };
        if (minDist > bestMinDist) {
          bestMinDist = minDist;
          best = { x, y };
        }
      }
      if (best) return best;
    }

    const st = this.sim.frontierStages?.[0] || { cx: this.sim.W / 2, cy: this.sim.H / 2 };
    return this.sim.snapToPlayableLand(st.cx, st.cy);
  }

  spawnCrate(now = Date.now(), preferredPos = null) {
    if (this.crates.length >= 2) return null;

    const pos = preferredPos || this.pickSpawnLocation();

    const crate = {
      id: this.nextId++,
      x: pos.x,
      y: pos.y,
      label: 'Supply Crate',
      credits: 150,
      score: 100,
      status: 'unsecured',
      controlPct: 0,
      leadingFactionId: 0,
      spawnedAt: now,
      expiresAt: now + (CONFIG.PACING === 'blitz' ? 120_000 : 20 * 60_000)
    };
    this.crates.push(crate);
    this.lastSpawnAt = now;
    return crate;
  }

  step(state, { now = Date.now(), onSpawn, onClaim, onBlocked } = {}) {
    this.crates = this.crates.filter((c) => now < c.expiresAt);

    const liveStreamers = (state.players || []).filter(
      (p) => p.role === 'streamer' && p.x != null && (p.presence === 'live' || p.is_bot)
    );

    if (
      liveStreamers.length > 0 &&
      this.crates.length < 2 &&
      now - this.lastSpawnAt >= this.getSpawnIntervalMs()
    ) {
      const created = this.spawnCrate(now);
      if (created && onSpawn) onSpawn(created);
    }

    for (let i = this.crates.length - 1; i >= 0; i--) {
      const crate = this.crates[i];
      this._refreshCrateStatus(crate, liveStreamers);

      let claimer = null;
      for (const p of liveStreamers) {
        if (Math.hypot(p.x - crate.x, p.y - crate.y) > 3.5) continue;
        const evalRes = this.evaluateZoneControl(crate.x, crate.y, p.faction_id, liveStreamers);
        if (evalRes.canClaim) {
          claimer = p;
          break;
        } else if (onBlocked) {
          onBlocked(crate, p, evalRes);
        }
      }

      if (claimer) {
        this.crates.splice(i, 1);
        if (onClaim) onClaim(crate, claimer);
      }
    }
  }

  getPublic() {
    return this.crates.map((c) => ({
      id: c.id,
      x: c.x,
      y: c.y,
      label: c.label,
      credits: c.credits,
      status: c.status || 'unsecured',
      controlPct: c.controlPct || 0,
      leadingFactionId: c.leadingFactionId || 0,
      expiresAt: c.expiresAt
    }));
  }
}
