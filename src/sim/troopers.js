import { CONFIG } from '../config.js';
import { normalizeStructureType } from './fluidSim.js';

/**
 * Ephemeral Viewer Ground Troopers ("Foot Soldiers / Swarm") + Sleeper Cells!
 * - Active ("HOT"): generates 1.0 goo every 4s (10 ticks) and contributes swarm pressure in clashes.
 * - Sleeper ("DARK"): emits 0 goo and is INVISIBLE on enemy Satellite View & Radar (unless caught
 *   by an enemy Beacon/Turret sensor!). Flipping GO HOT after infiltrating pops a +3.0 Ambush Surge!
 */
export class TrooperSystem {
  constructor(sim) {
    this.sim = sim;
    this.troopers = new Map(); // socketId -> Trooper
    this.nextId = 1;
  }

  reset() {
    this.troopers.clear();
  }

  clearDemoTroopers() {
    let removed = 0;
    for (const [sockId, t] of this.troopers.entries()) {
      if (t.isBot) {
        this.troopers.delete(sockId);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Spawn 9 demo Viewer Troopers (3 per faction, 1 Dark sleeper each) around a contested hub
   * so Demo Battle immediately showcases Swarming, Sleeper Cells, and Beacon detection!
   */
  spawnDemoTroopers(factions = [], hub = null, sim = this.sim) {
    const activeSim = sim || this.sim;
    const anchor = hub || {
      x: activeSim.frontierStages?.[0]?.cx ?? Math.floor(activeSim.W / 2),
      y: activeSim.frontierStages?.[0]?.cy ?? Math.floor(activeSim.H / 2)
    };
    const now = Date.now();
    const spawned = [];
    const targetFactions = factions.slice(0, 3);

    for (let fi = 0; fi < targetFactions.length; fi++) {
      const fObj = targetFactions[fi];
      const facId = typeof fObj === 'object' ? Number(fObj.id) : Number(fObj);
      const facPrefix = typeof fObj === 'object' && fObj.name ? fObj.name.split(' ')[0].slice(0, 8) : `F${facId}`;
      const baseAngle = (fi * Math.PI * 2) / Math.max(1, targetFactions.length);

      for (let k = 0; k < 3; k++) {
        const isDark = k === 2;
        const angle = baseAngle + (k - 1) * 0.45;
        const radius = isDark ? 11 : 7 + k * 2;
        const rawX = anchor.x + Math.cos(angle) * radius;
        const rawY = anchor.y + Math.sin(angle) * radius;
        const pos = activeSim.snapToPlayableLand(rawX, rawY);
        const idNum = this.nextId++;
        const sockId = `demo_tr_${idNum}`;
        const trooper = {
          id: `tr_${idNum}`,
          socketId: sockId,
          ip: 'bot',
          isBot: true,
          handle: isDark ? `${facPrefix}_Ghost${k}` : `${facPrefix}_Troop${k + 1}`,
          faction_id: facId,
          x: pos.x,
          y: pos.y,
          targetX: null,
          targetY: null,
          stealth: isDark,
          stealthSince: isDark ? now : 0,
          detected: false,
          lastGoHotAt: 0,
          emitTickOffset: Math.floor(Math.random() * (CONFIG.TROOPER_EMIT_TICKS || 10)),
          lastInputAt: now,
          lastEmitAt: 0,
          demoAnchorX: anchor.x,
          demoAnchorY: anchor.y,
          nextDemoMoveAt: now + 800 + Math.random() * 2000
        };
        this.troopers.set(sockId, trooper);
        spawned.push(trooper);
      }
    }
    return spawned;
  }

  countByIp(ip) {
    let n = 0;
    for (const t of this.troopers.values()) {
      if (!t.isBot && t.ip === ip) n++;
    }
    return n;
  }

  getBySocket(socketId) {
    return this.troopers.get(socketId) || null;
  }

  getAll() {
    return Array.from(this.troopers.values());
  }

  getCountByFaction(factionId) {
    let n = 0;
    for (const t of this.troopers.values()) {
      if (t.faction_id === factionId) n++;
    }
    return n;
  }

  enlist({ socketId, ip = 'local', handle, factionId, state, spawnPos = null, hasSwarmPass = false }) {
    const existing = this.troopers.get(socketId);
    if (existing) this.troopers.delete(socketId);

    const maxPerIp = CONFIG.TROOPER_MAX_PER_IP || 4;
    if (ip && ip !== 'admin' && this.countByIp(ip) >= maxPerIp) {
      return { ok: false, reason: `Limit ${maxPerIp} active Troopers per connection.` };
    }

    const cleanHandle = String(handle || `Trooper_${this.nextId}`).trim().slice(0, 20) || `Trooper_${this.nextId}`;
    let pos = spawnPos;

    if (!pos) {
      const allies = (state?.players || []).filter(
        (p) =>
          p.role === 'streamer' &&
          p.faction_id === factionId &&
          p.x != null &&
          p.y != null &&
          this.sim.isPlayable(p.x, p.y)
      );
      if (allies.length) {
        const liveAllies = allies.filter((p) => p.presence === 'live' || p.is_bot);
        const anchor = (liveAllies.length ? liveAllies : allies)[
          Math.floor(Math.random() * (liveAllies.length || allies.length))
        ];
        const jitterX = anchor.x + (Math.random() - 0.5) * 4;
        const jitterY = anchor.y + (Math.random() - 0.5) * 4;
        pos = this.sim.isPlayable(jitterX, jitterY)
          ? { x: Number(jitterX.toFixed(4)), y: Number(jitterY.toFixed(4)) }
          : this.sim.snapToPlayableLand(anchor.x, anchor.y);
      } else {
        const st = this.sim.frontierStages?.[0] || { cx: this.sim.W / 2, cy: this.sim.H / 2 };
        pos = this.sim.snapToPlayableLand(
          st.cx + (Math.random() - 0.5) * 10,
          st.cy + (Math.random() - 0.5) * 10
        );
      }
    }

    const now = Date.now();
    const trooper = {
      id: `tr_${this.nextId++}`,
      socketId,
      ip,
      handle: cleanHandle,
      faction_id: Number(factionId),
      x: pos.x,
      y: pos.y,
      targetX: null,
      targetY: null,
      stealth: false,
      stealthSince: 0,
      detected: false,
      lastGoHotAt: 0,
      emitTickOffset: Math.floor(Math.random() * (CONFIG.TROOPER_EMIT_TICKS || 10)),
      lastInputAt: now,
      lastEmitAt: 0,
      hasSwarmPass: Boolean(hasSwarmPass)
    };

    this.troopers.set(socketId, trooper);
    return { ok: true, trooper };
  }

  leave(socketId) {
    return this.troopers.delete(socketId);
  }

  setSwarmPass(socketId, enabled = true) {
    const t = this.troopers.get(socketId);
    if (!t) return false;
    t.hasSwarmPass = Boolean(enabled);
    return true;
  }

  /**
   * Toggle Sleeper Cell Dark Mode ("Go Dark" -> stealth infiltration; "Go Hot" -> +3.0 Ambush Surge!).
   */
  toggleStealth(socketId, enable, now = Date.now(), { arePactAllies = null } = {}) {
    const t = this.troopers.get(socketId);
    if (!t) return { ok: false, reason: 'Not enlisted as a Trooper.' };
    t.lastInputAt = now;

    if (enable) {
      if (!t.stealth) {
        t.stealth = true;
        t.stealthSince = now;
        t.detected = false;
      }
      return { ok: true, trooper: t, stealth: true, ambushed: false };
    }

    // Going HOT!
    const darkMs = t.stealth ? now - (t.stealthSince || now) : 0;
    t.stealth = false;
    t.stealthSince = 0;
    t.detected = false;

    const minDark = CONFIG.SLEEPER_MIN_DARK_MS || 8_000;
    const cd = CONFIG.SLEEPER_AMBUSH_COOLDOWN_MS || 60_000;
    let ambushed = false;
    if (darkMs >= minDark && now - (t.lastGoHotAt || 0) >= cd) {
      const gx = Math.round(t.x);
      const gy = Math.round(t.y);
      if (this.sim.isPlayable(gx, gy)) {
        this.sim.applySurge(gx, gy, t.faction_id, 2, CONFIG.SLEEPER_AMBUSH_GOO || 3.0, {
          arePactAllies,
          respectHomeShield: true
        });
        t.lastGoHotAt = now;
        t.lastEmitAt = now;
        ambushed = true;
      }
    }

    return { ok: true, trooper: t, stealth: false, ambushed };
  }

  setWaypoint(socketId, x, y, now = Date.now()) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
    const t = this.troopers.get(socketId);
    if (!t) return null;
    const clampedX = Math.max(1, Math.min(this.sim.W - 2, nx));
    const clampedY = Math.max(1, Math.min(this.sim.H - 2, ny));
    if (!this.sim.isPlayable(clampedX, clampedY)) {
      const snapped = this.sim.snapToPlayableLand(clampedX, clampedY);
      t.targetX = snapped.x;
      t.targetY = snapped.y;
    } else {
      t.targetX = Number(clampedX.toFixed(4));
      t.targetY = Number(clampedY.toFixed(4));
    }
    t.lastInputAt = now;
    return t;
  }

  step(tickCount, now = Date.now(), { structures = [], arePactAllies = null, onDespawn } = {}) {
    const emitInterval = Math.max(1, CONFIG.TROOPER_EMIT_TICKS || 10);
    const gooAmt = CONFIG.TROOPER_GOO_AMOUNT || 1.0;
    const idleTimeout = CONFIG.TROOPER_IDLE_TIMEOUT_MS || 180_000;
    const baseStep = CONFIG.BASE_SPEED * (CONFIG.TROOPER_SPEED_MULT || 1.35);

    // Pre-filter enemy sensor structures (Beacons R=7 & Turrets R=6 expose Dark sleepers!)
    const sensors = (structures || []).filter((s) => {
      const k = normalizeStructureType(s.type);
      return k === 'beacon' || k === 'turret';
    });

    for (const [sockId, t] of this.troopers.entries()) {
      if (!t.isBot && now - t.lastInputAt > idleTimeout) {
        this.troopers.delete(sockId);
        if (onDespawn) onDespawn(sockId, t, 'idle');
        continue;
      }

      // Gentle autonomous march for Demo Battle bot troopers toward hub/rivals
      if (t.isBot && t.targetX == null && now >= (t.nextDemoMoveAt || 0)) {
        const ax = t.demoAnchorX ?? t.x;
        const ay = t.demoAnchorY ?? t.y;
        const ang = Math.random() * Math.PI * 2;
        const dist = 3 + Math.random() * 10;
        const dest = this.sim.snapToPlayableLand(ax + Math.cos(ang) * dist, ay + Math.sin(ang) * dist);
        t.targetX = dest.x;
        t.targetY = dest.y;
        t.nextDemoMoveAt = now + 2500 + Math.random() * 3500;
      }

      if (t.targetX != null && t.targetY != null) {
        const dx = t.targetX - t.x;
        const dy = t.targetY - t.y;
        const dist = Math.hypot(dx, dy);

        const gx = Math.max(0, Math.min(this.sim.W - 1, Math.round(t.x)));
        const gy = Math.max(0, Math.min(this.sim.H - 1, Math.round(t.y)));
        const enemyAmt = this.sim.getHostileOozeAt(gx, gy, t.faction_id, arePactAllies);
        const hostileDrag =
          enemyAmt > 0.3
            ? Math.max(0.38, 1 - Math.min(1, enemyAmt / 14) * CONFIG.ENEMY_GOO_DRAG_MAX)
            : 1.0;
        const onWall = this.sim.hasWallAt(gx, gy) ? 0.5 : 1.0;
        const step = baseStep * hostileDrag * onWall;

        if (dist <= step) {
          t.x = t.targetX;
          t.y = t.targetY;
          t.targetX = null;
          t.targetY = null;
        } else {
          const nextX = t.x + (dx / dist) * step;
          const nextY = t.y + (dy / dist) * step;
          if (!this.sim.frontierMask[Math.round(nextY) * this.sim.W + Math.round(nextX)]) {
            t.targetX = null;
            t.targetY = null;
          } else {
            t.x = Number(nextX.toFixed(4));
            t.y = Number(nextY.toFixed(4));
          }
        }
      }

      // Check sensor detection for Dark sleepers
      if (t.stealth) {
        let spotted = false;
        for (const s of sensors) {
          if (s.factionId === t.faction_id) continue;
          if (arePactAllies && arePactAllies(s.factionId, t.faction_id)) continue;
          const r = normalizeStructureType(s.type) === 'beacon' ? 7 : 6;
          if (Math.hypot(t.x - s.x, t.y - s.y) <= r) {
            spotted = true;
            break;
          }
        }
        t.detected = spotted;
        continue; // Dark sleepers emit 0 goo!
      }

      t.detected = false;

      // Active ("HOT") troopers emit 1.0 goo every cadence onto playable land
      if ((tickCount + t.emitTickOffset) % emitInterval === 0) {
        const gx = Math.round(t.x);
        const gy = Math.round(t.y);
        if (gx >= 1 && gx < this.sim.W - 1 && gy >= 1 && gy < this.sim.H - 1) {
          const idx = gy * this.sim.W + gx;
          if (this.sim.playable[idx]) {
            const shieldFac = this.sim.homeShieldFac?.[idx] || 0;
            const curFac = this.sim.faction[idx];
            const isPactTurf = curFac > 0 && curFac !== t.faction_id && arePactAllies && arePactAllies(curFac, t.faction_id);
            if (!isPactTurf && (shieldFac === 0 || shieldFac === t.faction_id)) {
              if (curFac === t.faction_id || this.sim.ooze[idx] <= 0.001) {
                this.sim.faction[idx] = t.faction_id;
                this.sim.ooze[idx] = Math.min(25, this.sim.ooze[idx] + gooAmt);
              } else {
                this.sim.ooze[idx] = Math.max(0, this.sim.ooze[idx] - gooAmt);
                if (this.sim.ooze[idx] === 0) this.sim.faction[idx] = t.faction_id;
              }
              t.lastEmitAt = now;
            }
          }
        }
      }
    }
  }

  countNearby(x, y, factionId, radius = CONFIG.CLASH_RADIUS) {
    let n = 0;
    for (const t of this.troopers.values()) {
      if (t.stealth) continue; // Dark sleepers don't push clashes until they GO HOT!
      if (t.faction_id !== factionId) continue;
      if (Math.hypot(t.x - x, t.y - y) <= radius) n++;
    }
    return n;
  }

  /**
   * Server-authoritative visibility filtering:
   * - Spectators (`viewerFactionId == null`) see ALL troopers (including ghostly Dark sleepers!)
   * - Enemy factions NEVER receive undetected Dark sleepers or jammed enemy troopers!
   */
  getPublicForViewer(viewerFactionId = null, ew = null, now = Date.now()) {
    const out = [];
    for (const t of this.troopers.values()) {
      const isEnemy = viewerFactionId != null && viewerFactionId !== t.faction_id;
      if (isEnemy && t.stealth && !t.detected) continue;
      if (isEnemy && ew && ew.isJammedForViewer(t.x, t.y, t.faction_id, viewerFactionId, now)) continue;
      out.push({
        id: t.id,
        handle: t.handle,
        faction_id: t.faction_id,
        x: t.x,
        y: t.y,
        targetX: t.targetX,
        targetY: t.targetY,
        stealth: Boolean(t.stealth),
        detected: Boolean(t.detected),
        isBot: Boolean(t.isBot),
        hasSwarmPass: Boolean(t.hasSwarmPass),
        lastEmitAt: t.lastEmitAt
      });
    }
    return out;
  }

  getPublic() {
    return this.getPublicForViewer(null, null);
  }
}
