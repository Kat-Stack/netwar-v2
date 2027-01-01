import zlib from 'node:zlib';
import { buildMap } from '../maps/index.js';
import { CONFIG } from '../config.js';

/**
 * Rasterize a grid line segment (Bresenham) between (x1, y1) and (x2, y2).
 */
export function rasterizeLineCells(x1, y1, x2, y2) {
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    return [];
  }
  const cells = [];
  let cx = Math.round(x1);
  let cy = Math.round(y1);
  const tx = Math.round(x2);
  const ty = Math.round(y2);
  const dx = Math.abs(tx - cx);
  const dy = Math.abs(ty - cy);
  const sx = cx < tx ? 1 : -1;
  const sy = cy < ty ? 1 : -1;
  let err = dx - dy;

  let steps = 0;
  while (steps++ < 512) {
    cells.push([cx, cy]);
    if (cx === tx && cy === ty) break;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      cx += sx;
    }
    if (e2 < dx) {
      err += dx;
      cy += sy;
    }
  }
  return cells;
}

export function distToSegment(px, py, x1, y1, x2, y2) {
  if (x2 == null || y2 == null || (x1 === x2 && y1 === y2)) return Math.hypot(px - x1, py - y1);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Backwards-compatibility normalizer for legacy DB structure types.
 */
export function normalizeStructureType(type) {
  if (type === 'nullifier') return 'turret';
  if (type === 'shield' || type === 'relay') return 'beacon';
  if (type === 'sprayer') return 'mesh_node';
  return type;
}

export class FluidSim {
  constructor(mapPresetId = 'us', initialFrontierStage = null) {
    this.loadMap(mapPresetId, initialFrontierStage);
  }

  loadMap(mapPresetId, initialFrontierStage = null) {
    this.map = buildMap(mapPresetId);
    this.W = this.map.W;
    this.H = this.map.H;
    this.SIZE = this.map.SIZE;
    if (this.SIZE > 65535) {
      throw new Error(`Map grid ${this.W}x${this.H}=${this.SIZE} exceeds Uint16 index limit (65535)`);
    }
    this.land = this.map.land;
    this.terrain = this.map.terrain;
    this.hubs = this.map.hubs;
    this.frontierStages = this.map.frontierStages;

    // Uint16Array allows up to 65,535 factions
    this.ooze = new Float32Array(this.SIZE);
    this.faction = new Uint16Array(this.SIZE);
    this.nextOoze = new Float32Array(this.SIZE);
    this.nextFaction = new Uint16Array(this.SIZE);

    // Expanding Frontier ("The Stormwall") mask — strictly monotonic union of stages 0..frontierStage
    this.frontierMask = new Uint8Array(this.SIZE);
    this.playable = new Uint8Array(this.SIZE);
    this.playableCells = new Uint16Array(0);
    this.playableLandCells = 1;
    this.frontierStage = 0;

    // Per-tick engineering & physics fields
    this.wallHeight = new Float32Array(this.SIZE);
    this.turretDrain = new Float32Array(this.SIZE);
    this.turretDrainFac = new Uint16Array(this.SIZE);
    this.homeShieldFac = new Uint16Array(this.SIZE);
    this.breachBoostTicks = new Uint8Array(this.SIZE);

    const maxStage = Math.max(0, this.frontierStages.length - 1);
    const stage = initialFrontierStage == null ? 0 : Math.max(0, Math.min(maxStage, Number(initialFrontierStage)));
    this.setFrontierStage(stage);
  }

  /**
   * Monotonic union-of-ellipses Frontier mask.
   * Locked cells act as impermeable Stormwalls: zero goo leaks, and expanding the frontier
   * lifts the walls outward while preserving 100% of existing goo, walls, and structures!
   */
  setFrontierStage(stageIndex) {
    const maxStage = Math.max(0, this.frontierStages.length - 1);
    const clamped = Math.max(0, Math.min(maxStage, Math.floor(Number(stageIndex) || 0)));
    this.frontierStage = clamped;

    const activeStages = this.frontierStages.slice(0, clamped + 1);
    const isFull = activeStages.some((st) => st.fullMap);

    if (isFull) {
      this.frontierMask.fill(1);
    } else {
      this.frontierMask.fill(0);
      for (let y = 0; y < this.H; y++) {
        const row = y * this.W;
        for (let x = 0; x < this.W; x++) {
          for (let s = 0; s < activeStages.length; s++) {
            const st = activeStages[s];
            const dx = (x - st.cx) / Math.max(1, st.rx);
            const dy = (y - st.cy) / Math.max(1, st.ry);
            if (dx * dx + dy * dy <= 1.0) {
              this.frontierMask[row + x] = 1;
              break;
            }
          }
        }
      }
    }

    const playableList = [];
    for (let i = 0; i < this.SIZE; i++) {
      const p = this.land[i] && this.frontierMask[i] ? 1 : 0;
      this.playable[i] = p;
      if (p) playableList.push(i);
    }
    this.playableCells = Uint16Array.from(playableList);
    this.playableLandCells = Math.max(1, playableList.length);

    for (const hub of this.hubs) {
      hub.unlocked = Boolean(this.playable[hub.y * this.W + hub.x]);
    }

    return this.getFrontierPublic();
  }

  getFrontierPublic() {
    const maxStage = Math.max(0, this.frontierStages.length - 1);
    const cur = this.frontierStages[this.frontierStage] || this.frontierStages[0];
    const next = this.frontierStages[this.frontierStage + 1] || null;
    const activeStages = this.frontierStages.slice(0, this.frontierStage + 1);
    const fullMap = activeStages.some((st) => st.fullMap);
    const unlockPct = Math.min(100, Math.round((this.playableLandCells / this.map.totalLandCells) * 100));

    return {
      stage: this.frontierStage,
      maxStage,
      name: cur?.name || 'Full Theater',
      fullMap,
      unlockPct,
      playableLandCells: this.playableLandCells,
      totalLandCells: this.map.totalLandCells,
      nextUnlock: next ? { name: next.name, minDay: next.minDay, minStreamers: next.minStreamers } : null,
      activeEllipses: activeStages.map((st) => ({
        cx: st.cx,
        cy: st.cy,
        rx: st.rx,
        ry: st.ry,
        fullMap: Boolean(st.fullMap)
      }))
    };
  }

  isPlayable(x, y) {
    const gx = Math.round(x);
    const gy = Math.round(y);
    if (gx < 0 || gx >= this.W || gy < 0 || gy >= this.H) return false;
    return this.playable[gy * this.W + gx] === 1;
  }

  snapToPlayableLand(x, y) {
    return this.map.snapToMask(x, y, this.playable);
  }

  getUnlockedHubs() {
    return this.hubs.filter((h) => h.unlocked);
  }

  getTotalOozeMass(factionId = null) {
    let sum = 0;
    for (let i = 0; i < this.SIZE; i++) {
      if (this.ooze[i] > 0 && (factionId == null || this.faction[i] === factionId)) {
        sum += this.ooze[i];
      }
    }
    return sum;
  }

  getFactionCellCounts() {
    const counts = {};
    for (let i = 0; i < this.SIZE; i++) {
      if (this.ooze[i] > 0.04 && this.faction[i] > 0) {
        counts[this.faction[i]] = (counts[this.faction[i]] || 0) + 1;
      }
    }
    return counts;
  }

  getLocalOozeStrength(x, y, factionId, radius = 6) {
    let sum = 0;
    const gx = Math.round(x);
    const gy = Math.round(y);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
        const idx = ny * this.W + nx;
        if (this.faction[idx] === factionId) sum += this.ooze[idx];
      }
    }
    return sum;
  }

  getHostileOozeAt(x, y, ownFactionId, arePactAllies = null) {
    const gx = Math.max(0, Math.min(this.W - 1, Math.round(x)));
    const gy = Math.max(0, Math.min(this.H - 1, Math.round(y)));
    const idx = gy * this.W + gx;
    const fac = this.faction[idx];
    if (fac !== 0 && fac !== ownFactionId) {
      if (arePactAllies && arePactAllies(fac, ownFactionId)) return 0;
      return this.ooze[idx];
    }
    return 0;
  }

  hasWallAt(x, y) {
    const gx = Math.max(0, Math.min(this.W - 1, Math.round(x)));
    const gy = Math.max(0, Math.min(this.H - 1, Math.round(y)));
    return this.wallHeight[gy * this.W + gx] > 0;
  }

  isProtectedByBeacon(x, y, factionId, structures) {
    const R = 7;
    for (const s of structures || []) {
      if (normalizeStructureType(s.type) !== 'beacon') continue;
      if (s.factionId !== factionId) continue;
      if (Math.hypot(x - s.x, y - s.y) <= R) return true;
    }
    return false;
  }

  _rebuildWallHeight(structures) {
    this.wallHeight.fill(0);
    const wallH = CONFIG.WALL_BARRIER_HEIGHT || 20.0;

    for (const s of structures || []) {
      if (s.type !== 'wall') continue;
      const x1 = s.x;
      const y1 = s.y;
      const x2 = s.x2 != null ? s.x2 : s.x;
      const y2 = s.y2 != null ? s.y2 : s.y;
      const line = rasterizeLineCells(x1, y1, x2, y2);

      for (const [cx, cy] of line) {
        // 2x2 diagonal seal so diagonal walls never leak through 4-neighbor corners!
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
            const idx = ny * this.W + nx;
            if (this.wallHeight[idx] < wallH) this.wallHeight[idx] = wallH;
          }
        }
      }
    }
  }

  _addNextOoze(idx, fac, amt, arePactAllies = null) {
    if (amt <= 0) return true;
    if (this.nextFaction[idx] === fac || this.nextOoze[idx] <= 0.00001) {
      this.nextFaction[idx] = fac;
      this.nextOoze[idx] += amt;
      return true;
    }
    if (arePactAllies && arePactAllies(this.nextFaction[idx], fac)) {
      return false;
    }
    if (amt > this.nextOoze[idx]) {
      this.nextOoze[idx] = amt - this.nextOoze[idx];
      this.nextFaction[idx] = fac;
    } else {
      this.nextOoze[idx] -= amt;
      if (this.nextOoze[idx] <= 0.00001) {
        this.nextOoze[idx] = 0;
        this.nextFaction[idx] = 0;
      }
    }
    return true;
  }

  /**
   * Build Resting Home Core Shield (radius 4) so offline streamers can't wake up completely deleted.
   * Extracted so server.js can invoke this before troopers.step() to avoid 1-tick stale shields.
   */
  rebuildHomeShields(state) {
    this.homeShieldFac.fill(0);
    const players = state?.players || [];
    for (const p of players) {
      if (p.role !== 'streamer' || p.x == null || p.y == null) continue;
      const isLive = p.presence === 'live' || p.is_bot;
      if (isLive) continue;
      const gx = Math.round(p.x);
      const gy = Math.round(p.y);
      const R = 4;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
          const idx = ny * this.W + nx;
          if (this.playable[idx]) this.homeShieldFac[idx] = p.faction_id;
        }
      }
    }
  }

  /**
   * Step the conserved Creeper World fluid simulation.
   * Goo NEVER passively decays or leaks across coastlines or the Stormwall Frontier;
   * it only changes through emission, rival goo combat, Turrets/Aegis Domes, or Bunker Busters.
   */
  step(
    state,
    {
      safezone = null,
      externalMultipliers = {},
      underdogGooMults = {},
      arePactAllies = null,
      onMeshFlip = null,
      onStructureDestroyed = null,
      onHubFlip = null
    } = {}
  ) {
    const now = Date.now();
    const structures = state.structures || [];
    const players = state.players || [];

    // 0. Rebuild Wall barrier elevation map
    this._rebuildWallHeight(structures);

    // 1. Update unlocked City Hub ownership
    for (const hub of this.hubs) {
      if (!hub.unlocked) {
        hub.ownerFactionId = 0;
        continue;
      }
      const idx = hub.y * this.W + hub.x;
      const nextOwner = this.ooze[idx] > 0.4 ? this.faction[idx] : 0;
      if (nextOwner !== hub.ownerFactionId) {
        const prevOwner = hub.ownerFactionId;
        hub.ownerFactionId = nextOwner;
        if (onHubFlip && nextOwner > 0) onHubFlip(hub, prevOwner, nextOwner);
      }
    }

    // Track which factions currently have at least one LIVE streamer & compute overextension throttle
    const liveFactions = new Set();
    for (const p of players) {
      if (p.role === 'streamer' && p.x != null && (p.presence === 'live' || p.is_bot)) {
        liveFactions.add(p.faction_id);
      }
    }

    const cellCounts = this.getFactionCellCounts();
    const activeFactionCount = Math.max(2, Object.keys(cellCounts).length || liveFactions.size || 2);
    const fairShare = 1 / activeFactionCount;
    const overThreshold = Math.max(0.35, fairShare * 1.4);

    // Build Resting Home Core Shield (radius 4) so offline streamers can't wake up completely deleted
    this.rebuildHomeShields(state);

    // Count active 10-minute Flag-Steal Goo Hijacks per conqueror so logging off can't deny the siphon!
    const activeHijacksByPlayer = {};
    for (const p of players) {
      if (p.gooHijackedByPlayerId && p.gooHijackedUntil && now < p.gooHijackedUntil) {
        activeHijacksByPlayer[p.gooHijackedByPlayerId] =
          (activeHijacksByPlayer[p.gooHijackedByPlayerId] || 0) + 1;
      }
    }

    // 2. Streamers = Living Mobile Emitter Nodes (LIVE = full output; RESTING = tiny anchor trickle only)
    for (const p of players) {
      if (p.role !== 'streamer' || p.x == null || p.y == null) continue;
      const gx = Math.round(p.x);
      const gy = Math.round(p.y);
      if (gx < 0 || gx >= this.W || gy < 0 || gy >= this.H) continue;
      const idx = gy * this.W + gx;
      if (!this.playable[idx]) continue;

      const isLive = p.presence === 'live' || p.is_bot;
      const isHijacked = Boolean(p.gooHijackedByFactionId && p.gooHijackedUntil && now < p.gooHijackedUntil);
      const emitFacId = isHijacked ? p.gooHijackedByFactionId : p.faction_id;

      if (!isLive) {
        // Resting anchor: holds own tile lightly up to 3.5 depth, never expands borders while sleeping!
        if (!isHijacked && (this.faction[idx] === p.faction_id || this.ooze[idx] <= 0.001)) {
          this.faction[idx] = p.faction_id;
          if (this.ooze[idx] < 3.5) {
            this.ooze[idx] = Math.min(3.5, this.ooze[idx] + 0.25);
          }
        }
        continue;
      }

      // LIVE streamer emission with transparent, anti-snowball multipliers
      const extMult = externalMultipliers[emitFacId] || 1.0;
      const gangMult = p.gangMult || 1.0;
      const irlMult = p.irlBoost || 1.0;
      const trophyMult = 1.0 + (p.stolenFlags?.length || 0) * CONFIG.FLAG_TROPHY_BONUS;
      const flagPenalty = p.hasFlag === false ? 0.75 : 1.0;
      const showdownMult = safezone && safezone.phase === 'SHOWDOWN' && p.inSafezone ? 1.5 : 1.0;
      const beaconMult = this.isProtectedByBeacon(gx, gy, emitFacId, structures) ? 1.35 : 1.0;
      const rebelMult = (p.rebelLiveTicks || 0) > 0 ? CONFIG.REBEL_GOO_MULT : 1.0;
      const underdogMult = underdogGooMults[emitFacId] || 1.0;

      const share = (cellCounts[emitFacId] || 0) / this.playableLandCells;
      const overextensionMult =
        share <= overThreshold ? 1.0 : Math.max(0.55, 1.0 - (share - overThreshold) * 1.1);

      if ((p.rebelLiveTicks || 0) > 0) p.rebelLiveTicks = Math.max(0, p.rebelLiveTicks - 1);

      // Conqueror also receives siphoned bonus production from up to 2 active 10-min hijacks!
      const siphonBonus = Math.min(2, activeHijacksByPlayer[p.id] || 0) * 1.8;

      const output =
        (2.9 + siphonBonus) *
        extMult *
        gangMult *
        irlMult *
        trophyMult *
        flagPenalty *
        showdownMult *
        beaconMult *
        rebelMult *
        underdogMult *
        overextensionMult;

      if (this.faction[idx] === emitFacId || this.ooze[idx] <= 0.001) {
        this.faction[idx] = emitFacId;
        this.ooze[idx] = Math.min(25, this.ooze[idx] + output);
      } else {
        this.ooze[idx] = Math.max(0, this.ooze[idx] - output);
        if (this.ooze[idx] === 0) this.faction[idx] = emitFacId;
      }
    }

    // 3. Structures: Wall, Turret (simple linear drain, cap 3.2/tick), Beacon, Shield Dome, Outpost (mesh_node)
    this.turretDrain.fill(0);
    this.turretDrainFac.fill(0);
    const destroyed = [];

    for (const s of structures) {
      // Check temporary structure expiration (e.g., Aegis Dome 45s)
      if (s.expiresAt && now >= s.expiresAt) {
        destroyed.push(s);
        continue;
      }

      const kind = normalizeStructureType(s.type);

      if (kind === 'mesh_node') {
        const totals = {};
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = s.x + dx;
            const ny = s.y + dy;
            if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
            const nIdx = ny * this.W + nx;
            if (this.faction[nIdx] > 0 && this.ooze[nIdx] > 0.1) {
              totals[this.faction[nIdx]] = (totals[this.faction[nIdx]] || 0) + this.ooze[nIdx];
            }
          }
        }
        let dominantFac = s.factionId;
        let maxAmt = 0;
        for (const [fId, amt] of Object.entries(totals)) {
          if (amt > maxAmt) {
            maxAmt = amt;
            dominantFac = Number(fId);
          }
        }
        if (dominantFac !== s.factionId) {
          s.factionId = dominantFac;
          if (onMeshFlip) onMeshFlip(s, dominantFac);
        }

        const idx = s.y * this.W + s.x;
        if (this.playable[idx] && dominantFac > 0) {
          if (this.faction[idx] === dominantFac || this.ooze[idx] <= 0.001) {
            this.faction[idx] = dominantFac;
            this.ooze[idx] = Math.min(25, this.ooze[idx] + 1.8);
          }
        }
      } else if (kind === 'turret') {
        const R = 6;
        const rSq = R * R;
        for (let dy = -R; dy <= R; dy++) {
          for (let dx = -R; dx <= R; dx++) {
            if (dx * dx + dy * dy > rSq) continue;
            const nx = s.x + dx;
            const ny = s.y + dy;
            if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
            const nIdx = ny * this.W + nx;
            if (this.faction[nIdx] !== 0 && this.faction[nIdx] !== s.factionId) {
              if (arePactAllies && arePactAllies(this.faction[nIdx], s.factionId)) continue;
              this.turretDrain[nIdx] = Math.min(3.2, this.turretDrain[nIdx] + 1.6);
              this.turretDrainFac[nIdx] = s.factionId;
            }
          }
        }
        // Flood overrun: deep enemy goo (>= 10) on the turret's own tile drowns it over ~4s
        const host = this.getHostileOozeAt(s.x, s.y, s.factionId, arePactAllies);
        if (host >= 10.0) {
          s.hp = (s.hp ?? 100) - 10;
          if (s.hp <= 0) destroyed.push(s);
        }
      } else if (kind === 'beacon') {
        // Frontline anchor trickle when at least 1 faction streamer is LIVE
        if (liveFactions.has(s.factionId)) {
          const idx = s.y * this.W + s.x;
          if (this.playable[idx] && (this.faction[idx] === s.factionId || this.ooze[idx] <= 0.001)) {
            this.faction[idx] = s.factionId;
            this.ooze[idx] = Math.min(25, this.ooze[idx] + 0.6);
          }
        }
        const host = this.getHostileOozeAt(s.x, s.y, s.factionId, arePactAllies);
        if (host >= 10.0) {
          s.hp = (s.hp ?? 120) - 10;
          if (s.hp <= 0) destroyed.push(s);
        }
      } else if (kind === 'shield_dome') {
        const R = 6;
        this._drainEnemyRadius(s.x, s.y, R, s.factionId, 2.5, arePactAllies);
      }
    }

    // Apply capped linear turret drain
    for (let i = 0; i < this.SIZE; i++) {
      const drain = this.turretDrain[i];
      if (drain > 0 && this.ooze[i] > 0) {
        this.ooze[i] = Math.max(0, this.ooze[i] - drain);
        if (this.ooze[i] === 0) this.faction[i] = 0;
      }
    }

    if (destroyed.length > 0 && onStructureDestroyed) {
      for (const s of destroyed) onStructureDestroyed(s);
    }

    // 4. Strictly Mass-Conserving Cellular Automata Fluid Flow (Terrain + Walls + Impermeable Frontier!)
    this.nextOoze.set(this.ooze);
    this.nextFaction.set(this.faction);

    const BASE_FLOW_RATE = 0.2;
    const COMBAT_PUSH = 0.12;

    for (let y = 1; y < this.H - 1; y++) {
      for (let x = 1; x < this.W - 1; x++) {
        const i = y * this.W + x;
        const amt = this.ooze[i];
        if (amt < 0.002) {
          if (this.breachBoostTicks[i] > 0) this.breachBoostTicks[i]--;
          continue;
        }

        const fac = this.faction[i];
        const totalH = this.terrain[i] + this.wallHeight[i] + amt;
        const neighbors = [i - 1, i + 1, i - this.W, i + this.W];

        const boosted = this.breachBoostTicks[i] > 0;
        const flowRate = boosted ? BASE_FLOW_RATE * 2.2 : BASE_FLOW_RATE;
        if (boosted) this.breachBoostTicks[i]--;

        const flows = [0, 0, 0, 0];
        let totalFlow = 0;

        for (let k = 0; k < 4; k++) {
          const n = neighbors[k];
          // Coastlines AND locked Frontier Stormwalls are strictly impermeable (zero mass lost!)
          if (!this.playable[n]) continue;

          // Resting streamer's Home Core (r=4) blocks hostile takeover while sleeping
          const shieldFac = this.homeShieldFac[n];
          if (shieldFac !== 0 && shieldFac !== fac) continue;

          const nFac = this.faction[n];
          const nTotalH = this.terrain[n] + this.wallHeight[n] + this.ooze[n];
          let flow = 0;

          if (nFac === 0 || nFac === fac) {
            if (totalH > nTotalH) {
              const headroom = nFac === fac ? Math.max(0, 25 - this.ooze[n]) : 25;
              flow = Math.min(amt * 0.22, headroom, (totalH - nTotalH) * flowRate);
            }
          } else if (arePactAllies && arePactAllies(fac, nFac)) {
            // Coalition Pact allies hold a peaceful shared border — zero goo wasted fighting each other!
            flow = 0;
          } else {
            // Hostile combat push respects wall barriers
            if (this.wallHeight[n] <= this.wallHeight[i] + amt) {
              const pressure = Math.max(0, totalH - nTotalH) * flowRate;
              flow = Math.min(amt * 0.22, pressure + Math.min(amt, COMBAT_PUSH));
            }
          }

          if (flow > 0.0005) {
            flows[k] = flow;
            totalFlow += flow;
          }
        }

        if (totalFlow > 0) {
          const clamp = totalFlow > amt * 0.92 ? (amt * 0.92) / totalFlow : 1.0;
          for (let k = 0; k < 4; k++) {
            if (flows[k] <= 0) continue;
            const actual = flows[k] * clamp;
            if (this._addNextOoze(neighbors[k], fac, actual, arePactAllies)) {
              this.nextOoze[i] = Math.max(0, this.nextOoze[i] - actual);
            }
          }
        }
      }
    }

    for (let i = 0; i < this.SIZE; i++) {
      if (this.nextOoze[i] < 0.0001) {
        this.ooze[i] = 0;
        this.faction[i] = 0;
      } else {
        this.ooze[i] = Math.min(25, this.nextOoze[i]);
        this.faction[i] = this.nextFaction[i];
      }
    }
  }

  /**
   * Precision Bunker Buster impact:
   * - Intercepted by an active Aegis Dome covering (bx, by)
   * - Damages enemy structures (halved inside friendly Beacon armor)
   * - Splits breached Walls around the crater and triggers a Hydrostatic Dam-Break Flood Impulse!
   */
  breachAt(bx, by, { radius = 4, oozeDmg = 10, structDmg = 100, structures = [], defenderFactionId = null } = {}) {
    const gx = Math.round(bx);
    const gy = Math.round(by);

    // 1. Check for Aegis Dome interception!
    const dome = structures.find(
      (s) =>
        s.type === 'shield_dome' &&
        (defenderFactionId == null || s.factionId === defenderFactionId) &&
        Math.hypot(gx - s.x, gy - s.y) <= 6
    );
    if (dome) {
      return {
        intercepted: true,
        interceptedDome: dome,
        breachedWalls: [],
        damagedStructures: [],
        destroyedStructures: [],
        floodedCells: 0
      };
    }

    // 2. Apply tactical goo blast (skip cells protected by Resting Home Shields)
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
        const idx = ny * this.W + nx;
        if (this.homeShieldFac[idx] !== 0) continue;
        if (defenderFactionId != null && this.faction[idx] !== 0 && this.faction[idx] !== defenderFactionId) continue;
        this.ooze[idx] = Math.max(0, this.ooze[idx] - oozeDmg);
        if (this.ooze[idx] === 0) this.faction[idx] = 0;
      }
    }

    // 3. Damage enemy structures & split breached Walls (no friendly fire when defenderFactionId is set!)
    const breachedWalls = [];
    const damagedStructures = [];
    const destroyedStructures = [];
    const gapRadius = Math.max(2.5, radius - 1);

    for (const s of structures) {
      if (s.type === 'shield_dome') continue;
      if (defenderFactionId != null && s.factionId !== defenderFactionId) continue;
      const dist = distToSegment(gx, gy, s.x, s.y, s.x2, s.y2);
      if (dist > radius + 0.5) continue;

      const armored =
        s.type !== 'beacon' && this.isProtectedByBeacon(s.x, s.y, s.factionId, structures);
      const effectiveDmg = armored ? Math.round(structDmg * 0.5) : structDmg;
      const curHp = s.hp ?? CONFIG.STRUCTURE_HP[normalizeStructureType(s.type)] ?? 100;
      s.hp = Math.max(0, curHp - effectiveDmg);

      if (s.hp > 0) {
        damagedStructures.push(s);
        continue;
      }

      if (s.type === 'wall') {
        const line = rasterizeLineCells(s.x, s.y, s.x2 ?? s.x, s.y2 ?? s.y);
        const stubs = [];
        let run = [];
        for (const pt of line) {
          if (Math.hypot(pt[0] - gx, pt[1] - gy) > gapRadius) {
            run.push(pt);
          } else {
            if (run.length >= 2) {
              stubs.push({
                x: run[0][0],
                y: run[0][1],
                x2: run[run.length - 1][0],
                y2: run[run.length - 1][1]
              });
            }
            run = [];
          }
        }
        if (run.length >= 2) {
          stubs.push({
            x: run[0][0],
            y: run[0][1],
            x2: run[run.length - 1][0],
            y2: run[run.length - 1][1]
          });
        }
        breachedWalls.push({ wall: s, stubs });
      } else {
        destroyedStructures.push(s);
      }
    }

    // 4. Hydrostatic Dam-Break Flood Impulse when any Wall breaches!
    let floodedCells = 0;
    if (breachedWalls.length > 0) {
      // Clear wallHeight in the blast gap immediately and supercharge flow through the breach
      const boostR = radius + 2;
      for (let dy = -boostR; dy <= boostR; dy++) {
        for (let dx = -boostR; dx <= boostR; dx++) {
          if (dx * dx + dy * dy > boostR * boostR) continue;
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
          const idx = ny * this.W + nx;
          if (!this.playable[idx]) continue;
          if (dx * dx + dy * dy <= gapRadius * gapRadius) {
            this.wallHeight[idx] = 0;
          }
          this.breachBoostTicks[idx] = 10; // 4 seconds of 2.2x torrential flood!
        }
      }

      // Immediately push 35% of dammed goo piled up right behind the blown wall into the gap!
      const scanR = radius + 3;
      const centerIdx = gy * this.W + gx;
      for (let dy = -scanR; dy <= scanR; dy++) {
        for (let dx = -scanR; dx <= scanR; dx++) {
          const dist = Math.hypot(dx, dy);
          if (dist < 1 || dist > scanR) continue;
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
          const idx = ny * this.W + nx;
          if (this.ooze[idx] >= 4.0 && this.faction[idx] > 0) {
            const fac = this.faction[idx];
            const surgeAmt = this.ooze[idx] * 0.35;
            // Push 1 step toward the breach hole
            const tx = Math.max(1, Math.min(this.W - 2, nx - Math.sign(dx)));
            const ty = Math.max(1, Math.min(this.H - 2, ny - Math.sign(dy)));
            const tIdx = ty * this.W + tx;
            const destIdx = this.playable[tIdx] ? tIdx : this.playable[centerIdx] ? centerIdx : idx;
            const destShield = this.homeShieldFac[destIdx];
            if (destIdx !== idx && (destShield === 0 || destShield === fac)) {
              this.ooze[idx] -= surgeAmt;
              if (this.faction[destIdx] === fac || this.ooze[destIdx] <= 0.01) {
                this.faction[destIdx] = fac;
                this.ooze[destIdx] = Math.min(25, this.ooze[destIdx] + surgeAmt);
              } else if (surgeAmt > this.ooze[destIdx]) {
                this.ooze[destIdx] = Math.min(25, surgeAmt - this.ooze[destIdx]);
                this.faction[destIdx] = fac;
              } else {
                this.ooze[destIdx] -= surgeAmt;
              }
              floodedCells++;
            }
          }
        }
      }
    }

    return {
      intercepted: false,
      interceptedDome: null,
      breachedWalls,
      damagedStructures,
      destroyedStructures,
      floodedCells
    };
  }

  _drainEnemyRadius(cx, cy, radius, ownFactionId, amount, arePactAllies = null) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
        const nIdx = ny * this.W + nx;
        if (this.faction[nIdx] !== 0 && this.faction[nIdx] !== ownFactionId) {
          if (arePactAllies && arePactAllies(this.faction[nIdx], ownFactionId)) continue;
          this.ooze[nIdx] = Math.max(0, this.ooze[nIdx] - amount);
          if (this.ooze[nIdx] === 0) this.faction[nIdx] = 0;
        }
      }
    }
  }

  getSparseTriples() {
    const out = [];
    for (let i = 0; i < this.SIZE; i++) {
      if (this.ooze[i] > 0.04 && this.faction[i] > 0) {
        const oozeByte = Math.max(1, Math.min(255, Math.round((this.ooze[i] / 25) * 255)));
        out.push(i, this.faction[i], oozeByte);
      }
    }
    return new Uint16Array(out);
  }

  /**
   * Compressed fluid state export (~10x smaller for 30-day Postgres/JSON persistence).
   */
  exportSnapshot() {
    const cells = [];
    for (let i = 0; i < this.SIZE; i++) {
      if (this.ooze[i] > 0.005 && this.faction[i] > 0) {
        cells.push(i, this.faction[i], Math.min(65535, Math.round(this.ooze[i] * 100)));
      }
    }
    const u16 = new Uint16Array(cells);
    const compressed = zlib
      .deflateSync(Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength))
      .toString('base64');
    return {
      mapId: this.map.id,
      W: this.W,
      H: this.H,
      frontierStage: this.frontierStage,
      cellCount: cells.length / 3,
      cellsDeflate: compressed
    };
  }

  importSnapshot(snap) {
    if (!snap || snap.mapId !== this.map.id) return false;
    const srcW = Number(snap.W);
    const srcH = Number(snap.H);
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) return false;

    let cells = null;
    if (snap.cellsDeflate) {
      try {
        const buf = zlib.inflateSync(Buffer.from(snap.cellsDeflate, 'base64'));
        cells = new Uint16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
      } catch (err) {
        console.warn('Failed to decompress fluid snapshot:', err.message);
        return false;
      }
    } else if (Array.isArray(snap.cells)) {
      cells = snap.cells;
    }
    if (!cells) return false;

    this.clearMap();
    if (snap.frontierStage != null) {
      this.setFrontierStage(snap.frontierStage);
    }

    if (srcW === this.W && srcH === this.H) {
      for (let k = 0; k + 2 < cells.length; k += 3) {
        const idx = cells[k];
        const facId = cells[k + 1];
        const amt = cells[k + 2] / 100;
        if (idx >= 0 && idx < this.SIZE && this.land[idx] && facId > 0 && amt > 0) {
          this.faction[idx] = facId;
          this.ooze[idx] = Math.min(25, amt);
        }
      }
      return true;
    }

    // Proportionally rescale legacy snapshot dimensions onto current playable grid
    const scaleX = this.W / srcW;
    const scaleY = this.H / srcH;
    for (let k = 0; k + 2 < cells.length; k += 3) {
      const srcIdx = cells[k];
      const facId = cells[k + 1];
      const amt = Math.min(25, cells[k + 2] / 100);
      if (facId <= 0 || amt <= 0) continue;
      const sx = srcIdx % srcW;
      const sy = Math.floor(srcIdx / srcW);
      if (sy < 0 || sy >= srcH) continue;

      const x0 = Math.max(0, Math.min(this.W - 1, Math.floor(sx * scaleX)));
      const x1 = Math.max(x0, Math.min(this.W - 1, Math.ceil((sx + 1) * scaleX) - 1));
      const y0 = Math.max(0, Math.min(this.H - 1, Math.floor(sy * scaleY)));
      const y1 = Math.max(y0, Math.min(this.H - 1, Math.ceil((sy + 1) * scaleY) - 1));

      for (let ty = y0; ty <= y1; ty++) {
        const row = ty * this.W;
        for (let tx = x0; tx <= x1; tx++) {
          const tIdx = row + tx;
          if (!this.playable[tIdx]) continue;
          if (this.ooze[tIdx] < amt) {
            this.faction[tIdx] = facId;
            this.ooze[tIdx] = amt;
          }
        }
      }
    }
    return true;
  }

  applySurge(
    x,
    y,
    factionId,
    radius = 4,
    amount = 10,
    { clearEnemyFirst = false, arePactAllies = null, respectHomeShield = false } = {}
  ) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(amount) || amount <= 0) return;
    const gx = Math.round(x);
    const gy = Math.round(y);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
        const idx = ny * this.W + nx;
        if (!this.playable[idx]) continue;
        if (respectHomeShield) {
          const shieldFac = this.homeShieldFac[idx];
          if (shieldFac !== 0 && shieldFac !== factionId) continue;
        }
        const curFac = this.faction[idx];
        if (arePactAllies && curFac !== 0 && curFac !== factionId && arePactAllies(curFac, factionId)) {
          continue;
        }
        if (clearEnemyFirst && curFac !== factionId) {
          this.ooze[idx] = 0;
          this.faction[idx] = 0;
        }
        if (this.faction[idx] === factionId || this.ooze[idx] <= 0.05) {
          this.faction[idx] = factionId;
          this.ooze[idx] = Math.min(25, this.ooze[idx] + amount);
        } else if (amount > this.ooze[idx]) {
          this.ooze[idx] = Math.min(25, amount - this.ooze[idx]);
          this.faction[idx] = factionId;
        } else {
          this.ooze[idx] -= amount;
        }
      }
    }
  }

  applyBlast(x, y, radius = 6, power = 500) {
    const gx = Math.round(x);
    const gy = Math.round(y);
    const oozeDmg = Math.min(25, power / 20);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
        const idx = ny * this.W + nx;
        this.ooze[idx] = Math.max(0, this.ooze[idx] - oozeDmg);
        if (this.ooze[idx] === 0) this.faction[idx] = 0;
      }
    }
  }

  convertFactionOoze(oldFactionId, newFactionId) {
    for (let i = 0; i < this.SIZE; i++) {
      if (this.faction[i] === oldFactionId) this.faction[i] = newFactionId;
    }
  }

  splitFactionOoze(oldFactionId, splinterSeeds) {
    if (!splinterSeeds.length) return;
    for (let i = 0; i < this.SIZE; i++) {
      if (this.faction[i] !== oldFactionId) continue;
      const x = i % this.W;
      const y = Math.floor(i / this.W);
      let bestFac = splinterSeeds[0].factionId;
      let bestDist = Infinity;
      for (const seed of splinterSeeds) {
        const d = (seed.x - x) ** 2 + (seed.y - y) ** 2;
        if (d < bestDist) {
          bestDist = d;
          bestFac = seed.factionId;
        }
      }
      this.faction[i] = bestFac;
    }
  }

  clearMap() {
    this.ooze.fill(0);
    this.faction.fill(0);
    this.nextOoze.fill(0);
    this.nextFaction.fill(0);
    this.wallHeight.fill(0);
    this.turretDrain.fill(0);
    this.homeShieldFac.fill(0);
    this.breachBoostTicks.fill(0);
    for (const hub of this.hubs) hub.ownerFactionId = 0;
  }
}
