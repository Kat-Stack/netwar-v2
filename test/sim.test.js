import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMap } from '../src/maps/index.js';
import { FluidSim } from '../src/sim/fluidSim.js';
import { SafezoneController } from '../src/sim/safezone.js';
import { CombatSystem } from '../src/sim/combat.js';
import { updateIrlGps, getEffectiveSpeed } from '../src/sim/movement.js';
import { ChatFuelManager } from '../src/chat/manager.js';
import { DiplomacyController } from '../src/diplomacy.js';
import { GameStore } from '../src/store.js';

function makePlayer(overrides = {}) {
  return {
    id: 1,
    handle: 'StreamerA',
    role: 'streamer',
    faction_id: 1,
    x: 40,
    y: 40,
    targetX: null,
    targetY: null,
    speedMult: 1,
    speedBoostUntil: 0,
    irlLinked: false,
    irlHybridAvatar: false,
    irlBoost: 1,
    irlLastMoveAt: 0,
    irlLastLat: null,
    irlLastLng: null,
    gangCount: 0,
    gangMult: 1,
    hasFlag: true,
    flagRegenAt: 0,
    stolenFlags: [],
    clashCooldownUntil: 0,
    inSafezone: false,
    chatHype: 0,
    ...overrides
  };
}

test('Map presets build valid Natural Earth coastlines, hubs, and Web Mercator projections', () => {
  for (const preset of ['americas', 'us']) {
    const map = buildMap(preset);
    assert.ok(map.totalLandCells > 5000, `${preset} should have high-res real land cells`);
    for (const h of map.hubs) {
      assert.equal(map.land[h.y * map.W + h.x], 1, `Hub ${h.name} must sit on land`);
    }
  }

  const americas = buildMap('americas');
  const nyc = americas.latLngToGrid(40.7128, -74.006);
  const saoPaulo = americas.latLngToGrid(-23.5505, -46.6333);
  assert.equal(nyc.inBounds, true);
  assert.equal(saoPaulo.inBounds, true);
  assert.ok(saoPaulo.y > nyc.y, 'São Paulo must be south of NYC on Americas map');

  // Verify round-trip Web Mercator precision (< 1 degree tolerance on continental grid)
  const back = americas.gridToLngLat(saoPaulo.x, saoPaulo.y);
  assert.ok(Math.abs(back.lat - -23.5505) < 1.0, 'Mercator gridToLngLat round-trip lat should align');
  assert.ok(Math.abs(back.lng - -46.6333) < 1.0, 'Mercator gridToLngLat round-trip lng should align');
});

test('FluidSim supports faction IDs > 255 and Voronoi territory splits', () => {
  const sim = new FluidSim('us');
  const pA = makePlayer({ id: 1, faction_id: 300, x: 30, y: 40 });
  const pB = makePlayer({ id: 2, faction_id: 512, x: 90, y: 40 });
  const state = { players: [pA, pB], structures: [] };

  for (let i = 0; i < 6; i++) sim.step(state);

  const sparse = sim.getSparseTriples();
  assert.ok(sparse.length > 0 && sparse.length % 3 === 0);

  const seenFactions = new Set();
  for (let i = 0; i < sparse.length; i += 3) {
    seenFactions.add(sparse[i + 1]);
  }
  assert.ok(seenFactions.has(300), 'Faction ID 300 should survive sparse packing without 8-bit wrap');
  assert.ok(seenFactions.has(512), 'Faction ID 512 should survive sparse packing without 8-bit wrap');

  // Voronoi split faction 300 into 301 (west) and 302 (east)
  sim.applySurge(30, 40, 300, 6, 10);
  sim.splitFactionOoze(300, [
    { factionId: 301, x: 26, y: 40 },
    { factionId: 302, x: 34, y: 40 }
  ]);
  const counts = sim.getFactionCellCounts();
  assert.equal(counts[300] || 0, 0, 'Old faction 300 ooze should be reassigned');
  assert.ok((counts[301] || 0) > 0 && (counts[302] || 0) > 0, 'Both splinters should inherit local ooze');
});

test('Gang links, Proximity Clashes, Flag Steals, and Safezone Banking', () => {
  const sim = new FluidSim('us');
  const sz = new SafezoneController(sim);
  // Place Safezone far away from initial clash site so it does not shield them
  sz.zone.x = 110;
  sz.zone.y = 30;
  sz.zone.radius = 12;
  sz.zone.phase = 'SANCTUARY';

  const combat = new CombatSystem();
  const a1 = makePlayer({ id: 1, handle: 'Alpha1', faction_id: 1, x: 50, y: 40 });
  const a2 = makePlayer({ id: 2, handle: 'Alpha2', faction_id: 1, x: 54, y: 40 }); // Linked gang mate!
  const b1 = makePlayer({ id: 3, handle: 'Bravo1', faction_id: 2, x: 53, y: 42 }); // Rival in clash range!
  const state = { players: [a1, a2, b1], structures: [] };

  const events = [];
  combat.step(sim, state, sz, { onEvent: (e) => events.push(e) });

  assert.equal(a1.gangCount, 1);
  assert.ok(a1.gangMult > 1.0, 'Linked faction-mates should get a gang multiplier');
  assert.equal(combat.clashes.size, 1, 'Nearby rivals outside safezone should trigger a Live Clash');

  // Push momentum to +100 to resolve Clash in Alpha1's favor
  combat.nudgeClashForPlayer(a1.id, 100, false);
  combat.step(sim, state, sz, { onEvent: (e) => events.push(e) });

  assert.equal(b1.hasFlag, false, 'Defeated rival should lose their flag');
  assert.ok(b1.flagRegenAt > Date.now(), 'Defeated rival flag should enter regen cooldown');
  assert.equal(a1.stolenFlags.length, 1, 'Winner should hold stolen enemy flag');

  // Move Alpha1 into Sanctuary Safezone to bank the stolen flag
  a1.x = 110;
  a1.y = 30;
  let bankedCredits = 0;
  combat.step(sim, state, sz, {
    onBankFlag: (_p, banked, credits) => {
      bankedCredits = credits;
      assert.equal(banked.length, 1);
    }
  });
  assert.ok(bankedCredits > 0, 'Banking a stolen flag in Safezone should award War Chest credits');
  assert.equal(a1.stolenFlags.length, 0, 'Stolen flag should clear after banking');
});

test('ChatFuelManager enforces anti-spam cooldown and fuels ooze + Clash bar', () => {
  const sim = new FluidSim('us');
  const combat = new CombatSystem();
  const a = makePlayer({ id: 1, handle: 'KickHero', faction_id: 1, x: 50, y: 40 });
  const b = makePlayer({ id: 2, handle: 'Rival', faction_id: 2, x: 52, y: 40 });
  const store = { state: { players: [a, b], structures: [] } };

  const sz = new SafezoneController(sim);
  sz.zone.x = 120;
  sz.zone.y = 30;
  combat.step(sim, store.state, sz);
  assert.equal(combat.clashes.size, 1);

  const mgr = new ChatFuelManager({ store, sim, combat });
  const now = Date.now();
  const r1 = mgr.ingestMessage(a.id, { userId: 'u1', username: 'Viewer1', text: 'GO!', timestamp: now });
  const r2 = mgr.ingestMessage(a.id, { userId: 'u1', username: 'Viewer1', text: 'SPAM', timestamp: now + 100 });
  const r3 = mgr.ingestMessage(a.id, { userId: 'u2', username: 'Viewer2', text: 'W STREAM', timestamp: now + 200 });

  assert.equal(r1.accepted, true);
  assert.equal(r1.pushedClash, true);
  assert.equal(r2.accepted, false, 'Same user within cooldown should be rate-limited');
  assert.equal(r3.accepted, true, 'Distinct chatter should fuel the node immediately');
  assert.ok(sim.getLocalOozeStrength(50, 40, 1, 3) > 0, 'Chat messages should generate micro-ooze');
});

test('Hybrid IRL GPS boosts signal on movement and respects Hybrid Avatar mode', () => {
  const sim = new FluidSim('americas');
  const p = makePlayer({ id: 1, x: 30, y: 30 });

  const r1 = updateIrlGps(sim, p, { lat: 40.7128, lng: -74.006, hybridAvatar: false });
  assert.ok(r1.irlBoost >= 1.35);
  assert.equal(p.irlLinked, true);
  assert.ok(p.targetX != null, 'Direct IRL mode should steer node toward fuzzed GPS grid cell');

  // Walk ~250m north in Hybrid Avatar mode
  p.targetX = null;
  p.targetY = null;
  const r2 = updateIrlGps(sim, p, { lat: 40.7152, lng: -74.006, hybridAvatar: true });
  assert.ok(r2.movedMeters > 100);
  assert.ok(r2.irlBoost > r1.irlBoost, 'Real-world movement should increase IRL Signal Boost');
  assert.equal(p.targetX, null, 'Hybrid Avatar mode should not override virtual node position');
});

test('Nullifier 6-stack curve (30/55/75/90/99/100%) suppresses below 6 and fully kills at 6', () => {
  const sim = new FluidSim('us');
  const cx = 120;
  const cy = 74;
  const landCell = sim.map.snapToNearestLand(cx, cy);
  const idx = landCell.y * sim.W + landCell.x;

  // Test 1 through 5 Nullifiers: progressive suppression, never 100% kill
  let prevResidual = Infinity;
  for (let count = 1; count <= 5; count++) {
    sim.clearMap();
    sim.faction[idx] = 1;
    sim.ooze[idx] = 20;
    const structures = Array.from({ length: count }, (_, k) => ({
      id: k + 1,
      type: 'nullifier',
      x: landCell.x,
      y: landCell.y,
      factionId: 2
    }));
    sim.step({ players: [], structures });
    assert.ok(sim.ooze[idx] > 0, `${count} Nullifier(s) must suppress/slow without 100% killing`);
    assert.ok(sim.ooze[idx] <= prevResidual, `${count} Nullifiers should suppress more than ${count - 1}`);
    prevResidual = sim.ooze[idx];
  }

  // Test 6 overlapping Nullifiers: 100% full kill!
  sim.clearMap();
  sim.faction[idx] = 1;
  sim.ooze[idx] = 20;
  const sixNullifiers = Array.from({ length: 6 }, (_, k) => ({
    id: k + 1,
    type: 'nullifier',
    x: landCell.x,
    y: landCell.y,
    factionId: 2
  }));
  sim.step({ players: [], structures: sixNullifiers });
  assert.equal(sim.ooze[idx], 0, '6 overlapping Nullifiers must 100% kill enemy ooze');
});

test('Enemy-goo drag slows streamer movement in hostile territory', () => {
  const sim = new FluidSim('us');
  const cell = sim.map.snapToNearestLand(120, 74);
  const p = makePlayer({ id: 1, faction_id: 1, x: cell.x, y: cell.y });

  const cleanSpeed = getEffectiveSpeed(sim, p);
  sim.applySurge(cell.x, cell.y, 2, 3, 18); // Thick hostile faction 2 ooze
  const draggedSpeed = getEffectiveSpeed(sim, p);
  assert.ok(draggedSpeed < cleanSpeed * 0.8, 'Deep enemy goo should meaningfully drag movement speed');
});

test('Anti-troll Diplomacy requires real votes and quorum for Split & Merge', async () => {
  const sim = new FluidSim('us');
  const store = new GameStore();
  store.state.factions = {
    1: { id: 1, name: 'Faction A', color: '#ff0000', war_chest: 300 },
    2: { id: 2, name: 'Faction B', color: '#00ff00', war_chest: 300 }
  };
  const p1 = makePlayer({ id: 1, handle: 'Troll', faction_id: 1, is_bot: false });
  const p2 = makePlayer({ id: 2, handle: 'Ally1', faction_id: 1, is_bot: false });
  const p3 = makePlayer({ id: 3, handle: 'Ally2', faction_id: 1, is_bot: false });
  const p4 = makePlayer({ id: 4, handle: 'LeaderB', faction_id: 2, is_bot: false });
  store.state.players = [p1, p2, p3, p4];
  store._scheduleJsonSave = () => {};

  const dip = new DiplomacyController(store, sim);

  // 1. Solo troll calls a Split and votes alone -> MUST NOT auto-resolve, and MUST fail quorum on resolve!
  const res = await dip.startSplit(p1, 1, ['TrollSplinter', 'Other'], false, new Map(), () => {});
  assert.equal(res.ok, true);
  assert.ok(dip.activeProposal, 'Split must stay open for real votes');

  dip.castVote(p1.id, 'TrollSplinter', new Map(), () => {});
  assert.ok(dip.activeProposal, '1 voter out of 3 must NOT auto-resolve');

  await dip.resolveProposal(() => {}, false);
  assert.equal(p2.faction_id, 1, 'Loyalists must stay in Faction 1 when split fails quorum');
  assert.equal(p1.faction_id, 1, 'Solo troll split without quorum must be rejected');

  // 2. Merge requires majority YES from BOTH factions
  dip.factionCooldowns = {};
  await dip.startMerge(p1, 1, 2, 'MegaEmpire', false, new Map(), () => {});
  dip.castVote(p1.id, 'MegaEmpire', new Map(), () => {});
  dip.castVote(p4.id, 'MegaEmpire', new Map(), () => {});
  // Faction 1 only has 1/3 YES (needs 2/3) -> must be rejected!
  await dip.resolveProposal(() => {}, false);
  assert.equal(p1.faction_id, 1, 'Merge without majority in Faction 1 must be rejected');
});

test('Goo is strictly conserved (no passive ocean or storm decay) and slows as circle expands', () => {
  const sim = new FluidSim('us');
  const cell = sim.map.snapToNearestLand(140, 74);
  sim.applySurge(cell.x, cell.y, 1, 2, 12);

  const initialMass = sim.getTotalOozeMass(1);
  const initialCells = sim.getFactionCellCounts()[1] || 0;
  const fakeShowdown = { x: 10, y: 10, radius: 5, phase: 'SHOWDOWN' };

  for (let t = 0; t < 25; t++) {
    sim.step({ players: [], structures: [] }, { safezone: fakeShowdown });
  }

  const afterMass = sim.getTotalOozeMass(1);
  const afterCells = sim.getFactionCellCounts()[1] || 0;
  assert.ok(
    Math.abs(afterMass - initialMass) < initialMass * 0.01,
    `Goo mass must be conserved (before=${initialMass.toFixed(2)}, after=${afterMass.toFixed(2)})`
  );
  assert.ok(afterCells > initialCells, 'Conserved goo should spread outward across more cells');
});

test('Wall segments physically block and steer goo without destroying it', () => {
  const sim = new FluidSim('us');
  // Central plains of US (flat land)
  const center = sim.map.snapToNearestLand(130, 74);
  const wallX = center.x + 3;
  const wall = {
    id: 1,
    type: 'wall',
    x: wallX,
    y: center.y - 10,
    x2: wallX,
    y2: center.y + 10,
    factionId: 1
  };

  sim.applySurge(center.x, center.y, 1, 1, 10);
  const startMass = sim.getTotalOozeMass(1);

  for (let t = 0; t < 20; t++) {
    sim.step({ players: [], structures: [wall] });
  }

  // Verify goo was channeled north/south on west side of wall, NOT across the wall to the east!
  const eastCell = sim.ooze[center.y * sim.W + (wallX + 3)];
  const northChannelCell = sim.ooze[(center.y - 3) * sim.W + (center.x + 1)];
  assert.equal(eastCell, 0, 'Goo must not pass through a fortified Wall barrier');
  assert.ok(northChannelCell > 0, 'Goo should channel along the open corridor beside the Wall');
  assert.ok(
    Math.abs(sim.getTotalOozeMass(1) - startMass) < startMass * 0.01,
    'Walls must steer goo without destroying mass'
  );
});

test('Long-term fluid snapshot export/import and Mod invite codes work cleanly', () => {
  const sim1 = new FluidSim('us');
  const cell = sim1.map.snapToNearestLand(120, 74);
  sim1.applySurge(cell.x, cell.y, 2, 3, 14);
  const snap = sim1.exportSnapshot();

  const sim2 = new FluidSim('us');
  assert.equal(sim2.importSnapshot(snap), true);
  assert.ok(
    Math.abs(sim2.getTotalOozeMass(2) - sim1.getTotalOozeMass(2)) < 0.5,
    'Restored snapshot should match saved goo mass'
  );

  const store = new GameStore();
  store.state.factions[1] = { id: 1, name: 'Test', color: '#fff', mod_invite_code: 'AB12CD' };
  assert.equal(store.verifyModInviteCode(1, 'ab12cd'), true);
  assert.equal(store.verifyModInviteCode(1, 'WRONG1'), false);
});
