// Add, edit, or remove items here — server.js and /shop render directly from this list.
const ITEMS = [
  // --- ECONOMY & CAPTURABLE NODES ---
  {
    id: 'fund',
    name: 'War Chest Drop',
    category: 'economy',
    price: 20,
    warChestSplit: 0.8,   // 80% to faction War Chest
    prizePoolSplit: 0.2,  // 20% to macro Prize Pool
    desc: 'Injects cash directly into the faction War Chest so Mods can build.',
    effect: { type: 'fund', amount: 100 }
  },
  {
    id: 'mesh_node',
    name: 'Mesh Node (Capturable)',
    category: 'capturable',
    price: 50,
    warChestSplit: 0.4,
    prizePoolSplit: 0.6,
    desc: 'Drops a persistent emitter on the streamer. Generates ooze for whichever faction surrounds it—can be flipped by enemy raids.',
    effect: { type: 'structure', structureType: 'mesh_node' }
  },

  // --- DEFENSIVE & BUFFS ---
  {
    id: 'surge',
    name: 'Ooze Surge',
    category: 'defensive',
    price: 10,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Instant burst of friendly ooze around the target streamer.',
    effect: { type: 'surge', radius: 5, amount: 14 }
  },
  {
    id: 'shield',
    name: 'Emergency Shield',
    category: 'defensive',
    price: 25,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Deploys a defensive Shield dome on the streamer.',
    effect: { type: 'structure', structureType: 'shield' }
  },
  {
    id: 'turret',
    name: 'Nullifier Turret',
    category: 'defensive',
    price: 35,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Deploys an automated Nullifier that vaporizes nearby enemy ooze.',
    effect: { type: 'structure', structureType: 'nullifier' }
  },

  // --- OFFENSIVE TIERS (Notebook Damage Scale) ---
  {
    id: 'drone',
    name: 'Drone Strike (50 dmg)',
    category: 'offensive',
    price: 5,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Precision strike that clears a small pocket of ooze.',
    effect: { type: 'blast', radius: 3, power: 50, destroysStructures: false }
  },
  {
    id: 'nuke',
    name: 'Tactical Nuke (500 dmg)',
    category: 'offensive',
    price: 25,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Heavy blast that wipes a medium zone of ooze.',
    effect: { type: 'blast', radius: 7, power: 500, destroysStructures: false }
  },
  {
    id: 'meteor',
    name: 'Meteor Impact (5,000 dmg)',
    category: 'offensive',
    price: 100,
    warChestSplit: 0.4,
    prizePoolSplit: 0.6,
    desc: 'Massive crater that vaporizes ooze and enemy towers in the blast zone.',
    effect: { type: 'blast', radius: 12, power: 5000, destroysStructures: true }
  },
  {
    id: 'cybonk',
    name: 'CYBONK (50,000 dmg)',
    category: 'offensive',
    price: 500,
    warChestSplit: 0.3,
    prizePoolSplit: 0.7,
    desc: 'Apocalyptic regional wipe. Clears ooze and structures across a huge radius.',
    effect: { type: 'blast', radius: 20, power: 50000, destroysStructures: true }
  },
    {
    id: 'turbo',
    name: 'Turbo Boost (2.5x Speed)',
    category: 'defensive',
    price: 5,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Supercharges the target streamer to 2.5x travel speed for 30 seconds.',
    effect: { type: 'speed', mult: 2.5, durationMs: 30000 }
  },
  {
    id: 'emp_slow',
    name: 'EMP Snare (0.35x Speed)',
    category: 'offensive',
    price: 10,
    warChestSplit: 0.5,
    prizePoolSplit: 0.5,
    desc: 'Cripples a rival streamer to 35% movement speed for 20 seconds.',
    effect: { type: 'speed', mult: 0.35, durationMs: 20000 }
  }

];

function getItemById(id) {
  return ITEMS.find(item => item.id === id) || null;
}

module.exports = { ITEMS, getItemById };
