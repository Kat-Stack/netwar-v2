import { CONFIG } from '../config.js';

export class CombatSystem {
  constructor() {
    this.clashes = new Map();
    this.links = [];
    this.nextClashId = 1;
  }

  reset() {
    this.clashes.clear();
    this.links = [];
  }

  getActiveClashForPlayer(playerId) {
    for (const c of this.clashes.values()) {
      if (c.aId === playerId || c.bId === playerId) return c;
    }
    return null;
  }

  /**
   * Apply a direct battle swing from free chat OR Viewer Shop items.
   * Anti-P2W: paid shop items are hard-capped at CONFIG.MAX_PAID_SWING_PER_CLASH_SIDE (35) per side per Clash!
   */
  nudgeClashForPlayer(playerId, delta, isHarmful = false, { isPaid = false } = {}) {
    const numDelta = Number(delta);
    if (!Number.isFinite(numDelta) || numDelta === 0) return { pushed: false, applied: 0, capped: false };
    const c = this.getActiveClashForPlayer(playerId);
    if (!c) return { pushed: false, applied: 0, capped: false };
    if (!Number.isFinite(c.momentum)) c.momentum = 0;

    const isSideA = c.aId === playerId;
    const sign = isSideA ? 1 : -1;
    const rawSigned = isHarmful ? -Math.abs(numDelta) : Math.abs(numDelta);
    const direction = sign * rawSigned; // > 0 pushes toward A, < 0 pushes toward B

    let applied = Math.abs(direction);
    let capped = false;

    if (isPaid) {
      const cap = CONFIG.MAX_PAID_SWING_PER_CLASH_SIDE || 35;
      if (direction > 0) {
        const remaining = Math.max(0, cap - (c.paidSwingA || 0));
        if (applied > remaining) {
          applied = remaining;
          capped = true;
        }
        c.paidSwingA = (c.paidSwingA || 0) + applied;
      } else if (direction < 0) {
        const remaining = Math.max(0, cap - (c.paidSwingB || 0));
        if (applied > remaining) {
          applied = remaining;
          capped = true;
        }
        c.paidSwingB = (c.paidSwingB || 0) + applied;
      }
    }

    if (applied <= 0) return { pushed: false, applied: 0, capped };

    const signedDelta = direction > 0 ? applied : -applied;
    c.momentum = Math.max(-100, Math.min(100, c.momentum + signedDelta));
    return { pushed: true, applied, capped };
  }

  /**
   * True Arquilla & Ronfeldt 360° Swarm Encirclement detector!
   * Counts how many distinct compass quadrants (NE, SE, SW, NW) around `target` contain
   * hostile LIVE streamers, HOT hostile troopers, or thick hostile goo (>= 2.0).
   */
  computeEncirclement(sim, liveStreamers, target, troopers = null, arePactAllies = null) {
    const R = CONFIG.SWARM_ENCIRCLE_RADIUS || 14;
    const quads = [false, false, false, false]; // 0:NE, 1:SE, 2:SW, 3:NW
    const mark = (dx, dy) => {
      if (dx === 0 && dy === 0) return;
      const q = dx >= 0 ? (dy < 0 ? 0 : 1) : dy >= 0 ? 2 : 3;
      quads[q] = true;
    };

    for (const other of liveStreamers) {
      if (other.id === target.id || other.faction_id === target.faction_id) continue;
      if (arePactAllies && arePactAllies(other.faction_id, target.faction_id)) continue;
      const dx = other.x - target.x;
      const dy = other.y - target.y;
      if (dx * dx + dy * dy <= R * R) mark(dx, dy);
    }

    if (troopers) {
      for (const t of troopers.getAll()) {
        if (t.stealth || t.faction_id === target.faction_id) continue;
        if (arePactAllies && arePactAllies(t.faction_id, target.faction_id)) continue;
        const dx = t.x - target.x;
        const dy = t.y - target.y;
        if (dx * dx + dy * dy <= R * R) mark(dx, dy);
      }
    }

    // Also check thick hostile goo in a 6-cell ring around target (>= 3 cells in a quadrant counts!)
    const gx = Math.round(target.x);
    const gy = Math.round(target.y);
    const gooHits = [0, 0, 0, 0];
    const gR = 6;
    for (let dy = -gR; dy <= gR; dy++) {
      for (let dx = -gR; dx <= gR; dx++) {
        if ((dx === 0 && dy === 0) || dx * dx + dy * dy > gR * gR) continue;
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 0 || nx >= sim.W || ny < 0 || ny >= sim.H) continue;
        const idx = ny * sim.W + nx;
        const f = sim.faction[idx];
        if (f > 0 && f !== target.faction_id && sim.ooze[idx] >= 2.0) {
          if (arePactAllies && arePactAllies(f, target.faction_id)) continue;
          const q = dx >= 0 ? (dy < 0 ? 0 : 1) : dy >= 0 ? 2 : 3;
          gooHits[q]++;
        }
      }
    }
    for (let q = 0; q < 4; q++) {
      if (gooHits[q] >= 3) quads[q] = true;
    }

    const count = quads.filter(Boolean).length;
    const mult = count >= 3 ? 1.75 : count === 2 ? 1.35 : 1.0;
    const label = count >= 3 ? 'SURROUNDED' : count === 2 ? 'PINCER' : null;
    return { quadrants: count, mult, label };
  }

  step(sim, state, safezoneCtrl, { onEvent, onBankFlag, crownFactionId = null, troopers = null, arePactAllies = null } = {}) {
    const now = Date.now();
    const streamers = state.players.filter((p) => p.role === 'streamer' && p.x != null && p.y != null);
    const liveStreamers = streamers.filter((p) => p.presence === 'live' || p.is_bot);
    const unlockedHubs = typeof sim.getUnlockedHubs === 'function' ? sim.getUnlockedHubs() : sim.hubs;

    // 1. Flag Regen, 10-Min Goo Hijack Expiry, Safezone Status & Stolen Flag Banking
    for (const p of streamers) {
      if (p.gooHijackedUntil && now >= p.gooHijackedUntil) {
        p.gooHijackedByFactionId = null;
        p.gooHijackedByPlayerId = null;
        p.gooHijackedByHandle = null;
        p.gooHijackedUntil = 0;
        if (onEvent) {
          onEvent({
            type: 'HIJACK_EXPIRED',
            message: `🔓 ${p.handle} regained control of their goo production!`,
            playerId: p.id,
            factionId: p.faction_id,
            x: p.x,
            y: p.y,
            zoom: 6.0
          });
        }
      }

      if (!p.hasFlag && p.flagRegenAt && now >= p.flagRegenAt) {
        p.hasFlag = true;
        p.flagRegenAt = 0;
        if (onEvent) {
          onEvent({
            type: 'FLAG_REGEN',
            message: `${p.handle}'s Node Flag has regenerated!`,
            playerId: p.id,
            factionId: p.faction_id,
            x: p.x,
            y: p.y,
            zoom: 6.2
          });
        }
      }

      p.inSafezone = safezoneCtrl.isInside(p.x, p.y);

      const isLive = p.presence === 'live' || p.is_bot;
      if (isLive && p.stolenFlags?.length > 0) {
        const atSanctuary = safezoneCtrl.isSanctuaryProtected(p.x, p.y);
        const atFriendlyHub = unlockedHubs.some(
          (h) => h.ownerFactionId === p.faction_id && Math.hypot(p.x - h.x, p.y - h.y) <= 5
        );
        if (atSanctuary || atFriendlyHub) {
          const banked = [...p.stolenFlags];
          p.stolenFlags = [];
          let credits = 0;
          let score = 0;
          let crownBonusCount = 0;
          for (const tf of banked) {
            const isCrown = crownFactionId != null && tf.fromFactionId === crownFactionId;
            const mult = isCrown ? CONFIG.CROWN_BOUNTY_MULT : 1.0;
            if (isCrown) crownBonusCount++;
            credits += Math.round(CONFIG.FLAG_BANK_CREDITS * mult);
            score += Math.round(CONFIG.FLAG_BANK_SCORE * mult);
          }
          if (onBankFlag) {
            onBankFlag(p, banked, credits, {
              baseScore: score,
              crownBonusCount,
              bankedAt: atFriendlyHub ? 'friendly City Hub' : 'Safezone Sanctuary'
            });
          }
        }
      }
    }

    // 2. Gang / Pack Proximity Links (LIVE allies only)
    this.links = [];
    for (const p of streamers) {
      p.gangCount = 0;
      p.gangMult = 1.0;
      p.encircledQuadrants = 0;
      p.encircledLabel = null;
      p._encircleMult = 1.0;
    }

    for (let i = 0; i < liveStreamers.length; i++) {
      for (let j = i + 1; j < liveStreamers.length; j++) {
        const a = liveStreamers[i];
        const b = liveStreamers[j];
        if (a.faction_id !== b.faction_id) continue;
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist <= CONFIG.GANG_LINK_RADIUS) {
          a.gangCount++;
          b.gangCount++;
          this.links.push({
            fromId: a.id,
            toId: b.id,
            factionId: a.faction_id,
            x1: a.x,
            y1: a.y,
            x2: b.x,
            y2: b.y
          });
        }
      }
    }

    for (const p of liveStreamers) {
      p.gangMult = Number(
        (1.0 + Math.min(CONFIG.GANG_BONUS_CAP, p.gangCount * CONFIG.GANG_BONUS_PER_ALLY)).toFixed(2)
      );
      const enc = this.computeEncirclement(sim, liveStreamers, p, troopers, arePactAllies);
      p.encircledQuadrants = enc.quadrants;
      p.encircledLabel = enc.label;
      p._encircleMult = enc.mult;
    }

    // 3. Detect New Proximity Clashes (LIVE vs LIVE only — resting & Coalition Pact allies skipped!)
    for (let i = 0; i < liveStreamers.length; i++) {
      for (let j = i + 1; j < liveStreamers.length; j++) {
        const a = liveStreamers[i];
        const b = liveStreamers[j];
        if (a.faction_id === b.faction_id) continue;
        if (arePactAllies && arePactAllies(a.faction_id, b.faction_id)) continue;
        if (this.getActiveClashForPlayer(a.id) || this.getActiveClashForPlayer(b.id)) continue;
        if (now < (a.clashCooldownUntil || 0) || now < (b.clashCooldownUntil || 0)) continue;

        // Rebel initial clash shield (cancelled automatically if inside Showdown)
        const aShielded = (a.rebelShieldUntil || 0) > now && !a.inSafezone;
        const bShielded = (b.rebelShieldUntil || 0) > now && !b.inSafezone;
        if (aShielded || bShielded) continue;

        const hasStakes = a.hasFlag || b.hasFlag || a.stolenFlags.length > 0 || b.stolenFlags.length > 0;
        if (!hasStakes) continue;
        if (safezoneCtrl.isSanctuaryProtected(a.x, a.y) || safezoneCtrl.isSanctuaryProtected(b.x, b.y)) continue;

        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist <= CONFIG.CLASH_RADIUS) {
          const isTrueIrl = Boolean(a.irlLinked && b.irlLinked);
          const clash = {
            id: this.nextClashId++,
            aId: a.id,
            bId: b.id,
            aHandle: a.handle,
            bHandle: b.handle,
            aFactionId: a.faction_id,
            bFactionId: b.faction_id,
            isTrueIrl,
            momentum: 0, // -100 (B wins) to +100 (A wins)
            paidSwingA: 0,
            paidSwingB: 0,
            startedAt: now,
            endsAt: now + CONFIG.CLASH_DURATION_MS
          };
          a.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;
          b.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;
          this.clashes.set(clash.id, clash);

          if (onEvent) {
            onEvent({
              type: 'CLASH_START',
              clash,
              x: (a.x + b.x) / 2,
              y: (a.y + b.y) / 2,
              zoom: 6.5,
              message: `${isTrueIrl ? '🔥 TRUE IRL CLASH' : '⚔️ LIVE CLASH'}: ${a.handle} vs ${b.handle}!`
            });
          }
        }
      }
    }

    // 4. Advance & Resolve Active Clashes
    for (const [id, c] of this.clashes.entries()) {
      const a = state.players.find((p) => p.id === c.aId);
      const b = state.players.find((p) => p.id === c.bId);

      if (
        !a ||
        !b ||
        a.x == null ||
        b.x == null ||
        a.faction_id === b.faction_id ||
        (arePactAllies && arePactAllies(a.faction_id, b.faction_id))
      ) {
        this.clashes.delete(id);
        continue;
      }

      // Keep clash faction IDs synced in case of betrayal/diplomacy mid-clash
      c.aFactionId = a.faction_id;
      c.bFactionId = b.faction_id;

      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > CONFIG.CLASH_RADIUS * 2.2) {
        this.clashes.delete(id);
        a.clashCooldownUntil = now + 8000;
        b.clashCooldownUntil = now + 8000;
        if (onEvent) {
          onEvent({
            type: 'CLASH_ESCAPE',
            message: `Clash disengaged: ${a.handle} & ${b.handle} broke contact.`
          });
        }
        continue;
      }

      // 3 transparent, readable Clash pillars: Local Turf + Squad/Rebel + Chat Hype
      const oozeA = sim.getLocalOozeStrength(a.x, a.y, a.faction_id, 6);
      const oozeB = sim.getLocalOozeStrength(b.x, b.y, b.faction_id, 6);

      const rebelA = (a.rebelLiveTicks || 0) > 0 ? CONFIG.REBEL_CLASH_MULT : 1.0;
      const rebelB = (b.rebelLiveTicks || 0) > 0 ? CONFIG.REBEL_CLASH_MULT : 1.0;

      // Viewer Trooper swarm assist: friendly viewers physically rallying onto a Clash help tip the bar!
      const swarmBonusA = troopers
        ? Math.min(
            CONFIG.TROOPER_CLASH_BONUS_CAP || 2.2,
            troopers.countNearby(a.x, a.y, a.faction_id, CONFIG.CLASH_RADIUS) * (CONFIG.TROOPER_CLASH_BONUS_EACH || 0.18)
          )
        : 0;
      const swarmBonusB = troopers
        ? Math.min(
            CONFIG.TROOPER_CLASH_BONUS_CAP || 2.2,
            troopers.countNearby(b.x, b.y, b.faction_id, CONFIG.CLASH_RADIUS) * (CONFIG.TROOPER_CLASH_BONUS_EACH || 0.18)
          )
        : 0;

      // 360° Swarm Encirclement bonus: if opponent B is surrounded from 2-4 quadrants, A gets 1.35x-1.75x!
      const flankBonusForA = b._encircleMult || 1.0;
      const flankBonusForB = a._encircleMult || 1.0;
      c.encircledA = a.encircledLabel || null;
      c.encircledB = b.encircledLabel || null;

      const powerA =
        ((1 + oozeA * 0.04) *
          (a.gangMult || 1) *
          (a.irlBoost || 1) *
          rebelA *
          (1 + (a.stolenFlags?.length || 0) * 0.15) +
          (a.chatHype || 0) * 0.4 +
          swarmBonusA) *
        flankBonusForA;

      const powerB =
        ((1 + oozeB * 0.04) *
          (b.gangMult || 1) *
          (b.irlBoost || 1) *
          rebelB *
          (1 + (b.stolenFlags?.length || 0) * 0.15) +
          (b.chatHype || 0) * 0.4 +
          swarmBonusB) *
        flankBonusForB;

      const rawDiff = (powerA - powerB) / Math.max(1, powerA + powerB);
      const diff = Number.isFinite(rawDiff) ? rawDiff : 0;
      const curMomentum = Number.isFinite(c.momentum) ? c.momentum : 0;
      c.momentum = Math.max(-100, Math.min(100, curMomentum + diff * 4.5));

      const finished = Math.abs(c.momentum) >= 100 || now >= c.endsAt;
      if (finished) {
        this.clashes.delete(id);
        a.clashCooldownUntil = now + CONFIG.CLASH_COOLDOWN_MS;
        b.clashCooldownUntil = now + CONFIG.CLASH_COOLDOWN_MS;
        a.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;
        b.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;

        if (Math.abs(c.momentum) < 2) {
          if (onEvent) {
            onEvent({
              type: 'CLASH_DRAW',
              message: `Clash stalemate between ${a.handle} and ${b.handle}!`
            });
          }
          continue;
        }

        const winner = c.momentum > 0 ? a : b;
        const loser = c.momentum > 0 ? b : a;
        const stolenList = [];

        if (loser.hasFlag) {
          loser.hasFlag = false;
          loser.flagRegenAt = now + CONFIG.FLAG_REGEN_MS;
          // Stealing a rival's flag HIJACKS their goo production for 10 minutes!
          loser.gooHijackedByFactionId = winner.faction_id;
          loser.gooHijackedByPlayerId = winner.id;
          loser.gooHijackedByHandle = winner.handle;
          loser.gooHijackedUntil = now + (CONFIG.FLAG_HIJACK_MS || 10 * 60_000);
          const trophy = {
            fromPlayerId: loser.id,
            fromHandle: loser.handle,
            fromFactionId: loser.faction_id,
            stolenAt: now
          };
          winner.stolenFlags.push(trophy);
          stolenList.push(loser.handle);
        }

        if (loser.stolenFlags?.length > 0) {
          for (const tf of loser.stolenFlags) {
            if (tf.fromPlayerId === winner.id) {
              // Recovered own flag -> immediately breaks any active hijack on yourself!
              winner.hasFlag = true;
              winner.flagRegenAt = 0;
              winner.gooHijackedByFactionId = null;
              winner.gooHijackedByPlayerId = null;
              winner.gooHijackedByHandle = null;
              winner.gooHijackedUntil = 0;
            } else {
              winner.stolenFlags.push(tf);
              stolenList.push(tf.fromHandle);
            }
          }
          loser.stolenFlags = [];
        }

        const beatCrown = crownFactionId != null && loser.faction_id === crownFactionId;
        sim.applySurge(winner.x, winner.y, winner.faction_id, 5, beatCrown ? 13 : 9, {
          arePactAllies,
          respectHomeShield: true
        });

        if (onEvent) {
          const hijackMins = Math.round((CONFIG.FLAG_HIJACK_MS || 600_000) / 60_000);
          const flagText = stolenList.length
            ? ` — STOLE ${stolenList.join(', ')}'s flag & HIJACKED their goo for ${hijackMins}m!`
            : '!';
          const crownTag = beatCrown ? ' 👑 CROWN BOUNTY!' : '';
          onEvent({
            type: 'CLASH_WIN',
            winnerId: winner.id,
            loserId: loser.id,
            winnerHandle: winner.handle,
            loserHandle: loser.handle,
            winnerFactionId: winner.faction_id,
            loserFactionId: loser.faction_id,
            beatCrown,
            stolenFlags: stolenList,
            x: winner.x,
            y: winner.y,
            zoom: 6.5,
            message: `🚩 ${winner.handle} defeated ${loser.handle}${flagText}${crownTag}`
          });
        }
      }
    }
  }

  getPublicClashes() {
    return Array.from(this.clashes.values()).map((c) => ({
      id: c.id,
      aId: c.aId,
      bId: c.bId,
      aHandle: c.aHandle,
      bHandle: c.bHandle,
      aFactionId: c.aFactionId,
      bFactionId: c.bFactionId,
      isTrueIrl: c.isTrueIrl,
      momentum: Number(c.momentum.toFixed(1)),
      paidSwingA: Math.round(c.paidSwingA || 0),
      paidSwingB: Math.round(c.paidSwingB || 0),
      paidCap: CONFIG.MAX_PAID_SWING_PER_CLASH_SIDE,
      encircledA: c.encircledA || null,
      encircledB: c.encircledB || null,
      endsAt: c.endsAt
    }));
  }
}
