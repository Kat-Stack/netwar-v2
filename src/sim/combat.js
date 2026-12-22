import { CONFIG } from '../config.js';

export class CombatSystem {
  constructor() {
    // Active proximity clashes: Map<clashId, Clash>
    this.clashes = new Map();
    this.links = []; // [{ fromId, toId, factionId, x1, y1, x2, y2 }]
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
   * Apply a direct battle swing from chat messages or Viewer Shop items.
   * Positive `delta` favors `playerId`; if `isHarmful`, pushes AGAINST `playerId`.
   */
  nudgeClashForPlayer(playerId, delta, isHarmful = false) {
    const c = this.getActiveClashForPlayer(playerId);
    if (!c) return false;
    const sign = c.aId === playerId ? 1 : -1;
    const effective = isHarmful ? -Math.abs(delta) : Math.abs(delta);
    c.momentum = Math.max(-100, Math.min(100, c.momentum + sign * effective));
    return true;
  }

  step(sim, state, safezoneCtrl, { onEvent, onBankFlag } = {}) {
    const now = Date.now();
    const streamers = state.players.filter((p) => p.role === 'streamer' && p.x != null && p.y != null);

    // 1. Flag Regen & Safezone Status + Stolen Flag Banking
    for (const p of streamers) {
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

      // Hauling stolen flags into an active Safezone (Sanctuary/Closing) banks them for big rewards!
      if (p.stolenFlags?.length > 0 && safezoneCtrl.isSanctuaryProtected(p.x, p.y)) {
        const count = p.stolenFlags.length;
        const banked = [...p.stolenFlags];
        p.stolenFlags = [];
        const credits = count * CONFIG.FLAG_BANK_CREDITS;
        if (onBankFlag) onBankFlag(p, banked, credits);
      }
    }

    // 2. Compute Gang / Pack Proximity Links & Multipliers
    this.links = [];
    for (const p of streamers) {
      p.gangCount = 0;
      p.gangMult = 1.0;
    }

    for (let i = 0; i < streamers.length; i++) {
      for (let j = i + 1; j < streamers.length; j++) {
        const a = streamers[i];
        const b = streamers[j];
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

    for (const p of streamers) {
      p.gangMult = Number(
        (1.0 + Math.min(CONFIG.GANG_BONUS_CAP, p.gangCount * CONFIG.GANG_BONUS_PER_ALLY)).toFixed(2)
      );
    }

    // 3. Detect New Proximity Clashes (TikTok Battle + Safezone ambush!)
    for (let i = 0; i < streamers.length; i++) {
      for (let j = i + 1; j < streamers.length; j++) {
        const a = streamers[i];
        const b = streamers[j];
        if (a.faction_id === b.faction_id) continue;
        if (this.getActiveClashForPlayer(a.id) || this.getActiveClashForPlayer(b.id)) continue;
        if (now < (a.clashCooldownUntil || 0) || now < (b.clashCooldownUntil || 0)) continue;
        // Must have at least one flag at stake
        const hasStakes = a.hasFlag || b.hasFlag || a.stolenFlags.length > 0 || b.stolenFlags.length > 0;
        if (!hasStakes) continue;
        // Sanctuary Safezone shields nodes from flag clashes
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
            startedAt: now,
            endsAt: now + CONFIG.CLASH_DURATION_MS
          };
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

      // Cancel if disconnected, unplaced, or became allies via merge
      if (!a || !b || a.x == null || b.x == null || a.faction_id === b.faction_id) {
        this.clashes.delete(id);
        continue;
      }

      // Escaping far outside clash range forfeits momentum toward whoever held ground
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

      // Compute continuous combat pressure (local ooze + gang mult + IRL boost + trophy flags + chat hype)
      const oozeA = sim.getLocalOozeStrength(a.x, a.y, a.faction_id, 6);
      const oozeB = sim.getLocalOozeStrength(b.x, b.y, b.faction_id, 6);

      const powerA =
        (1 + oozeA * 0.04) *
        (a.gangMult || 1) *
        (a.irlBoost || 1) *
        (1 + (a.stolenFlags?.length || 0) * 0.15) +
        (a.chatHype || 0) * 0.35;

      const powerB =
        (1 + oozeB * 0.04) *
        (b.gangMult || 1) *
        (b.irlBoost || 1) *
        (1 + (b.stolenFlags?.length || 0) * 0.15) +
        (b.chatHype || 0) * 0.35;

      const diff = (powerA - powerB) / Math.max(1, powerA + powerB);
      c.momentum = Math.max(-100, Math.min(100, c.momentum + diff * 4.5));

      const finished = Math.abs(c.momentum) >= 100 || now >= c.endsAt;
      if (finished) {
        this.clashes.delete(id);
        a.clashCooldownUntil = now + CONFIG.CLASH_COOLDOWN_MS;
        b.clashCooldownUntil = now + CONFIG.CLASH_COOLDOWN_MS;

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
          const trophy = {
            fromPlayerId: loser.id,
            fromHandle: loser.handle,
            fromFactionId: loser.faction_id,
            stolenAt: now
          };
          winner.stolenFlags.push(trophy);
          stolenList.push(loser.handle);
        }

        // Also loot any stolen flags the loser was carrying!
        if (loser.stolenFlags?.length > 0) {
          for (const tf of loser.stolenFlags) {
            if (tf.fromPlayerId === winner.id) {
              // Recovered own flag immediately!
              winner.hasFlag = true;
              winner.flagRegenAt = 0;
            } else {
              winner.stolenFlags.push(tf);
              stolenList.push(tf.fromHandle);
            }
          }
          loser.stolenFlags = [];
        }

        // Victor gets an immediate celebratory ooze surge on the clash site
        sim.applySurge(winner.x, winner.y, winner.faction_id, 5, c.isTrueIrl ? 14 : 9);

        if (onEvent) {
          const flagText = stolenList.length
            ? ` and STOLE ${stolenList.join(', ')}'s flag!`
            : '!';
          onEvent({
            type: 'CLASH_WIN',
            winnerId: winner.id,
            loserId: loser.id,
            winnerFactionId: winner.faction_id,
            stolenFlags: stolenList,
            x: winner.x,
            y: winner.y,
            zoom: 6.5,
            message: `🚩 ${winner.handle} defeated ${loser.handle}${flagText}`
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
      endsAt: c.endsAt
    }));
  }
}
