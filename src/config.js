import 'dotenv/config';

const num = (key, fallback) => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const PACING_PRESETS = {
  blitz: {
    id: 'blitz',
    name: 'Test Blitz (Fast)',
    baseSpeed: 1.65,
    enemyGooDragMax: 0.35, // up to 35% slowdown in thick enemy goo
    clashDurationMs: 45_000,
    clashCooldownMs: 20_000,
    flagRegenMs: 180_000, // 3 min
    safezoneSanctuaryMs: 60_000,
    safezoneClosingMs: 45_000,
    safezoneShowdownMs: 60_000
  },
  campaign: {
    id: 'campaign',
    name: 'Live Campaign (Warfare)',
    baseSpeed: 0.45,
    enemyGooDragMax: 0.55, // up to 55% slowdown pushing through hostile territory
    clashDurationMs: 150_000, // 2.5 min TikTok-battle showdown
    clashCooldownMs: 90_000,
    flagRegenMs: 7_200_000, // 2 hours
    safezoneSanctuaryMs: 900_000, // 15 min
    safezoneClosingMs: 300_000, // 5 min
    safezoneShowdownMs: 600_000 // 10 min
  }
};

const initialPacingId =
  (process.env.GAME_PACING || 'blitz').toLowerCase() === 'campaign' ? 'campaign' : 'blitz';

export const CONFIG = {
  PORT: num('PORT', 3000),
  MAP_PRESET: (process.env.MAP_PRESET || 'americas').toLowerCase(),
  PACING: initialPacingId,
  TICK_MS: num('TICK_MS', 400), // 2.5 Hz simulation tick
  WIN_THRESHOLD: Number(process.env.WIN_THRESHOLD) || 0.6,
  ROUND_RESET_SEC: num('ROUND_RESET_SEC', 15),

  // Movement & Hybrid IRL
  BASE_SPEED: PACING_PRESETS[initialPacingId].baseSpeed,
  ENEMY_GOO_DRAG_MAX: PACING_PRESETS[initialPacingId].enemyGooDragMax,
  IRL_SIGNAL_BASE_BOOST: 1.35, // linked GPS passive bonus
  IRL_SIGNAL_MAX_BOOST: 2.0, // max boost when actively moving IRL
  IRL_BOOST_DECAY_MS: 120_000,
  IRL_PRIVACY_FUZZ_CELLS: 1,

  // Gang / Pack Links
  GANG_LINK_RADIUS: 18,
  GANG_BONUS_PER_ALLY: 0.2,
  GANG_BONUS_CAP: 0.8,

  // Proximity Clashes & CTF Flags
  CLASH_RADIUS: 11,
  CLASH_DURATION_MS: num('CLASH_DURATION_MS', PACING_PRESETS[initialPacingId].clashDurationMs),
  CLASH_COOLDOWN_MS: num('CLASH_COOLDOWN_MS', PACING_PRESETS[initialPacingId].clashCooldownMs),
  FLAG_REGEN_MS: num('FLAG_REGEN_MS', PACING_PRESETS[initialPacingId].flagRegenMs),
  FLAG_TROPHY_BONUS: 0.25,
  FLAG_BANK_CREDITS: 150,

  // Safezone Cycle
  SAFEZONE_SANCTUARY_MS: num('SAFEZONE_SANCTUARY_MS', PACING_PRESETS[initialPacingId].safezoneSanctuaryMs),
  SAFEZONE_CLOSING_MS: num('SAFEZONE_CLOSING_MS', PACING_PRESETS[initialPacingId].safezoneClosingMs),
  SAFEZONE_SHOWDOWN_MS: num('SAFEZONE_SHOWDOWN_MS', PACING_PRESETS[initialPacingId].safezoneShowdownMs),
  SAFEZONE_START_RADIUS: 28,
  SAFEZONE_END_RADIUS: 13,

  // Nullifier 6-stack suppression curve: 1->30%, 2->55%, 3->75%, 4->90%, 5->99%, 6+->100% full kill
  NULLIFIER_CURVE: [0, 0.3, 0.55, 0.75, 0.9, 0.99, 1.0],

  // Chat Fuel (Free viewers)
  CHAT_USER_COOLDOWN_MS: 2500,
  CHAT_GOO_PULSE: 0.55,
  CHAT_CLASH_NUDGE: 1.6,
  CHAT_HYPE_WINDOW_MS: 15_000,

  // Mod Towers & Engineering (paid from Faction War Chest)
  TOWER_COSTS: {
    wall: 25,
    nullifier: 50,
    shield: 75,
    sprayer: 100,
    relay: 60
  },
  WALL_BARRIER_HEIGHT: 18.0, // raises effective terrain height by +18 to steer & channel goo
  WALL_MAX_SEGMENT_CELLS: 24
};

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
  return p;
}
