import 'dotenv/config';

const num = (key, fallback) => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const PACING_PRESETS = {
  campaign: {
    id: 'campaign',
    name: '30-Day Season (Live Campaign)',
    baseSpeed: 0.032, // ~1.1 miles/sec on US map (~0.08 cells/s) — true ground trudging!
    enemyGooDragMax: 0.65, // up to 65% slowdown (~0.38 mi/s) wading through thick enemy goo
    clashDurationMs: 120_000, // 2 min TikTok-battle showdown
    clashCooldownMs: 90_000,
    flagRegenMs: 3_600_000, // 1 hour
    safezoneSanctuaryMs: 900_000, // 15 min
    safezoneClosingMs: 300_000, // 5 min
    safezoneShowdownMs: 600_000, // 10 min
    liveIdleTimeoutMs: 15 * 60_000, // 15 min without chat/move -> RESTING
    timelapseIntervalTicks: 1_500 // every 10 min (max ~4,320 frames over 30 days)
  },
  blitz: {
    id: 'blitz',
    name: 'Test Blitz (Fast Demo)',
    baseSpeed: 0.45,
    enemyGooDragMax: 0.45,
    clashDurationMs: 45_000,
    clashCooldownMs: 20_000,
    flagRegenMs: 180_000, // 3 min
    safezoneSanctuaryMs: 60_000,
    safezoneClosingMs: 45_000,
    safezoneShowdownMs: 60_000,
    liveIdleTimeoutMs: 120_000, // 2 min
    timelapseIntervalTicks: 25 // every 10s
  }
};

const envPacing = (process.env.GAME_PACING || 'campaign').toLowerCase();
const initialPacingId = envPacing === 'blitz' ? 'blitz' : 'campaign';

export const CONFIG = {
  PORT: num('PORT', 3000),
  MAP_PRESET: (process.env.MAP_PRESET || 'us').toLowerCase(),
  PACING: initialPacingId,
  TICK_MS: num('TICK_MS', 400), // 2.5 Hz simulation tick

  // 30-Day Season & Win Conditions
  CAMPAIGN_DURATION_DAYS: num('CAMPAIGN_DURATION_DAYS', 30),
  WIN_THRESHOLD: Number(process.env.WIN_THRESHOLD) || 0.6, // used in blitz mode only
  ROUND_RESET_SEC: num('ROUND_RESET_SEC', 15),

  // Escalating Campaign Multipliers (keeps Week 3-4 dramatic and winnable for late joiners)
  // Week 1: 1.0x | Week 2: 1.5x | Week 3: 2.0x | Week 4 (22-27): 3.0x | Final 72h (28-30): 5.0x
  CAMPAIGN_ACTS: [
    { minDay: 1, maxDay: 7, name: 'Week 1: The Crucible', mult: 1.0 },
    { minDay: 8, maxDay: 14, name: 'Week 2: Expansion', mult: 1.5 },
    { minDay: 15, maxDay: 21, name: 'Week 3: Total War', mult: 2.0 },
    { minDay: 22, maxDay: 27, name: 'Week 4: Final Push', mult: 3.0 },
    { minDay: 28, maxDay: 999, name: 'Final 72h: Sudden Death', mult: 5.0 }
  ],

  // Movement & Live/Resting Presence
  BASE_SPEED: PACING_PRESETS[initialPacingId].baseSpeed,
  ENEMY_GOO_DRAG_MAX: PACING_PRESETS[initialPacingId].enemyGooDragMax,
  LIVE_IDLE_TIMEOUT_MS: PACING_PRESETS[initialPacingId].liveIdleTimeoutMs,
  COMBAT_LOGOUT_MS: 60_000,
  TIMELAPSE_INTERVAL_TICKS: PACING_PRESETS[initialPacingId].timelapseIntervalTicks,

  // Optional IRL GPS Companion (modest bonus, never overrides desktop fairness)
  IRL_SIGNAL_BASE_BOOST: 1.1,
  IRL_SIGNAL_MAX_BOOST: 1.35,
  IRL_BOOST_DECAY_MS: 120_000,
  IRL_PRIVACY_FUZZ_CELLS: 1,

  // Gang / Pack Links (only LIVE allies link)
  GANG_LINK_RADIUS: 18,
  GANG_BONUS_PER_ALLY: 0.25,
  GANG_BONUS_CAP: 0.5,

  // Proximity Clashes & CTF Flags
  CLASH_RADIUS: 11,
  CLASH_DURATION_MS: num('CLASH_DURATION_MS', PACING_PRESETS[initialPacingId].clashDurationMs),
  CLASH_COOLDOWN_MS: num('CLASH_COOLDOWN_MS', PACING_PRESETS[initialPacingId].clashCooldownMs),
  MAX_PAID_SWING_PER_CLASH_SIDE: 35, // Anti-P2W: free chat + map turf must decide >=65%
  FLAG_REGEN_MS: num('FLAG_REGEN_MS', PACING_PRESETS[initialPacingId].flagRegenMs),
  FLAG_HIJACK_MS: num('FLAG_HIJACK_MS', 10 * 60_000), // 10 minutes of hijacked goo production on flag steal!
  FLAG_TROPHY_BONUS: 0.25,
  FLAG_BANK_CREDITS: 150,
  FLAG_BANK_SCORE: 150,
  CLASH_WIN_SCORE: 50,

  // Supply Crate / Care Package claim control rules (cannot claim while contested!)
  CRATE_CLAIM_RADIUS: 4, // must control this radius around the crate
  CRATE_CLAIM_OWNERSHIP_RATIO: 0.75, // >=75% of playable cells in radius owned by claimer's faction
  CRATE_CONTEST_STREAMER_RADIUS: 6, // rival LIVE streamer within 6 cells contests the crate

  // Viewer Ground Troopers ("Swarm / Foot Soldiers") — viewers WASD around generating 1 goo / interval!
  TROOPER_GOO_AMOUNT: 1.0, // exactly 1 goo per emission pulse
  TROOPER_EMIT_TICKS: 10, // every 10 ticks = 4 seconds (campaign) — ~29 active viewers = 1 live streamer!
  TROOPER_SPEED_MULT: 1.35, // slightly nimble on foot so viewer squads can flank & raid
  TROOPER_IDLE_TIMEOUT_MS: 3 * 60_000, // auto-despawn AFK tabs after 3 minutes
  TROOPER_MAX_PER_IP: 4, // anti-bot multi-tab limit per IP
  TROOPER_CLASH_BONUS_EACH: 0.18, // nearby troopers physically swarming a Live Clash help tip the bar
  TROOPER_CLASH_BONUS_CAP: 2.2, // capped so viewers assist decisively without breaking 1v1 clashes

  // Late-Joiner Rebel Drop & Anti-Snowball
  REBEL_LIVE_TICKS: 27_000, // 3 hours of actual LIVE streaming at 2.5 Hz
  REBEL_GOO_MULT: 1.5,
  REBEL_CLASH_MULT: 1.35,
  REBEL_SHIELD_MS: 60 * 60_000, // 60 min initial clash shield
  CROWN_MIN_SCORE: 300,
  CROWN_LEAD_RATIO: 1.1, // Must lead #2 by >10% to wear the #1 Crown Bounty
  CROWN_BOUNTY_MULT: 2.0,

  // Safezone / Hotzone Cycle
  SAFEZONE_SANCTUARY_MS: num('SAFEZONE_SANCTUARY_MS', PACING_PRESETS[initialPacingId].safezoneSanctuaryMs),
  SAFEZONE_CLOSING_MS: num('SAFEZONE_CLOSING_MS', PACING_PRESETS[initialPacingId].safezoneClosingMs),
  SAFEZONE_SHOWDOWN_MS: num('SAFEZONE_SHOWDOWN_MS', PACING_PRESETS[initialPacingId].safezoneShowdownMs),
  SAFEZONE_START_RADIUS: 24,
  SAFEZONE_END_RADIUS: 12,

  // Chat Fuel (Free viewers — sub-linear anti-zerg scaling)
  CHAT_USER_COOLDOWN_MS: 2500,
  CHAT_GOO_PULSE: 0.55,
  CHAT_CLASH_NUDGE: 1.25,
  CHAT_HYPE_WINDOW_MS: 15_000,
  CHAT_HYPE_DAMP: 0.14,

  // Simplified Mod Engineering & Electronic Warfare (paid from Faction War Chest)
  TOWER_COSTS: {
    wall: 30,
    turret: 60,
    beacon: 80,
    jammer: 45,
    decoy: 25
  },
  STRUCTURE_HP: {
    wall: 100,
    turret: 100,
    beacon: 120,
    mesh_node: 150,
    shield_dome: 100
  },
  STRUCTURE_CAPS: {
    wall: 14,
    turret: 8,
    beacon: 5
  },
  WALL_BARRIER_HEIGHT: 20.0,
  WALL_MAX_SEGMENT_CELLS: 20,

  // Modern Netwar Systems (Sleeper Cells, 360° Swarming, EW Jammer/Decoy, 24h Coalition Pacts)
  SLEEPER_AMBUSH_GOO: 3.0, // burst when a Dark sleeper goes HOT after infiltrating!
  SLEEPER_AMBUSH_COOLDOWN_MS: 60_000,
  SLEEPER_MIN_DARK_MS: 8_000,
  SWARM_ENCIRCLE_RADIUS: 14,
  JAMMER_DURATION_MS: 90_000,
  JAMMER_RADIUS: 16,
  DECOY_DURATION_MS: 75_000,
  PACT_DURATION_MS: 24 * 60 * 60_000 // 24-hour "Enemy of My Enemy" Coalition Pact
};

export function getCampaignAct(day) {
  const d = Math.max(1, Number(day) || 1);
  for (const act of CONFIG.CAMPAIGN_ACTS) {
    if (d >= act.minDay && d <= act.maxDay) return act;
  }
  return CONFIG.CAMPAIGN_ACTS[CONFIG.CAMPAIGN_ACTS.length - 1];
}

export function applyPacingPreset(presetId) {
  const p = PACING_PRESETS[presetId];
  if (!p) return null;
  CONFIG.PACING = p.id;
  CONFIG.BASE_SPEED = p.baseSpeed;
  CONFIG.ENEMY_GOO_DRAG_MAX = p.enemyGooDragMax;
  CONFIG.CLASH_DURATION_MS = p.clashDurationMs;
  CONFIG.CLASH_COOLDOWN_MS = p.clashCooldownMs;
  CONFIG.FLAG_REGEN_MS = p.flagRegenMs;
  CONFIG.SAFEZONE_SANCTUARY_MS = p.safezoneSanctuaryMs;
  CONFIG.SAFEZONE_CLOSING_MS = p.safezoneClosingMs;
  CONFIG.SAFEZONE_SHOWDOWN_MS = p.safezoneShowdownMs;
  CONFIG.LIVE_IDLE_TIMEOUT_MS = p.liveIdleTimeoutMs;
  CONFIG.TIMELAPSE_INTERVAL_TICKS = p.timelapseIntervalTicks;
  return p;
}
