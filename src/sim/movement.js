import { CONFIG } from '../config.js';

export function setWaypoint(sim, player, x, y) {
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
  const clampedX = Math.max(1, Math.min(sim.W - 2, nx));
  const clampedY = Math.max(1, Math.min(sim.H - 2, ny));
  if (typeof sim.isPlayable === 'function' && !sim.isPlayable(clampedX, clampedY)) {
    const snapped = sim.snapToPlayableLand(clampedX, clampedY);
    player.targetX = snapped.x;
    player.targetY = snapped.y;
  } else {
    // Preserve full continuous sub-cell precision (~150m street granularity!)
    player.targetX = Number(clampedX.toFixed(4));
    player.targetY = Number(clampedY.toFixed(4));
  }
  return true;
}

export function randomPointInFrontier(sim) {
  if (sim.playableCells && sim.playableCells.length > 0) {
    for (let tries = 0; tries < 24; tries++) {
      const idx = sim.playableCells[Math.floor(Math.random() * sim.playableCells.length)];
      const x = idx % sim.W;
      const y = Math.floor(idx / sim.W);
      if (x >= 1 && x < sim.W - 1 && y >= 1 && y < sim.H - 1) return { x, y };
    }
    const idx = sim.playableCells[Math.floor(Math.random() * sim.playableCells.length)];
    return { x: idx % sim.W, y: Math.floor(idx / sim.W) };
  }
  // Fallback scan when mock sim lacks playableCells cache
  const candidates = [];
  for (let y = 1; y < sim.H - 1; y++) {
    const row = y * sim.W;
    for (let x = 1; x < sim.W - 1; x++) {
      if (sim.playable[row + x]) candidates.push(row + x);
    }
  }
  if (candidates.length > 0) {
    const idx = candidates[Math.floor(Math.random() * candidates.length)];
    return { x: idx % sim.W, y: Math.floor(idx / sim.W) };
  }
  const anchor = sim.frontierStages?.[0] || { cx: sim.W / 2, cy: sim.H / 2 };
  return sim.snapToPlayableLand(anchor.cx, anchor.cy);
}

export function applySpeedModifier(player, mult, durationMs, { cleanseEmp = false } = {}) {
  const now = Date.now();
  if (cleanseEmp && player.speedMult < 1.0) {
    player.speedMult = 1.0;
    player.speedBoostUntil = 0;
  }
  player.speedMult = mult;
  player.speedBoostUntil = now + durationMs;
}

/**
 * Disable live IRL GPS tracking so the streamer can pilot virtually (or turn it back on later
 * in a new city and slow-march their character across the map to catch up!).
 */
export function disableIrlGps(player) {
  if (!player) return;
  player.irlLinked = false;
  player.irlHybridAvatar = false;
  player.irlBoost = 1.0;
  player.irlLastMoveAt = 0;
}

/**
 * Ingest IRL GPS coordinates from the main War Room or `/irl/:handle`.
 * NEVER teleports an already-placed streamer — always sets a waypoint so even if a player
 * turns GPS off, flies home, and turns GPS back on, their character slow-marches across the map!
 */
export function updateIrlGps(sim, player, { lat, lng, hybridAvatar = false }) {
  const now = Date.now();
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  player.irlLinked = true;

  let movedMeters = 0;
  if (player.irlLastLat != null && player.irlLastLng != null) {
    const dLat = (lat - player.irlLastLat) * 111_132;
    const dLng = (lng - player.irlLastLng) * 111_320 * Math.cos((lat * Math.PI) / 180);
    movedMeters = Math.hypot(dLat, dLng);
  }
  player.irlLastLat = lat;
  player.irlLastLng = lng;

  // Ignore unrealistic flight/spoof jumps (>5km in one ping) for movement boost, while still marching there!
  if (movedMeters > 12 && movedMeters < 5_000) {
    const added = Math.min(0.25, (movedMeters / 150) * 0.12);
    player.irlBoost = Math.min(
      CONFIG.IRL_SIGNAL_MAX_BOOST,
      Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, (player.irlBoost || CONFIG.IRL_SIGNAL_BASE_BOOST) + added)
    );
    player.irlLastMoveAt = now;
  } else {
    player.irlBoost = Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, player.irlBoost || CONFIG.IRL_SIGNAL_BASE_BOOST);
  }

  // Use street-level continuous projection (~150m privacy fuzz) instead of coarse 10-mile grid snapping!
  const projected =
    typeof sim.map.latLngToGridFloat === 'function'
      ? sim.map.latLngToGridFloat(lat, lng, 0.0014)
      : sim.map.latLngToGrid(lat, lng, CONFIG.IRL_PRIVACY_FUZZ_CELLS);
  const inFrontier =
    projected.inBounds && (typeof sim.isPlayable !== 'function' || sim.isPlayable(projected.x, projected.y));

  // If GPS is outside the unlocked Frontier, keep IRL boost in Hybrid Avatar mode instead of locking out!
  player.irlHybridAvatar = Boolean(hybridAvatar) || !inFrontier;

  let marchingDistanceCells = 0;
  let marchingDistanceMiles = 0;
  if (!player.irlHybridAvatar && inFrontier) {
    if (player.x == null || player.y == null) {
      player.x = projected.x;
      player.y = projected.y;
    } else {
      const dxCells = projected.x - player.x;
      const dyCells = projected.y - player.y;
      marchingDistanceCells = Number(Math.hypot(dxCells, dyCells).toFixed(1));
      const b = sim.map?.bounds;
      if (
        b &&
        Number.isFinite(b.minLat) &&
        Number.isFinite(b.maxLat) &&
        Number.isFinite(b.minLng) &&
        Number.isFinite(b.maxLng)
      ) {
        const midLatRad = (((b.minLat + b.maxLat) / 2) * Math.PI) / 180;
        const miPerCellY = ((b.maxLat - b.minLat) * 69.0) / Math.max(1, sim.H);
        const miPerCellX = ((b.maxLng - b.minLng) * 69.172 * Math.cos(midLatRad)) / Math.max(1, sim.W);
        marchingDistanceMiles = Number(Math.hypot(dxCells * miPerCellX, dyCells * miPerCellY).toFixed(1));
      } else {
        marchingDistanceMiles = Number((marchingDistanceCells * 10).toFixed(1));
      }
      setWaypoint(sim, player, projected.x, projected.y);
    }
  }

  return {
    x: projected.x,
    y: projected.y,
    inBounds: projected.inBounds,
    inFrontier,
    hybridAvatar: player.irlHybridAvatar,
    marchingDistanceCells,
    marchingDistanceMiles,
    movedMeters: Math.round(movedMeters),
    irlBoost: Number(player.irlBoost.toFixed(2))
  };
}

export function getEffectiveSpeed(sim, player, now = Date.now(), arePactAllies = null) {
  let mult = 1.0;
  if (player.speedBoostUntil && now < player.speedBoostUntil) {
    mult = player.speedMult || 1.0;
  } else if (player.speedBoostUntil) {
    player.speedMult = 1.0;
    player.speedBoostUntil = 0;
  }

  const irlSpeedBonus = player.irlLinked ? 1.1 : 1.0;
  const flagCarryDrag = player.stolenFlags?.length > 0 ? 0.88 : 1.0;

  // 360° Swarm Encirclement drag: getting surrounded from 2-4 directions pins you down!
  const encQ = player.encircledQuadrants || 0;
  const encircleDrag = encQ >= 3 ? 0.62 : encQ === 2 ? 0.82 : 1.0;

  const gx = Math.max(0, Math.min(sim.W - 1, Math.round(player.x)));
  const gy = Math.max(0, Math.min(sim.H - 1, Math.round(player.y)));
  const onLand = sim.land[gy * sim.W + gx] === 1;
  const onWall = typeof sim.hasWallAt === 'function' && sim.hasWallAt(gx, gy);

  // Warfare friction: marching deep through hostile goo drags movement speed down (Coalition allies = 0% drag!)
  let hostileDrag = 1.0;
  const enemyAmt =
    typeof sim.getHostileOozeAt === 'function'
      ? sim.getHostileOozeAt(gx, gy, player.faction_id, arePactAllies)
      : 0;
  if (enemyAmt > 0.3 && mult <= 1.0) {
    const severity = Math.min(1, enemyAmt / 14);
    const gangRelief = Math.min(0.4, (player.gangCount || 0) * 0.15);
    const drag = severity * CONFIG.ENEMY_GOO_DRAG_MAX * (1 - gangRelief);
    hostileDrag = Math.max(0.35, 1 - drag);
  }

  return (
    CONFIG.BASE_SPEED *
    mult *
    irlSpeedBonus *
    flagCarryDrag *
    encircleDrag *
    hostileDrag *
    (onLand ? 1.0 : 0.55) *
    (onWall ? 0.5 : 1.0)
  );
}

function pickBotTarget(sim, bot, state, safezone) {
  const unlockedHubs = typeof sim.getUnlockedHubs === 'function' ? sim.getUnlockedHubs() : sim.hubs;

  // 1. Haul stolen flags to Sanctuary Safezone OR friendly unlocked Hub!
  if (bot.stolenFlags?.length > 0) {
    const friendlyHub = unlockedHubs.find((h) => h.ownerFactionId === bot.faction_id);
    if (friendlyHub) return { x: friendlyHub.x, y: friendlyHub.y };
    if (safezone && safezone.phase !== 'SHOWDOWN') {
      return sim.snapToPlayableLand(
        safezone.x + (Math.random() - 0.5) * 4,
        safezone.y + (Math.random() - 0.5) * 4
      );
    }
  }

  // 2. Gravitate into Closing / Showdown Hotzone
  if (safezone && (safezone.phase === 'SHOWDOWN' || safezone.phase === 'CLOSING') && Math.random() < 0.72) {
    const angle = Math.random() * Math.PI * 2;
    const r = Math.random() * Math.max(3, safezone.radius * 0.6);
    return sim.snapToPlayableLand(safezone.x + Math.cos(angle) * r, safezone.y + Math.sin(angle) * r);
  }

  // 3. Hunt nearby LIVE rival streamers with flags
  const rivals = state.players.filter(
    (p) =>
      p.role === 'streamer' &&
      p.x != null &&
      (p.presence === 'live' || p.is_bot) &&
      p.faction_id !== bot.faction_id &&
      p.hasFlag
  );
  if (rivals.length && Math.random() < 0.45) {
    const target = rivals[Math.floor(Math.random() * rivals.length)];
    return sim.snapToPlayableLand(target.x, target.y);
  }

  // 4. Contest an unlocked unowned/enemy City Hub
  const candidateHubs = unlockedHubs.filter((h) => h.ownerFactionId !== bot.faction_id);
  if (candidateHubs.length && Math.random() < 0.75) {
    const hub = candidateHubs[Math.floor(Math.random() * candidateHubs.length)];
    return sim.snapToPlayableLand(hub.x + (Math.random() - 0.5) * 4, hub.y + (Math.random() - 0.5) * 4);
  }

  // 5. Fallback random playable land patrol sampled directly from active Frontier cells
  return randomPointInFrontier(sim);
}

export function stepMovement(sim, state, safezone, onArrive, { arePactAllies = null } = {}) {
  const now = Date.now();

  for (const p of state.players) {
    if (p.role !== 'streamer' || p.x == null || p.y == null) continue;

    // Decay IRL movement charge back down to base IRL boost
    if (p.irlLinked && p.irlBoost > CONFIG.IRL_SIGNAL_BASE_BOOST) {
      if (now - (p.irlLastMoveAt || 0) > CONFIG.IRL_BOOST_DECAY_MS) {
        p.irlBoost = Math.max(CONFIG.IRL_SIGNAL_BASE_BOOST, p.irlBoost - 0.02);
      }
    }

    // Resting (offline) streamers hold camp and do not march
    const isLive = p.presence === 'live' || p.is_bot;
    if (!isLive) {
      p.targetX = null;
      p.targetY = null;
      continue;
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
    const step = getEffectiveSpeed(sim, p, now, arePactAllies);

    if (dist <= step) {
      p.x = p.targetX;
      p.y = p.targetY;
      p.targetX = null;
      p.targetY = null;
      if (onArrive) onArrive(p);
    } else {
      const nextX = p.x + (dx / dist) * step;
      const nextY = p.y + (dy / dist) * step;
      // Keep inside unlocked Frontier
      if (typeof sim.isPlayable === 'function' && !sim.frontierMask[Math.round(nextY) * sim.W + Math.round(nextX)]) {
        p.targetX = null;
        p.targetY = null;
      } else {
        p.x = nextX;
        p.y = nextY;
      }
    }
  }
}
