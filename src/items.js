// Balanced 8-item Viewer Companion Shop catalog ($5–$40).
// Anti-P2W: No map-deleting nukes, per-target cooldowns, and paid Clash swings are hard-capped at ±35/side.
// Free chat + map turf always decide the war; shop drops create dramatic swings, breaches & escapes!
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
    prizePoolSplit: 0.5,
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
    prizePoolSplit: 0.5,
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
    prizePoolSplit: 0.5,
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
    prizePoolSplit: 0.2,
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
    prizePoolSplit: 0.5,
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
    prizePoolSplit: 0.6,
    clashSwing: 15,
    cooldownMs: 90_000,
    requiresLive: true,
    badge: 'Permanent Emitter • Flips on Capture',
    desc: 'Drops a permanent 150 HP Outpost that continuously emits goo — and flips sides if rivals surround it!',
    effect: { type: 'structure', structureType: 'mesh_node' }
  },

  // --- SABOTAGE A RIVAL (side: 'sabotage') ---
  {
    id: 'emp_snare',
    name: 'EMP Snare',
    icon: '🕸️',
    side: 'sabotage',
    category: 'offensive',
    price: 8,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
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
    prizePoolSplit: 1.0,
    clashSwing: 12,
    cooldownMs: 35_000,
    requiresLive: false,
    badge: 'Splits Walls • Kills Jammers • Flood Wave',
    desc: 'Precision strike (radius 4) that blows holes straight through rival Walls (unleashing dammed goo in a flood wave!) and knocks out enemy EW Signal Jammers. (Blocked by Aegis Dome.)',
    effect: { type: 'bunker_buster', radius: 4, oozeDmg: 10, structDmg: 100 }
  }
];

export function getItemById(id) {
  return ITEMS.find((item) => item.id === id) || null;
}
