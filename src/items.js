// Modular Viewer Companion Shop catalog.
// Every paid item impacts the live battlefield AND feeds Faction Credits + Prize Pool.
export const ITEMS = [
  // --- ECONOMY & CAPTURABLE HARDWARE ---
  {
    id: 'fund',
    name: 'War Chest Drop',
    category: 'economy',
    price: 20,
    warChestSplit: 0.8,
    prizePoolSplit: 0.2,
    clashSwing: 8,
    desc: 'Injects +100 Faction Credits straight into the team War Chest so Mods can fortify.',
    effect: { type: 'fund', amount: 100 }
  },
  {
    id: 'mesh_node',
    name: 'Mesh Node (Capturable)',
    category: 'capturable',
    price: 50,
    warChestSplit: 0.4,
    prizePoolSplit: 0.6,
    clashSwing: 14,
    desc: 'Drops a persistent emitter on the streamer. Flips to whichever faction surrounds it with goo.',
    effect: { type: 'structure', structureType: 'mesh_node' }
  },

  // --- DEFENSIVE & BATTLE BUFFS ---
  {
    id: 'wall',
    name: 'Tactical Wall Berm',
    category: 'defensive',
    price: 15,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    clashSwing: 10,
    desc: 'Constructs a fortified barrier wall beside the streamer to block rival goo or channel friendly goo.',
    effect: { type: 'wall', length: 9 }
  },
  {
    id: 'surge',
    name: 'Goo Surge',
    category: 'defensive',
    price: 10,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    clashSwing: 14,
    desc: 'Instant burst of friendly goo + strong push in any active Live Clash.',
    effect: { type: 'surge', radius: 5, amount: 14 }
  },
  {
    id: 'turbo',
    name: 'Turbo Boost (2.5x Speed)',
    category: 'defensive',
    price: 5,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    clashSwing: 8,
    desc: 'Supercharges the target streamer to 2.5x travel speed for 30s — great for flag escapes or raids.',
    effect: { type: 'speed', mult: 2.5, durationMs: 30_000 }
  },
  {
    id: 'shield',
    name: 'Emergency Shield',
    category: 'defensive',
    price: 25,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    clashSwing: 18,
    desc: 'Deploys a defensive Shield dome on the streamer that vaporizes incoming rival goo.',
    effect: { type: 'structure', structureType: 'shield' }
  },
  {
    id: 'turret',
    name: 'Nullifier Turret',
    category: 'defensive',
    price: 35,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    clashSwing: 20,
    desc: 'Deploys an automated Nullifier tower that clears nearby enemy territory.',
    effect: { type: 'structure', structureType: 'nullifier' }
  },

  // --- OFFENSIVE STRIKES & SABOTAGE ---
  {
    id: 'drone',
    name: 'Drone Strike',
    category: 'offensive',
    price: 5,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
    clashSwing: 10,
    desc: 'Precision strike that clears a small pocket of rival goo and jolts their Clash bar.',
    effect: { type: 'blast', radius: 3, power: 80, destroysStructures: false }
  },
  {
    id: 'emp_slow',
    name: 'EMP Snare (0.35x Speed)',
    category: 'offensive',
    price: 10,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
    clashSwing: 12,
    desc: 'Cripples a rival streamer to 35% movement speed for 20s so your pack can catch them.',
    effect: { type: 'speed', mult: 0.35, durationMs: 20_000 }
  },
  {
    id: 'nuke',
    name: 'Tactical Nuke',
    category: 'offensive',
    price: 25,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
    clashSwing: 24,
    desc: 'Heavy blast that wipes a medium zone of goo and slams the target in Live Clashes.',
    effect: { type: 'blast', radius: 7, power: 500, destroysStructures: false }
  },
  {
    id: 'meteor',
    name: 'Meteor Impact',
    category: 'offensive',
    price: 100,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
    clashSwing: 40,
    desc: 'Massive crater that vaporizes goo AND enemy towers in the blast zone.',
    effect: { type: 'blast', radius: 12, power: 5000, destroysStructures: true }
  },
  {
    id: 'cybonk',
    name: 'CYBONK Strike',
    category: 'offensive',
    price: 500,
    warChestSplit: 0.0,
    prizePoolSplit: 1.0,
    clashSwing: 75,
    desc: 'Apocalyptic regional wipe. Clears goo and structures across a massive radius.',
    effect: { type: 'blast', radius: 20, power: 50_000, destroysStructures: true }
  }
];

export function getItemById(id) {
  return ITEMS.find((item) => item.id === id) || null;
}
