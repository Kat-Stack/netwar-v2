import { CONFIG } from '../config.js';

export function setWaypoint(sim, player, x, y) {
  player.targetX = Math.max(1, Math.min(sim.W - 2, x));
  player.targetY = Math.max(1, Math.min(sim.H - 2, y));
}

export function applySpeedModifier(player, mult, durationMs) {
  player.speedMult = mult;
  player.speedBoostUntil = Date.now() + durationMs;
}

/**
 * Ingest IRL GPS coordinates from `/irl/:handle`.
 * Rewards real-world movement with an IRL Signal Boost (up to 2.0x),
 * and optionally locks position onto the map (with privacy grid-fuzzing) or runs in Hybrid Avatar mode.
 */
export function updateIrlGps(sim, player, { lat, lng, hybridAvatar = false }) {
  const now = Date.now();
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  player.irlLinked = true;
  player.irlHybridAvatar = Boolean(hybridAvatar);

  // Measure real-world displacement (in approximate meters) to charge IRL Signal Boost
  let movedMeters = 0;
  if (player.irlLastLat != null && player.irlLastLng != null) {
    const dLat = (lat - player.irlLastLat) * 111_132;
    const dLng = (lng - player.irlLastLng) * 111_320 * Math.cos((lat * Math.PI) / 180);
    movedMeters = Math.hypot(dLat, dLng);
  }
  player.irlLastLat = lat;
  player.irlLastLng = lng;

  if (movedMeters > 12) {
    const added = Math.min(0.65, (movedMeters / 150) * 0.25);
    player.irlBoost = Math.min(
      CONFIG.IRL_SIGNAL_MAX_BOOST,
      Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, (player.irlBoost || CONFIG.IRL_SIGNAL_BASE_BOOST) + added)
    );
    player.irlLastMoveAt = now;
  } else {
    player.irlBoost = Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, player.irlBoost || CONFIG.IRL_SIGNAL_BASE_BOOST);
  }

  const projected = sim.map.latLngToGrid(lat, lng, CONFIG.IRL_PRIVACY_FUZZ_CELLS);

  // If NOT using Hybrid Avatar mode (and inside map bounds), move the node directly toward the fuzzed IRL cell
  if (!player.irlHybridAvatar && projected.inBounds) {
    if (player.x == null || player.y == null) {
      player.x = projected.x;
      player.y = projected.y;
    } else {
      setWaypoint(sim, player, projected.x, projected.y);
    }
  }

  return {
    x: projected.x,
    y: projected.y,
    inBounds: projected.inBounds,
    movedMeters: Math.round(movedMeters),
    irlBoost: Number(player.irlBoost.toFixed(2))
  };
}

export function getEffectiveSpeed(sim, player, now = Date.now()) {
  let mult = 1.0;
  if (player.speedBoostUntil && now < player.speedBoostUntil) {
    mult = player.speedMult || 1.0;
  } else if (player.speedBoostUntil) {
    player.speedMult = 1.0;
    player.speedBoostUntil = 0;
  }

  // IRL-linked nodes also get a modest travel agility bump
  const irlSpeedBonus = player.irlLinked ? 1.15 : 1.0;

  const gx = Math.max(0, Math.min(sim.W - 1, Math.round(player.x)));
  const gy = Math.max(0, Math.min(sim.H - 1, Math.round(player.y)));
  const onLand = sim.land[gy * sim.W + gx] === 1;

  // Warfare friction: marching deep through hostile goo drags movement speed down!
  // Gang links & Turbo boosts help push through hostile turf.
  let hostileDrag = 1.0;
  const enemyAmt = typeof sim.getHostileOozeAt === 'function'
    ? sim.getHostileOozeAt(gx, gy, player.faction_id)
    : 0;
  if (enemyAmt > 0.3 && mult <= 1.0) {
    const severity = Math.min(1, enemyAmt / 14);
    const gangRelief = Math.min(0.4, (player.gangCount || 0) * 0.15);
    const drag = severity * CONFIG.ENEMY_GOO_DRAG_MAX * (1 - gangRelief);
    hostileDrag = Math.max(0.35, 1 - drag);
  }

  return CONFIG.BASE_SPEED * mult * irlSpeedBonus * hostileDrag * (onLand ? 1.0 : 0.55);
}

function pickBotTarget(sim, bot, state, safezone) {
  // 1. If carrying a stolen flag and a Sanctuary Safezone is open, haul it in to bank!
  if (bot.stolenFlags?.length > 0 && safezone && safezone.phase !== 'SHOWDOWN') {
    return sim.map.snapToNearestLand(
      safezone.x + (Math.random() - 0.5) * 4,
      safezone.y + (Math.random() - 0.5) * 4
    );
  }

  // 2. During Showdown or Closing Safezone, gravitate into the ring
  if (safezone && (safezone.phase === 'SHOWDOWN' || safezone.phase === 'CLOSING') && Math.random() < 0.7) {
    const angle = Math.random() * Math.PI * 2;
    const r = Math.random() * Math.max(3, safezone.radius * 0.6);
    return sim.map.snapToNearestLand(safezone.x + Math.cos(angle) * r, safezone.y + Math.sin(angle) * r);
  }

  // 3. Hunt a nearby rival streamer with a flag (triggers live proximity clashes!)
  const rivals = state.players.filter(
    (p) => p.role === 'streamer' && p.x != null && p.faction_id !== bot.faction_id && p.hasFlag
  );
  if (rivals.length && Math.random() < 0.4) {
    const target = rivals[Math.floor(Math.random() * rivals.length)];
    return sim.map.snapToNearestLand(target.x, target.y);
  }

  // 4. Contest an unowned or enemy City Hub
  const candidateHubs = sim.hubs.filter((h) => h.ownerFactionId !== bot.faction_id);
  if (candidateHubs.length && Math.random() < 0.75) {
    const hub = candidateHubs[Math.floor(Math.random() * candidateHubs.length)];
    return sim.map.snapToNearestLand(hub.x + (Math.random() - 0.5) * 4, hub.y + (Math.random() - 0.5) * 4);
  }

  // 5. Fallback random land patrol
  for (let tries = 0; tries < 80; tries++) {
    const x = 4 + Math.floor(Math.random() * (sim.W - 8));
    const y = 4 + Math.floor(Math.random() * (sim.H - 8));
    if (sim.land[y * sim.W + x]) return { x, y };
  }
  return sim.map.snapToNearestLand(sim.W / 2, sim.H / 2);
}

export function stepMovement(sim, state, safezone, onArrive) {
  const now = Date.now();

  for (const p of state.players) {
    if (p.role !== 'streamer' || p.x == null || p.y == null) continue;

    // Decay IRL movement charge back down to base IRL boost (or 1.0 if unlinked)
    if (p.irlLinked && p.irlBoost > CONFIG.IRL_SIGNAL_BASE_BOOST) {
      if (now - (p.irlLastMoveAt || 0) > CONFIG.IRL_BOOST_DECAY_MS) {
        p.irlBoost = Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, p.irlBoost - 0.02);
      }
    }

    // Autonomous Bot AI
    if (p.is_bot && p.targetX == null) {
      if (!p.nextBotMoveAt) {
        p.nextBotMoveAt = now + 2000 + Math.random() * 2500;
      } else if (now >= p.nextBotMoveAt) {
        const dest = pickBotTarget(sim, p, state, safezone);
        setWaypoint(sim, p, dest.x, dest.y);
        p.nextBotMoveAt = 0;
      }
    }

    if (p.targetX == null || p.targetY == null) continue;

    const dx = p.targetX - p.x;
    const dy = p.targetY - p.y;
    const dist = Math.hypot(dx, dy);
    const step = getEffectiveSpeed(sim, p, now);

    if (dist <= step) {
      p.x = p.targetX;
      p.y = p.targetY;
      p.targetX = null;
      p.targetY = null;
      if (onArrive) onArrive(p);
    } else {
      p.x += (dx / dist) * step;
      p.y += (dy / dist) * step;
    }
  }
}
