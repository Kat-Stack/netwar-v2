const sim = require('./fluidSim');

const BASE_SPEED = 1.2; // grid cells per 400ms tick (~3 cells/sec)

function setWaypoint(player, x, y) {
  player.targetX = Math.max(1, Math.min(sim.W - 2, x));
  player.targetY = Math.max(1, Math.min(sim.H - 2, y));
}

function applySpeedModifier(player, mult, durationMs) {
  player.speedMult = mult;
  player.speedBoostUntil = Date.now() + durationMs;
}

function getEffectiveSpeed(player, now) {
  let mult = 1.0;
  if (player.speedBoostUntil && now < player.speedBoostUntil) {
    mult = player.speedMult || 1.0;
  } else if (player.speedBoostUntil) {
    player.speedMult = 1.0;
    player.speedBoostUntil = 0;
  }

  // Half speed if crossing water so nodes never get trapped on coastlines
  const gx = Math.round(player.x);
  const gy = Math.round(player.y);
  const onLand = sim.land[gy * sim.W + gx] === 1;
  return BASE_SPEED * mult * (onLand ? 1.0 : 0.5);
}

function pickBotTarget(bot) {
  // 65% chance to target an unowned or enemy City Hub, 35% chance to roam random US land
  const candidateHubs = sim.CITY_HUBS.filter(h => h.ownerFactionId !== bot.faction_id);
  if (candidateHubs.length && Math.random() < 0.65) {
    const hub = candidateHubs[Math.floor(Math.random() * candidateHubs.length)];
    return {
      x: hub.x + Math.round((Math.random() - 0.5) * 4),
      y: hub.y + Math.round((Math.random() - 0.5) * 4)
    };
  }

  for (let tries = 0; tries < 80; tries++) {
    const x = 6 + Math.floor(Math.random() * (sim.W - 12));
    const y = 6 + Math.floor(Math.random() * (sim.H - 12));
    if (sim.land[y * sim.W + x]) return { x, y };
  }
  return { x: Math.floor(sim.W / 2), y: Math.floor(sim.H / 2) };
}

function stepMovement(state, onArrive) {
  const now = Date.now();

  for (const p of state.players) {
    if (p.role !== 'streamer' || p.x == null || p.y == null) continue;

    // Autonomous Bot AI: pick a new target after idling 2–5 seconds
    const isBot = p.isBot || p.handle.startsWith('BotStreamer_');
    if (isBot && p.targetX == null) {
      if (!p.nextBotMoveAt) {
        p.nextBotMoveAt = now + 2000 + Math.random() * 3000;
      } else if (now >= p.nextBotMoveAt) {
        const dest = pickBotTarget(p);
        setWaypoint(p, dest.x, dest.y);
        p.nextBotMoveAt = 0;
      }
    }

    if (p.targetX == null || p.targetY == null) continue;

    const dx = p.targetX - p.x;
    const dy = p.targetY - p.y;
    const dist = Math.hypot(dx, dy);
    const step = getEffectiveSpeed(p, now);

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

module.exports = { setWaypoint, applySpeedModifier, stepMovement };
