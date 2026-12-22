import { buildMap } from '../maps/index.js';
import { CONFIG } from '../config.js';

/**
 * Rasterize a grid line segment (Bresenham) between (x1, y1) and (x2, y2).
 */
export function rasterizeLineCells(x1, y1, x2, y2) {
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

  while (true) {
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

export class FluidSim {
  constructor(mapPresetId = 'americas') {
    this.loadMap(mapPresetId);
  }

  loadMap(mapPresetId) {
    this.map = buildMap(mapPresetId);
    this.W = this.map.W;
    this.H = this.map.H;
    this.SIZE = this.map.SIZE;
    this.land = this.map.land;
    this.terrain = this.map.terrain;
    this.hubs = this.map.hubs;

    // Uint16Array allows up to 65,535 factions
    this.ooze = new Float32Array(this.SIZE);
    this.faction = new Uint16Array(this.SIZE);
    this.nextOoze = new Float32Array(this.SIZE);
    this.nextFaction = new Uint16Array(this.SIZE);

    // Per-tick enemy Nullifier stack count (0..6+) and Wall barrier elevation
    this.nullifierStacks = new Uint8Array(this.SIZE);
    this.wallHeight = new Float32Array(this.SIZE);
  }

  hasPerk(factionId, perkType) {
    return this.hubs.some((h) => h.ownerFactionId === factionId && h.perk === perkType);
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

  getHostileOozeAt(x, y, ownFactionId) {
    const gx = Math.max(0, Math.min(this.W - 1, Math.round(x)));
    const gy = Math.max(0, Math.min(this.H - 1, Math.round(y)));
    const idx = gy * this.W + gx;
    if (this.faction[idx] !== 0 && this.faction[idx] !== ownFactionId) {
      return this.ooze[idx];
    }
    return 0;
  }

  /**
   * Build the raised barrier height field from all `wall` structures.
   * Walls raise effective terrain by +18 (configurable), steering & channeling goo
   * between walls and natural mountain ranges without destroying any goo!
   */
  _rebuildWallHeight(structures) {
    this.wallHeight.fill(0);
    const wallH = CONFIG.WALL_BARRIER_HEIGHT || 18.0;

    for (const s of structures) {
      if (s.type !== 'wall') continue;
      const x1 = s.x;
      const y1 = s.y;
      const x2 = s.x2 != null ? s.x2 : s.x;
      const y2 = s.y2 != null ? s.y2 : s.y;
      const line = rasterizeLineCells(x1, y1, x2, y2);

      for (const [cx, cy] of line) {
        // 1-cell thick core + diagonal seal so diagonal walls never leak through 4-neighbor corners!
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

  _addNextOoze(idx, fac, amt) {
    if (amt <= 0) return;
    if (this.nextFaction[idx] === fac || this.nextOoze[idx] <= 0.00001) {
      this.nextFaction[idx] = fac;
      this.nextOoze[idx] += amt;
    } else if (amt > this.nextOoze[idx]) {
      this.nextOoze[idx] = amt - this.nextOoze[idx];
      this.nextFaction[idx] = fac;
    } else {
      this.nextOoze[idx] -= amt;
      if (this.nextOoze[idx] <= 0.00001) {
        this.nextOoze[idx] = 0;
        this.nextFaction[idx] = 0;
      }
    }
  }

  /**
   * Step the Creeper World fluid simulation.
   * Goo is STRICTLY CONSERVED — it never decays or leaks into oceans/storms on its own;
   * it only reduces when destroyed by rival goo combat, enemy Nullifiers, enemy Shields, or blasts.
   */
  step(state, { safezone = null, externalMultipliers = {}, onMeshFlip = null } = {}) {
    // 0. Rebuild Wall barrier elevation map
    this._rebuildWallHeight(state.structures || []);

    // 1. Update City Hub ownership
    for (const hub of this.hubs) {
      const idx = hub.y * this.W + hub.x;
      hub.ownerFactionId = this.ooze[idx] > 0.4 ? this.faction[idx] : 0;
    }

    // 2. Streamers = Living Mobile Emitter Nodes
    for (const p of state.players) {
      if (p.role !== 'streamer' || p.x == null || p.y == null) continue;
      const gx = Math.round(p.x);
      const gy = Math.round(p.y);
      if (gx < 0 || gx >= this.W || gy < 0 || gy >= this.H) continue;
      const idx = gy * this.W + gx;
      if (!this.land[idx]) continue;

      const extMult = externalMultipliers[p.faction_id] || 1.0;
      const logisticsMult = this.hasPerk(p.faction_id, 'logistics') ? 1.2 : 1.0;
      const gangMult = p.gangMult || 1.0;
      const irlMult = p.irlBoost || 1.0;
      const trophyMult = 1.0 + (p.stolenFlags?.length || 0) * 0.25;
      const flagPenalty = p.hasFlag ? 1.0 : 0.72;
      const showdownMult = safezone && safezone.phase === 'SHOWDOWN' && p.inSafezone ? 1.5 : 1.0;

      const output =
        2.9 * extMult * logisticsMult * gangMult * irlMult * trophyMult * flagPenalty * showdownMult;

      if (this.faction[idx] === p.faction_id || this.ooze[idx] <= 0.001) {
        this.faction[idx] = p.faction_id;
        this.ooze[idx] = Math.min(25, this.ooze[idx] + output);
      } else {
        this.ooze[idx] = Math.max(0, this.ooze[idx] - output);
        if (this.ooze[idx] === 0) this.faction[idx] = p.faction_id;
      }
    }

    // 3. Structures & 6-Stack Nullifier Suppression Map
    this.nullifierStacks.fill(0);
    const nullifiers = [];

    for (const s of state.structures) {
      const rangeBonus = this.hasPerk(s.factionId, 'highground') ? 2 : 0;

      if (s.type === 'mesh_node') {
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
        if (this.land[idx] && dominantFac > 0) {
          if (this.faction[idx] === dominantFac || this.ooze[idx] <= 0.001) {
            this.faction[idx] = dominantFac;
            this.ooze[idx] = Math.min(25, this.ooze[idx] + 2.3);
          }
        }
      } else if (s.type === 'nullifier') {
        nullifiers.push({ x: s.x, y: s.y, factionId: s.factionId, R: 7 + rangeBonus });
      } else if (s.type === 'shield') {
        const R = 5 + rangeBonus;
        this._drainEnemyRadius(s.x, s.y, R, s.factionId, 2.2);
      } else if (s.type === 'sprayer') {
        const idx = s.y * this.W + s.x;
        if (this.land[idx] && (this.faction[idx] === s.factionId || this.ooze[idx] <= 0.001)) {
          this.faction[idx] = s.factionId;
          this.ooze[idx] = Math.min(25, this.ooze[idx] + 1.9);
        }
      } else if (s.type === 'relay') {
        const R = 3 + Math.floor(rangeBonus / 2);
        for (let dy = -R; dy <= R; dy++) {
          for (let dx = -R; dx <= R; dx++) {
            if (dx * dx + dy * dy > R * R) continue;
            const nx = s.x + dx;
            const ny = s.y + dy;
            if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
            const nIdx = ny * this.W + nx;
            if (this.land[nIdx] && this.faction[nIdx] === s.factionId && this.ooze[nIdx] > 0.2) {
              this.ooze[nIdx] = Math.min(25, this.ooze[nIdx] + 0.35);
            }
          }
        }
      }
    }

    // Count overlapping enemy Nullifiers per cell -> apply 30 / 55 / 75 / 90 / 99 / 100% curve
    for (const nf of nullifiers) {
      const R = nf.R;
      const rSq = R * R;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > rSq) continue;
          const nx = nf.x + dx;
          const ny = nf.y + dy;
          if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
          const nIdx = ny * this.W + nx;
          if (this.faction[nIdx] !== 0 && this.faction[nIdx] !== nf.factionId) {
            if (this.nullifierStacks[nIdx] < 6) this.nullifierStacks[nIdx]++;
          }
        }
      }
    }

    const curve = CONFIG.NULLIFIER_CURVE;
    for (let i = 0; i < this.SIZE; i++) {
      const stacks = this.nullifierStacks[i];
      if (stacks === 0 || this.ooze[i] <= 0) continue;
      const suppression = curve[Math.min(6, stacks)];
      if (suppression >= 1.0) {
        this.ooze[i] = 0;
        this.faction[i] = 0;
      } else {
        const residualRatio = 1.0 - suppression;
        const maxAllowed = 25 * residualRatio;
        const target = Math.min(this.ooze[i], maxAllowed);
        const damped = this.ooze[i] * (1.0 - suppression * 0.25);
        const minSurvival = Math.max(0.06, residualRatio * 0.6);
        this.ooze[i] = Math.max(Math.min(this.ooze[i], minSurvival), Math.min(target, damped));
      }
    }

    // 4. Strictly Mass-Conserving Cellular Automata Fluid Flow (Terrain + Walls!)
    this.nextOoze.set(this.ooze);
    this.nextFaction.set(this.faction);

    const FLOW_RATE = 0.2;
    const COMBAT_PUSH = 0.12;

    for (let y = 1; y < this.H - 1; y++) {
      for (let x = 1; x < this.W - 1; x++) {
        const i = y * this.W + x;
        const amt = this.ooze[i];
        if (amt < 0.002) continue;

        const fac = this.faction[i];
        const srcSuppression = curve[Math.min(6, this.nullifierStacks[i])];
        const flowScale = 1.0 - srcSuppression;
        if (flowScale <= 0) continue;

        const totalH = this.terrain[i] + this.wallHeight[i] + amt;
        const neighbors = [i - 1, i + 1, i - this.W, i + this.W];

        // Compute desired outflow to each land neighbor and scale so outflow never exceeds available mass
        const flows = [0, 0, 0, 0];
        let totalFlow = 0;

        for (let k = 0; k < 4; k++) {
          const n = neighbors[k];
          // Coastlines act as impermeable natural basins (no mass lost to the ocean!)
          if (!this.land[n]) continue;

          const nFac = this.faction[n];
          const nTotalH = this.terrain[n] + this.wallHeight[n] + this.ooze[n];
          let flow = 0;

          if (nFac === 0 || nFac === fac) {
            if (totalH > nTotalH) {
              flow = Math.min(amt * 0.22, (totalH - nTotalH) * FLOW_RATE);
            }
          } else {
            // Hostile combat push still respects wall barriers (can't push through a raised wall!)
            if (this.wallHeight[n] <= this.wallHeight[i] + amt) {
              const pressure = Math.max(0, totalH - nTotalH) * FLOW_RATE;
              flow = Math.min(amt * 0.22, pressure + Math.min(amt, COMBAT_PUSH));
            }
          }

          flow *= flowScale;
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
            this.nextOoze[i] = Math.max(0, this.nextOoze[i] - actual);
            this._addNextOoze(neighbors[k], fac, actual);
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

  _drainEnemyRadius(cx, cy, radius, ownFactionId, amount) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= this.W || ny < 0 || ny >= this.H) continue;
        const nIdx = ny * this.W + nx;
        if (this.faction[nIdx] !== 0 && this.faction[nIdx] !== ownFactionId) {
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
   * Export & restore full fluid state so long-term multi-day games survive server restarts!
   */
  exportSnapshot() {
    const cells = [];
    for (let i = 0; i < this.SIZE; i++) {
      if (this.ooze[i] > 0.005 && this.faction[i] > 0) {
        cells.push(i, this.faction[i], Math.round(this.ooze[i] * 100));
      }
    }
    return { mapId: this.map.id, W: this.W, H: this.H, cells };
  }

  importSnapshot(snap) {
    if (!snap || snap.mapId !== this.map.id || snap.W !== this.W || snap.H !== this.H) return false;
    this.clearMap();
    const cells = snap.cells || [];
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

  applySurge(x, y, factionId, radius = 4, amount = 10) {
    const gx = Math.round(x);
    const gy = Math.round(y);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy > radius * radius) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 1 || nx >= this.W - 1 || ny < 1 || ny >= this.H - 1) continue;
        const idx = ny * this.W + nx;
        if (!this.land[idx]) continue;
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
    this.nullifierStacks.fill(0);
    this.wallHeight.fill(0);
    for (const hub of this.hubs) hub.ownerFactionId = 0;
  }
}
