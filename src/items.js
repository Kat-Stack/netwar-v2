// Balanced Viewer Companion Shop catalog ($5–$40) + Zero-P2W Season 1 Swarm Pass & Hit Contract Bounties.
// Anti-P2W: No map-deleting nukes, per-target cooldowns, and paid Clash swings are hard-capped at ±35/side.
// Free chat + map turf always decide the war; shop drops create dramatic swings, breaches & escapes!
// Transparent 3-way revenue splits:
//   - Help drops:     50% Streamer / 30% Prize Pool / 20% Platform
//   - Sabotage drops: 25% Victim Hazard Pay / 50% Prize Pool / 25% Platform
//   - Swarm Pass:     20% Referring Streamer / 30% Prize Pool / 50% Platform
export const ITEMS = [
  // --- HELP YOUR STREAMER (side: 'help') ---
  {
    id: 'turbo',
    name: 'Turbo Boost',
    icon: '⚡',
    side: 'help',
    category: 'defensive',
    price: 5,
    warChestSplit: 0.5,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 6,
    cooldownMs: 15_000,
    requiresLive: true,
    badge: '2.2x Speed • 25s • Cleanses EMP',
    desc: 'Supercharges your streamer to 2.2x travel speed for 25s and clears any EMP Snare — clutch for flag escapes.',
    effect: { type: 'speed', mult: 2.2, durationMs: 25_000, cleanseEmp: true }
  },
  {
    id: 'goo_surge',
    name: 'Goo Surge',
    icon: '🌊',
    side: 'help',
    category: 'defensive',
    price: 10,
    warChestSplit: 0.5,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 10,
    cooldownMs: 20_000,
    requiresLive: true,
    badge: 'Radius 4 Burst • +10 Clash',
    desc: 'Instant tidal burst of friendly goo around your streamer + strong push in any active Live Clash.',
    effect: { type: 'surge', radius: 4, amount: 10 }
  },
  {
    id: 'emergency_wall',
    name: 'Emergency Wall',
    icon: '🧱',
    side: 'help',
    category: 'defensive',
    price: 12,
    warChestSplit: 0.5,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 8,
    cooldownMs: 30_000,
    requiresLive: true,
    badge: '9-Cell Dam • 100 HP',
    desc: 'Slams a 100 HP fortified wall berm beside your streamer facing the nearest rival to dam incoming goo.',
    effect: { type: 'wall', length: 9 }
  },
  {
    id: 'war_chest',
    name: 'War Chest Drop',
    icon: '💰',
    side: 'help',
    category: 'economy',
    price: 20,
    warChestSplit: 0.8,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 5,
    cooldownMs: 10_000,
    requiresLive: false,
    badge: '+$120 Faction Credits',
    desc: 'Drops +$120 straight into the faction War Chest so Mods can fortify Walls, Turrets & Beacons (works offline too).',
    effect: { type: 'fund', amount: 120 }
  },
  {
    id: 'shield_dome',
    name: 'Aegis Dome',
    icon: '🛡️',
    side: 'help',
    category: 'defensive',
    price: 25,
    warChestSplit: 0.5,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 14,
    cooldownMs: 60_000,
    requiresLive: true,
    badge: '45s Dome • Blocks 1 Bunker Buster',
    desc: 'Deploys a 45s defensive dome on your streamer that vaporizes nearby rival goo AND intercepts 1 incoming Bunker Buster.',
    effect: { type: 'shield_dome', durationMs: 45_000, radius: 6 }
  },
  {
    id: 'mesh_node',
    name: 'Capturable Outpost',
    icon: '📡',
    side: 'help',
    category: 'capturable',
    price: 40,
    warChestSplit: 0.4,
    streamerSplit: 0.50,
    prizePoolSplit: 0.30,
    platformSplit: 0.20,
    clashSwing: 15,
    cooldownMs: 90_000,
    requiresLive: true,
    badge: 'Permanent Emitter • Flips on Capture',
    desc: 'Drops a permanent 150 HP Outpost that continuously emits goo — and flips sides if rivals surround it!',
    effect: { type: 'structure', structureType: 'mesh_node' }
  },

  // --- SABOTAGE A RIVAL (side: 'sabotage' — 25% Victim Hazard Pay!) ---
  {
    id: 'emp_snare',
    name: 'EMP Snare',
    icon: '🕸️',
    side: 'sabotage',
    category: 'offensive',
    price: 8,
    warChestSplit: 0.0,
    streamerSplit: 0.25,
    prizePoolSplit: 0.50,
    platformSplit: 0.25,
    clashSwing: 8,
    cooldownMs: 30_000,
    requiresLive: true,
    badge: '0.4x Speed • 15s',
    desc: 'Cripples a live rival streamer to 40% movement speed for 15s — perfect for catching flag thieves before they bank!',
    effect: { type: 'speed', mult: 0.4, durationMs: 15_000 }
  },
  {
    id: 'bunker_buster',
    name: 'Bunker Buster',
    icon: '💣',
    side: 'sabotage',
    category: 'offensive',
    price: 15,
    warChestSplit: 0.0,
    streamerSplit: 0.25,
    prizePoolSplit: 0.50,
    platformSplit: 0.25,
    clashSwing: 12,
    cooldownMs: 35_000,
    requiresLive: false,
    badge: 'Splits Walls • Kills Jammers • Flood Wave',
    desc: 'Precision strike (radius 4) that blows holes straight through rival Walls (unleashing dammed goo in a flood wave!) and knocks out enemy EW Signal Jammers. (Blocked by Aegis Dome.)',
    effect: { type: 'bunker_buster', radius: 4, oozeDmg: 10, structDmg: 100 }
  },

  // --- ZERO-P2W COSMETIC PASS (side: 'cosmetic') ---
  {
    id: 'swarm_pass',
    name: 'Season 1 Swarm Pass',
    icon: '⭐',
    side: 'cosmetic',
    category: 'cosmetic',
    price: 5,
    warChestSplit: 0,
    streamerSplit: 0.20,
    prizePoolSplit: 0.30,
    platformSplit: 0.50,
    clashSwing: 0,
    cooldownMs: 5000,
    requiresLive: false,
    badge: 'Zero-P2W Cosmetic • ⭐ Veteran Flair',
    desc: 'Unlocks permanent Season 1 ⭐ Veteran Trooper badge, golden radar halo, and custom Go Hot ambush callout. 20% goes to your referring streamer!',
    effect: { type: 'swarm_pass' }
  }
];

export const BOUNTY_TIERS = [25, 50, 100];
export const BOUNTY_SPLITS = { hunter: 0.70, prizePool: 0.15, platform: 0.15 };

/**
 * Computes exact integer cent splits with any rounding remainder allocated to platformCents
 * so that `streamerCents + prizePoolCents + platformCents === grossCents` strictly.
 */
export function computeSplitCents(
  priceUsd,
  { streamerSplit = 0, prizePoolSplit = 0, platformSplit = 0 } = {}
) {
  const grossCents = Math.max(0, Math.round(Number(priceUsd || 0) * 100));
  const rawStreamer = Math.max(0, Math.round(grossCents * Number(streamerSplit || 0)));
  const streamerCents = Math.min(grossCents, rawStreamer);
  const rawPrizePool = Math.max(0, Math.round(grossCents * Number(prizePoolSplit || 0)));
  const prizePoolCents = Math.min(grossCents - streamerCents, rawPrizePool);
  const platformCents = grossCents - streamerCents - prizePoolCents;
  void platformSplit;
  return { grossCents, streamerCents, prizePoolCents, platformCents };
}

export function getItemById(id) {
  return ITEMS.find((item) => item.id === id) || null;
}
