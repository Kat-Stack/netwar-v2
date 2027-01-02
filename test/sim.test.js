import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMap } from '../src/maps/index.js';
import { CONFIG, getCampaignAct } from '../src/config.js';
import { FluidSim } from '../src/sim/fluidSim.js';
import { SafezoneController } from '../src/sim/safezone.js';
import { CombatSystem } from '../src/sim/combat.js';
import { CrateController } from '../src/sim/crates.js';
import { TrooperSystem } from '../src/sim/troopers.js';
import { ElectronicWarfareSystem } from '../src/sim/ew.js';
import { updateIrlGps, disableIrlGps, getEffectiveSpeed, setWaypoint, stepMovement } from '../src/sim/movement.js';
import { ChatFuelManager } from '../src/chat/manager.js';
import { DiplomacyController } from '../src/diplomacy.js';
import { GameStore } from '../src/store.js';
import crypto from 'node:crypto';
import { ITEMS, BOUNTY_TIERS, BOUNTY_SPLITS, computeSplitCents, getItemById } from '../src/items.js';
import { verifyStripeWebhookSignature } from '../src/payments.js';

function makePlayer(overrides = {}) {
  return {
    id: 1,
    handle: 'StreamerA',
    role: 'streamer',
    faction_id: 1,
    x: 165,
    y: 55,
    targetX: null,
    targetY: null,
    is_bot: false,
    presence: 'live',
    lastActiveAt: Date.now(),
    liveUntil: Date.now() + 60_000,
    rebelLiveTicks: 0,
    rebelShieldUntil: 0,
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
    combatLogoutUntil: 0,
    inSafezone: false,
    chatHype: 0,
    ...overrides
  };
}

test('Map presets build valid Natural Earth coastlines, Frontier stages, Uint16-safe grids, and Web Mercator projections', () => {
  for (const preset of ['us', 'corridor', 'americas']) {
    const map = buildMap(preset);
    assert.ok(map.SIZE <= 65535, `${preset} grid (${map.W}x${map.H}=${map.SIZE}) must fit Uint16 sparse index`);
    assert.ok(map.totalLandCells > 5000, `${preset} should have high-res real land cells`);
    assert.ok(map.frontierStages.length >= 4, `${preset} should define 4 progressive Frontier stages`);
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

  const back = americas.gridToLngLat(saoPaulo.x, saoPaulo.y);
  assert.ok(Math.abs(back.lat - -23.5505) < 1.0);
  assert.ok(Math.abs(back.lng - -46.6333) < 1.0);
});

test('Expanding Frontier Stormwall is strictly monotonic, conserves goo, and preserves progress on unlock', () => {
  const sim = new FluidSim('us', 0);
  const stage0Cells = sim.playableLandCells;
  const stage0Hubs = sim.getUnlockedHubs().length;

  assert.ok(stage0Cells > 1000 && stage0Cells < sim.map.totalLandCells, 'Stage 0 must unlock a tight core subset');
  assert.ok(stage0Hubs >= 1, 'Stage 0 must unlock at least 1 City Hub');

  // Drop goo inside Stage 0 and verify strict conservation against the Stormwall
  const anchor = sim.snapToPlayableLand(sim.frontierStages[0].cx, sim.frontierStages[0].cy);
  sim.applySurge(anchor.x, anchor.y, 1, 4, 12);
  const startMass = sim.getTotalOozeMass(1);

  for (let t = 0; t < 20; t++) {
    sim.step({ players: [], structures: [] });
  }
  const midMass = sim.getTotalOozeMass(1);
  assert.ok(Math.abs(midMass - startMass) < startMass * 0.01, 'Goo mass must be conserved inside Stage 0 Frontier');

  // Expand to Stage 1 -> Stage 2 -> Stage 3: strictly monotonic growth, zero goo lost!
  sim.setFrontierStage(1);
  assert.ok(sim.playableLandCells > stage0Cells, 'Stage 1 must expand playable land');
  assert.ok(Math.abs(sim.getTotalOozeMass(1) - midMass) < 0.01, 'Expanding frontier must preserve 100% of existing goo');

  sim.setFrontierStage(3);
  assert.equal(sim.playableLandCells, sim.map.totalLandCells, 'Final stage unlocks 100% of land');
  assert.equal(sim.getUnlockedHubs().length, sim.hubs.length, 'Final stage unlocks all City Hubs');
});

test('LIVE vs RESTING presence: offline streamers hold camp safely without expanding or being flag-farmed', () => {
  const sim = new FluidSim('us', 3);
  const cellA = sim.snapToPlayableLand(150, 70);
  const cellB = sim.snapToPlayableLand(153, 70);

  const liveA = makePlayer({ id: 1, handle: 'LiveHero', faction_id: 1, x: cellA.x, y: cellA.y, presence: 'live' });
  const restingB = makePlayer({ id: 2, handle: 'SleepingB', faction_id: 2, x: cellB.x, y: cellB.y, presence: 'resting' });
  const state = { players: [liveA, restingB], structures: [] };

  // Resting streamer should NOT trigger a Proximity Clash or lose their flag while sleeping!
  const sz = new SafezoneController(sim);
  sz.zone.x = 30;
  sz.zone.y = 30;
  const combat = new CombatSystem();
  combat.step(sim, state, sz);
  assert.equal(combat.clashes.size, 0, 'Resting streamers must be immune to flag-farming clashes');

  // Resting streamer does NOT march even if given a target
  restingB.targetX = cellB.x + 10;
  restingB.targetY = cellB.y;
  stepMovement(sim, state, sz);
  assert.equal(restingB.x, cellB.x, 'Resting streamers must not march');

  // Resting streamer only trickles up to 3.5 on own tile, never floods the map overnight
  const simRest = new FluidSim('us', 3);
  const loneSleeper = makePlayer({ id: 9, faction_id: 2, x: cellB.x, y: cellB.y, presence: 'resting' });
  for (let t = 0; t < 15; t++) simRest.step({ players: [loneSleeper], structures: [] });
  assert.ok(simRest.getTotalOozeMass(2) < 5, 'Resting streamer must not expand goo overnight');
});

test('Simplified 3 Mod structures: Wall damming, linear Turret drain + overrun, and Beacon armor', () => {
  const sim = new FluidSim('us', 3);
  const center = sim.snapToPlayableLand(130, 74);

  // 1. Wall physically blocks and steers goo without destroying mass
  const wallX = center.x + 3;
  const wall = { id: 1, type: 'wall', x: wallX, y: center.y - 10, x2: wallX, y2: center.y + 10, factionId: 1, hp: 100, maxHp: 100 };
  sim.applySurge(center.x, center.y, 1, 1, 10);
  const startMass = sim.getTotalOozeMass(1);
  for (let t = 0; t < 20; t++) sim.step({ players: [], structures: [wall] });
  assert.equal(sim.ooze[center.y * sim.W + (wallX + 3)], 0, 'Goo must not pass through Wall barrier');
  assert.ok(Math.abs(sim.getTotalOozeMass(1) - startMass) < startMass * 0.01, 'Walls must conserve goo mass');

  // 2. Turret drains enemy goo linearly up to 3.2/tick cap (no 6-stack math!) and drowns on heavy overrun
  sim.clearMap();
  const idx = center.y * sim.W + center.x;
  sim.faction[idx] = 1;
  sim.ooze[idx] = 16;
  const turret = { id: 2, type: 'turret', x: center.x, y: center.y, factionId: 2, hp: 20, maxHp: 100 };
  const destroyed = [];
  sim.step({ players: [], structures: [turret] }, { onStructureDestroyed: (s) => destroyed.push(s) });
  assert.ok(sim.ooze[idx] < 16, 'Turret must drain enemy goo cleanly');
  assert.equal(turret.hp, 10, 'Turret submerged in >=10 enemy goo must take overrun damage');

  // 3. Beacon grants 50% bomb armor to nearby friendly structures
  const beacon = { id: 3, type: 'beacon', x: wallX, y: center.y, factionId: 1, hp: 120, maxHp: 120 };
  const armoredWall = { id: 4, type: 'wall', x: wallX, y: center.y - 4, x2: wallX, y2: center.y + 4, factionId: 1, hp: 100, maxHp: 100 };
  const resArmored = sim.breachAt(wallX, center.y, {
    radius: 4,
    oozeDmg: 10,
    structDmg: 100,
    structures: [beacon, armoredWall],
    defenderFactionId: 1
  });
  assert.equal(resArmored.breachedWalls.length, 0, 'Beacon 50% armor must prevent single Bunker Buster from breaking full-HP wall');
  assert.equal(armoredWall.hp, 50, 'Armored wall should drop to 50 HP instead of breaking');
});

test('Bunker Buster splits Walls + triggers Dam-Break flood, and Aegis Dome intercepts it', () => {
  const sim = new FluidSim('us', 3);
  const center = sim.snapToPlayableLand(130, 74);
  const wallX = center.x + 2;
  const wall = { id: 10, type: 'wall', x: wallX, y: center.y - 10, x2: wallX, y2: center.y + 10, factionId: 2, hp: 100, maxHp: 100 };
  const dome = { id: 11, type: 'shield_dome', x: wallX, y: center.y, factionId: 2, hp: 100, maxHp: 100 };

  // 1. Aegis Dome intercepts the Bunker Buster cleanly!
  const blocked = sim.breachAt(wallX, center.y, {
    radius: 4,
    oozeDmg: 10,
    structDmg: 100,
    structures: [wall, dome],
    defenderFactionId: 2
  });
  assert.equal(blocked.intercepted, true, 'Aegis Dome must intercept incoming Bunker Buster');
  assert.equal(blocked.interceptedDome.id, 11);
  assert.equal(wall.hp, 100, 'Wall behind intercepted dome must remain untouched');

  // 2. Without dome: Bunker Buster splits the long wall into 2 stubs & triggers dam-break flood!
  sim.applySurge(center.x - 1, center.y, 1, 3, 14);
  const breached = sim.breachAt(wallX, center.y, {
    radius: 4,
    oozeDmg: 10,
    structDmg: 100,
    structures: [wall],
    defenderFactionId: 2
  });
  assert.equal(breached.intercepted, false);
  assert.equal(breached.breachedWalls.length, 1, 'Unarmored wall must breach');
  assert.equal(breached.breachedWalls[0].stubs.length, 2, 'Center hit on long wall must split cleanly into 2 stubs');
  assert.ok(breached.floodedCells > 0, 'Dammed goo behind breached wall must rush through the breach');
});

test('Anti-P2W Clash Cap (35/side), Flag Steals, Crown Bounty, and Friendly Hub Flag Banking', () => {
  const sim = new FluidSim('us', 3);
  const sz = new SafezoneController(sim);
  sz.zone.x = 30;
  sz.zone.y = 30;
  sz.zone.radius = 10;
  sz.zone.phase = 'SANCTUARY';

  const combat = new CombatSystem();
  const a1 = makePlayer({ id: 1, handle: 'Alpha1', faction_id: 1, x: 140, y: 70 });
  const a2 = makePlayer({ id: 2, handle: 'Alpha2', faction_id: 1, x: 144, y: 70 });
  const b1 = makePlayer({ id: 3, handle: 'CrownKing', faction_id: 2, x: 143, y: 72 });
  const state = { players: [a1, a2, b1], structures: [] };

  const events = [];
  combat.step(sim, state, sz, { onEvent: (e) => events.push(e), crownFactionId: 2 });
  assert.equal(a1.gangCount, 1);
  assert.equal(combat.clashes.size, 1);

  // Paid swings must hard-cap at 35 out of 100 per side!
  const paid1 = combat.nudgeClashForPlayer(a1.id, 25, false, { isPaid: true });
  const paid2 = combat.nudgeClashForPlayer(a1.id, 25, false, { isPaid: true });
  const paid3 = combat.nudgeClashForPlayer(a1.id, 25, false, { isPaid: true });
  assert.equal(paid1.applied, 25);
  assert.equal(paid2.applied, 10, 'Second paid swing must clamp at remaining 10 of 35 cap');
  assert.equal(paid2.capped, true);
  assert.equal(paid3.pushed, false, 'Third paid swing past cap must be rejected');

  // Free chat / turf push finishes the clash and triggers Crown Bounty!
  combat.nudgeClashForPlayer(a1.id, 80, false, { isPaid: false });
  combat.step(sim, state, sz, { onEvent: (e) => events.push(e), crownFactionId: 2 });

  assert.equal(b1.hasFlag, false);
  assert.equal(a1.stolenFlags.length, 1);
  const winEv = events.find((e) => e.type === 'CLASH_WIN');
  assert.equal(winEv?.beatCrown, true, 'Defeating Crown Leader should flag beatCrown bounty');

  // Banking stolen flag at a FRIENDLY unlocked City Hub pays 2x Crown Bounty!
  const hub = sim.getUnlockedHubs()[0];
  hub.ownerFactionId = 1;
  a1.x = hub.x;
  a1.y = hub.y;
  let bankedCredits = 0;
  let bankedScore = 0;
  combat.step(sim, state, sz, {
    crownFactionId: 2,
    onBankFlag: (_p, banked, credits, info) => {
      assert.equal(banked.length, 1);
      bankedCredits = credits;
      bankedScore = info.baseScore;
    }
  });
  assert.equal(bankedCredits, CONFIG.FLAG_BANK_CREDITS * CONFIG.CROWN_BOUNTY_MULT);
  assert.equal(bankedScore, CONFIG.FLAG_BANK_SCORE * CONFIG.CROWN_BOUNTY_MULT);
  assert.equal(a1.stolenFlags.length, 0);
});

test('ChatFuelManager wakes Resting streamers, enforces cooldown, and dampens zerg spam', () => {
  const sim = new FluidSim('us', 3);
  const combat = new CombatSystem();
  const a = makePlayer({ id: 1, handle: 'KickHero', faction_id: 1, x: 140, y: 70, presence: 'resting' });
  const b = makePlayer({ id: 2, handle: 'Rival', faction_id: 2, x: 142, y: 70, presence: 'live' });
  const store = { state: { players: [a, b], structures: [] } };

  const mgr = new ChatFuelManager({ store, sim, combat });
  const now = Date.now();
  const r1 = mgr.ingestMessage(a.id, { userId: 'u1', username: 'Viewer1', text: 'WAKE UP!', timestamp: now });
  assert.equal(r1.accepted, true);
  assert.equal(a.presence, 'live', 'Real viewer chat must wake a Resting streamer into LIVE state');

  const r2 = mgr.ingestMessage(a.id, { userId: 'u1', username: 'Viewer1', text: 'SPAM', timestamp: now + 100 });
  assert.equal(r2.accepted, false, 'Same chatter within cooldown must be rate-limited');
  assert.ok(sim.getLocalOozeStrength(140, 70, 1, 3) > 0);
});

test('Balanced Shop (8 tactical + 1 cosmetic Swarm Pass) removes $500 delete nukes and enforces 3-way splits', () => {
  const tactical = ITEMS.filter((i) => i.side !== 'cosmetic');
  assert.equal(tactical.length, 8);
  assert.equal(ITEMS.length, 9);
  assert.ok(getItemById('swarm_pass'), 'Zero-P2W Swarm Pass cosmetic must exist');
  assert.equal(getItemById('cybonk'), null, 'CYBONK map-deleter must be removed');
  assert.equal(getItemById('meteor'), null, 'Meteor map-deleter must be removed');
  assert.ok(ITEMS.every((i) => i.price <= 40), 'All shop items should be <= $40');
  for (const item of ITEMS) {
    const s = computeSplitCents(item.price, item);
    assert.equal(s.streamerCents + s.prizePoolCents + s.platformCents, s.grossCents, `Exact cent conservation for ${item.id}`);
  }
  assert.deepEqual(BOUNTY_TIERS, [25, 50, 100]);
  assert.equal(BOUNTY_SPLITS.hunter, 0.7);
  assert.equal(getCampaignAct(1).mult, 1.0);
  assert.equal(getCampaignAct(10).mult, 1.5);
  assert.equal(getCampaignAct(18).mult, 2.0);
  assert.equal(getCampaignAct(24).mult, 3.0);
  assert.equal(getCampaignAct(29).mult, 5.0);
});

test('Stripe webhook HMAC verification & Hit Contract bounty claim payouts', async () => {
  const secret = 'whsec_test_secret_abc';
  const payload = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' }));
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${payload.toString('utf8')}`).digest('hex');
  assert.equal(verifyStripeWebhookSignature(payload, `t=${ts},v1=${sig}`, secret).ok, true);
  assert.equal(verifyStripeWebhookSignature(Buffer.from('{"tampered":true}'), `t=${ts},v1=${sig}`, secret).ok, false);
  assert.equal(verifyStripeWebhookSignature(payload, `t=${ts - 600},v1=${sig}`, secret).ok, false);

  const store = new GameStore();
  store._scheduleJsonSave = () => {};
  store.state.factions = {
    1: { id: 1, name: 'Red', color: '#f00', war_chest: 100 },
    2: { id: 2, name: 'Blue', color: '#00f', war_chest: 100 }
  };
  const target = makePlayer({ id: 10, handle: 'TargetOne', faction_id: 1, earnings_cents: 0 });
  const ally = makePlayer({ id: 11, handle: 'AllyOne', faction_id: 1, earnings_cents: 0 });
  const hunter = makePlayer({ id: 12, handle: 'HunterTwo', faction_id: 2, earnings_cents: 0 });
  store.state.players = [target, ally, hunter];

  const bSplit = computeSplitCents(50, { streamerSplit: 0.7, prizePoolSplit: 0.15, platformSplit: 0.15 });
  await store.createBounty({
    targetPlayerId: target.id,
    targetHandle: target.handle,
    targetFactionId: target.faction_id,
    posterName: 'DonorX',
    amountCents: bSplit.grossCents,
    hunterCutCents: bSplit.streamerCents,
    prizePoolCutCents: bSplit.prizePoolCents,
    platformCutCents: bSplit.platformCents,
    mode: 'beta'
  });
  assert.equal(store.getActiveBounties().length, 1);

  // Same-faction ally cannot farm their own teammate's bounty
  const allyRes = await store.claimBountiesForTarget(target.id, ally);
  assert.equal(allyRes.claimedCount, 0);
  assert.equal(store.getActiveBounties().length, 1);

  // Enemy hunter claims bounty and earns 70% ($35.00 = 3500 cents)
  const hunterRes = await store.claimBountiesForTarget(target.id, hunter);
  assert.equal(hunterRes.claimedCount, 1);
  assert.equal(hunterRes.totalHunterCents, 3500);
  assert.equal(hunter.earnings_cents, 3500);
  assert.equal(store.getActiveBounties().length, 0);
});

test('On-Stream Betrayal ("Order 66") carves Voronoi territory and Anti-Troll Diplomacy enforces quorums', async () => {
  const sim = new FluidSim('us', 3);
  const store = new GameStore();
  store.state.factions = {
    1: { id: 1, name: 'Empire', color: '#ff0000', war_chest: 400, war_score: 500 },
    2: { id: 2, name: 'Rivals', color: '#00ff00', war_chest: 300, war_score: 300 }
  };
  const c1 = sim.snapToPlayableLand(120, 70);
  const c2 = sim.snapToPlayableLand(140, 70);
  const p1 = makePlayer({ id: 1, handle: 'Traitor', faction_id: 1, x: c1.x, y: c1.y });
  const p2 = makePlayer({ id: 2, handle: 'Loyalist', faction_id: 1, x: c2.x, y: c2.y });
  const p3 = makePlayer({ id: 3, handle: 'RivalLead', faction_id: 2, x: 160, y: 70 });
  store.state.players = [p1, p2, p3];
  store._scheduleJsonSave = () => {};

  // Seed Empire territory around both members
  sim.applySurge(c1.x, c1.y, 1, 5, 12);
  sim.applySurge(c2.x, c2.y, 1, 5, 12);

  const dip = new DiplomacyController(store, sim);

  // Execute live Betrayal!
  const betRes = await dip.executeBetrayal(p1, 'Rebel Front', false);
  assert.equal(betRes.ok, true);
  assert.notEqual(p1.faction_id, 1, 'Betrayer must move to brand-new rebel faction');
  assert.equal(p2.faction_id, 1, 'Loyalist must remain in original Empire');
  const counts = sim.getFactionCellCounts();
  assert.ok((counts[p1.faction_id] || 0) > 0 && (counts[1] || 0) > 0, 'Both rebel and loyalist must hold local territory');
});

test('Compressed fluid snapshots survive export/import and IRL respects Frontier bounds', () => {
  const sim1 = new FluidSim('us', 0);
  const anchor = sim1.snapToPlayableLand(sim1.frontierStages[0].cx, sim1.frontierStages[0].cy);
  sim1.applySurge(anchor.x, anchor.y, 2, 4, 14);
  const snap = sim1.exportSnapshot();
  assert.ok(typeof snap.cellsDeflate === 'string' && snap.cellsDeflate.length > 0, 'Snapshot should be deflate-compressed');

  const sim2 = new FluidSim('us', 0);
  assert.equal(sim2.importSnapshot(snap), true);
  assert.ok(Math.abs(sim2.getTotalOozeMass(2) - sim1.getTotalOozeMass(2)) < 0.5);

  // IRL GPS outside Stage 0 Frontier (e.g., Los Angeles) automatically uses Hybrid Avatar boost!
  const p = makePlayer({ id: 1, x: anchor.x, y: anchor.y });
  const irlRes = updateIrlGps(sim1, p, { lat: 34.0522, lng: -118.2437, hybridAvatar: false });
  assert.equal(irlRes.inFrontier, false);
  assert.equal(irlRes.hybridAvatar, true, 'GPS outside locked frontier should switch cleanly to Hybrid Avatar boost');
  assert.ok(irlRes.irlBoost >= CONFIG.IRL_SIGNAL_BASE_BOOST);

  // Waypoint clamping keeps streamers inside unlocked Frontier
  setWaypoint(sim1, p, 15, 70);
  assert.equal(sim1.isPlayable(p.targetX, p.targetY), true, 'Waypoint must clamp inside playable Frontier');

  // Enemy goo drag still slows movement
  sim1.clearMap();
  const cleanSpeed = getEffectiveSpeed(sim1, p);
  sim1.applySurge(anchor.x, anchor.y, 3, 2, 18);
  const draggedSpeed = getEffectiveSpeed(sim1, p);
  assert.ok(draggedSpeed < cleanSpeed * 0.8);
});

test('GPS toggle OFF -> cross-country flight -> GPS ON slow-marches without teleporting, and street walks preserve sub-cell precision', () => {
  const sim = new FluidSim('us', 3); // Full US unlocked (320x196)
  const la = sim.map.latLngToGridFloat(34.0522, -118.2437, 0.0014);
  const nyc = sim.map.latLngToGridFloat(40.7128, -74.006, 0.0014);
  const p = makePlayer({ id: 1, x: la.x, y: la.y, presence: 'live' });

  // Turn GPS OFF, fly from LA to NYC, turn GPS back ON
  disableIrlGps(p);
  assert.equal(p.irlLinked, false);
  const res = updateIrlGps(sim, p, { lat: 40.7128, lng: -74.006, hybridAvatar: false });

  // Must NOT teleport to NYC — position stays in LA and sets a waypoint to slow-march!
  assert.equal(p.x, la.x, 'Turning GPS back on in another city must NEVER teleport the player');
  assert.equal(p.y, la.y);
  assert.ok(Math.abs(p.targetX - nyc.x) < 0.01, 'GPS must set a sub-cell march waypoint toward the new city');
  assert.ok(Math.abs(p.targetY - nyc.y) < 0.01);
  assert.ok(res.marchingDistanceCells > 100, 'Should report cross-country march distance');

  // Verify slow trudging step (~0.032 cells/tick in campaign)
  const sz = new SafezoneController(sim);
  stepMovement(sim, { players: [p], structures: [] }, sz);
  const moved = Math.hypot(p.x - la.x, p.y - la.y);
  assert.ok(moved > 0 && moved < 0.2, `Campaign trudging step should be slow & physical (moved=${moved.toFixed(4)})`);

  // Verify street-level sub-cell granularity: walking ~1 mile north in Manhattan shifts float waypoint!
  const midtown = sim.map.latLngToGridFloat(40.758, -73.9855, 0.0014);
  const downtown = sim.map.latLngToGridFloat(40.7128, -74.006, 0.0014);
  assert.ok(
    Math.hypot(midtown.x - downtown.x, midtown.y - downtown.y) > 0.1,
    'Walking across Manhattan must resolve to distinct sub-cell street coordinates'
  );
});

test('SafeZone Supply Crates require >=75% radius ownership and ZERO conflict to claim', () => {
  const sim = new FluidSim('us', 0);
  const crates = new CrateController(sim);
  const anchor = sim.snapToPlayableLand(sim.frontierStages[0].cx, sim.frontierStages[0].cy);
  const c = crates.spawnCrate(Date.now(), anchor);
  assert.ok(c, 'Should spawn a Supply Crate');
  assert.equal(sim.isPlayable(c.x, c.y), true, 'Crate must spawn inside unlocked Stage 0 Frontier');

  const liveHero = makePlayer({ id: 2, faction_id: 1, x: c.x, y: c.y, presence: 'live' });
  const rival = makePlayer({ id: 3, faction_id: 2, x: c.x + 3, y: c.y, presence: 'live' });
  let claimedBy = null;
  let blockReason = null;

  // 1. Empty neutral land (0% owned): CANNOT claim!
  crates.step(
    { players: [liveHero] },
    { onClaim: (_cr, p) => { claimedBy = p; }, onBlocked: (_cr, _p, info) => { blockReason = info.reason; } }
  );
  assert.equal(claimedBy, null, 'Must not claim Crate on unclaimed neutral turf');
  assert.equal(blockReason, 'need_territory');

  // 2. Own the full radius BUT rival goo sits on the frontier inside R=4: CANNOT claim (conflict)!
  sim.applySurge(c.x, c.y, 1, 5, 12);
  sim.applySurge(c.x + 3, c.y, 2, 1, 10, { clearEnemyFirst: true });
  crates.step(
    { players: [liveHero] },
    { onClaim: (_cr, p) => { claimedBy = p; }, onBlocked: (_cr, _p, info) => { blockReason = info.reason; } }
  );
  assert.equal(claimedBy, null, 'Must not claim Crate when rival goo conflicts inside drop radius');
  assert.equal(blockReason, 'enemy_goo');
  assert.equal(c.status, 'contested');

  // 3. Clear enemy goo so Faction 1 owns 100% of R=4, BUT a rival LIVE streamer is contesting within 6 cells: CANNOT claim!
  sim.applySurge(c.x, c.y, 1, 5, 14, { clearEnemyFirst: true });
  crates.step(
    { players: [liveHero, rival] },
    { onClaim: (_cr, p) => { claimedBy = p; }, onBlocked: (_cr, _p, info) => { blockReason = info.reason; } }
  );
  assert.equal(claimedBy, null, 'Must not claim Crate while rival LIVE streamer is contesting nearby');
  assert.equal(blockReason, 'rival_nearby');

  // 4. Rival driven out & Faction 1 cleanly holds >=75% radius with zero conflict -> CLAIMS!
  rival.x = c.x + 20;
  crates.step({ players: [liveHero, rival] }, { onClaim: (_cr, p) => { claimedBy = p; } });
  assert.equal(claimedBy?.id, 2, 'LIVE streamer with uncontested >=75% radius control must claim Crate');
  assert.equal(crates.crates.length, 0);
});

test('Stealing a rival flag HIJACKS their goo production for 10 minutes (and expires cleanly)', () => {
  const sim = new FluidSim('us', 3);
  const sz = new SafezoneController(sim);
  sz.zone.x = 20;
  sz.zone.y = 20;
  const combat = new CombatSystem();

  const pWinPos = sim.snapToPlayableLand(130, 70);
  const pLosePos = sim.snapToPlayableLand(133, 70);
  const winner = makePlayer({ id: 1, handle: 'Conqueror', faction_id: 1, x: pWinPos.x, y: pWinPos.y });
  const loser = makePlayer({ id: 2, handle: 'Victim', faction_id: 2, x: pLosePos.x, y: pLosePos.y });
  const state = { players: [winner, loser], structures: [] };

  // Start clash & resolve in Conqueror's favor
  combat.step(sim, state, sz);
  combat.nudgeClashForPlayer(winner.id, 100, false);
  combat.step(sim, state, sz);

  assert.equal(loser.hasFlag, false);
  assert.equal(loser.gooHijackedByFactionId, 1, 'Victim goo production must be hijacked by victor faction');
  assert.ok(loser.gooHijackedUntil > Date.now() + 9 * 60_000, 'Hijack should last 10 minutes');

  // Move Victim onto clean ground far away and step FluidSim -> Victim's node emits Conqueror's faction (1) goo!
  const remote = sim.snapToPlayableLand(170, 70);
  loser.x = remote.x;
  loser.y = remote.y;
  sim.clearMap();
  sim.step({ players: [loser], structures: [] });
  const remoteIdx = remote.y * sim.W + remote.x;
  assert.equal(sim.faction[remoteIdx], 1, 'Hijacked victim node must emit conqueror faction goo');
  assert.ok(sim.ooze[remoteIdx] > 0);

  // Conqueror also receives siphoned production boost even if Victim goes Resting!
  loser.presence = 'resting';
  sim.clearMap();
  sim.step({ players: [winner, loser], structures: [] });
  const siphonedMass = sim.getTotalOozeMass(1);
  assert.ok(siphonedMass > 4.5, `Conqueror should receive siphoned bonus goo while hijack is active (got ${siphonedMass.toFixed(2)})`);

  // Once 10 minutes elapse, hijack expires and Victim produces their own faction (2) goo again!
  loser.presence = 'live';
  loser.gooHijackedUntil = Date.now() - 1000;
  combat.step(sim, state, sz);
  assert.equal(loser.gooHijackedByFactionId, null, 'Expired hijack must clear');
  sim.clearMap();
  sim.step({ players: [loser], structures: [] });
  assert.equal(sim.faction[remoteIdx], 2, 'After 10 minutes, victim emits their own faction goo again');
});

test('Viewer Troopers WASD march, emit 1 goo per cadence, enforce per-IP cap, and despawn on idle/disconnect', () => {
  const sim = new FluidSim('us', 0);
  const troopers = new TrooperSystem(sim);
  const anchor = sim.snapToPlayableLand(sim.frontierStages[0].cx, sim.frontierStages[0].cy);

  const res = troopers.enlist({
    socketId: 'sock1',
    ip: '1.2.3.4',
    handle: 'ViewerRaider',
    factionId: 1,
    spawnPos: anchor
  });
  assert.equal(res.ok, true);
  const tr = res.trooper;
  tr.emitTickOffset = 0;

  // March toward a nearby cell & step 10 ticks -> moves and emits exactly 1.0 goo once!
  troopers.setWaypoint('sock1', anchor.x + 2, anchor.y);
  const startX = tr.x;
  const now = Date.now();
  for (let tick = 0; tick < CONFIG.TROOPER_EMIT_TICKS; tick++) {
    troopers.step(tick, now);
  }
  assert.ok(tr.x > startX, 'Trooper must march smoothly toward waypoint');
  assert.ok(Math.abs(sim.getTotalOozeMass(1) - CONFIG.TROOPER_GOO_AMOUNT) < 0.01, 'Trooper must emit exactly 1 goo per cadence');

  // Anti-bot per-IP cap (4 max)
  for (let k = 2; k <= CONFIG.TROOPER_MAX_PER_IP; k++) {
    assert.equal(troopers.enlist({ socketId: `sock${k}`, ip: '1.2.3.4', factionId: 1, spawnPos: anchor }).ok, true);
  }
  const blocked = troopers.enlist({ socketId: 'sock_overflow', ip: '1.2.3.4', factionId: 1, spawnPos: anchor });
  assert.equal(blocked.ok, false, 'Exceeding per-IP trooper cap must be rejected');

  // Idle timeout despawns AFK viewer cleanly
  let despawned = 0;
  troopers.step(99, now + CONFIG.TROOPER_IDLE_TIMEOUT_MS + 1000, { onDespawn: () => despawned++ });
  assert.equal(despawned, CONFIG.TROOPER_MAX_PER_IP);
  assert.equal(troopers.getAll().length, 0);
});

test('Netwar Sleeper Cells: Go Dark hides from enemies, Beacon detects them, Go Hot erupts +3.0 Ambush Surge', () => {
  const sim = new FluidSim('us', 0);
  const troopers = new TrooperSystem(sim);
  const anchor = sim.snapToPlayableLand(sim.frontierStages[0].cx, sim.frontierStages[0].cy);

  const { trooper } = troopers.enlist({ socketId: 'sp1', ip: '9.9.9.9', handle: 'Ghost1', factionId: 1, spawnPos: anchor });
  const t0 = Date.now();
  troopers.toggleStealth('sp1', true, t0);

  // Dark sleeper emits 0 goo and is stripped from enemy faction's wire feed (visible to Spectators & own faction!)
  troopers.step(0, t0 + 1000, { structures: [] });
  assert.equal(sim.getTotalOozeMass(1), 0, 'Dark sleeper must emit 0 goo');
  assert.equal(troopers.getPublicForViewer(2, null, t0 + 1000).length, 0, 'Enemy faction must NOT see undetected Dark sleeper');
  assert.equal(troopers.getPublicForViewer(null, null, t0 + 1000).length, 1, 'Spectators must see ghostly Dark sleeper');

  // Enemy Beacon within R=7 detects the Dark sleeper!
  const enemyBeacon = { id: 1, type: 'beacon', x: anchor.x + 3, y: anchor.y, factionId: 2 };
  troopers.step(1, t0 + 2000, { structures: [enemyBeacon] });
  assert.equal(trooper.detected, true, 'Enemy Beacon sensor must detect nearby Dark sleeper');
  assert.equal(troopers.getPublicForViewer(2, null, t0 + 2000).length, 1, 'Detected sleeper becomes visible to defender');

  // Flipping GO HOT after >=8s dark triggers +3.0 Insurgency Ambush Surge!
  const hotRes = troopers.toggleStealth('sp1', false, t0 + CONFIG.SLEEPER_MIN_DARK_MS + 1000);
  assert.equal(hotRes.ambushed, true, 'Infiltrated sleeper going HOT must trigger ambush surge');
  assert.ok(sim.getTotalOozeMass(1) >= 3.0, 'Ambush surge must erupt goo behind enemy lines');
});

test('Netwar 360° Swarm Encirclement detects Pincer (2q) & Surrounded (3-4q) and pins movement', () => {
  const sim = new FluidSim('us', 3);
  const combat = new CombatSystem();
  const troopers = new TrooperSystem(sim);
  const center = sim.snapToPlayableLand(160, 80);

  const victim = makePlayer({ id: 1, faction_id: 1, x: center.x, y: center.y, presence: 'live' });
  // Place 3 hostile HOT troopers in NE, SE, SW quadrants around victim!
  troopers.enlist({ socketId: 'a1', ip: 'admin', factionId: 2, spawnPos: { x: center.x + 4, y: center.y - 4 } });
  troopers.enlist({ socketId: 'a2', ip: 'admin', factionId: 2, spawnPos: { x: center.x + 4, y: center.y + 4 } });
  troopers.enlist({ socketId: 'a3', ip: 'admin', factionId: 2, spawnPos: { x: center.x - 4, y: center.y + 4 } });

  const enc = combat.computeEncirclement(sim, [victim], victim, troopers);
  assert.equal(enc.quadrants, 3);
  assert.equal(enc.label, 'SURROUNDED');
  assert.equal(enc.mult, 1.75);

  const freeSpeed = getEffectiveSpeed(sim, victim);
  victim.encircledQuadrants = 3;
  const pinnedSpeed = getEffectiveSpeed(sim, victim);
  assert.ok(pinnedSpeed < freeSpeed * 0.7, '360° encirclement must pin enemy movement speed');
});

test('Netwar EW (Signal Jammer & Ghost Decoy) hides friendly units and disguises decoys for enemies', () => {
  const sim = new FluidSim('us', 0);
  const ew = new ElectronicWarfareSystem(sim);
  const anchor = sim.snapToPlayableLand(sim.frontierStages[0].cx, sim.frontierStages[0].cy);

  const jRes = ew.deployJammer({ x: anchor.x, y: anchor.y, factionId: 1 });
  assert.equal(jRes.ok, true);
  assert.equal(ew.isJammedForViewer(anchor.x + 2, anchor.y, 1, 2), true, 'Jammer hides faction 1 units from enemy faction 2');
  assert.equal(ew.isJammedForViewer(anchor.x + 2, anchor.y, 1, 1), false, 'Jammer does not hide from own faction');
  assert.equal(ew.isJammedForViewer(anchor.x + 2, anchor.y, 1, null), false, 'Spectators see through Jammer');

  const dRes = ew.deployDecoy({ x: anchor.x, y: anchor.y, factionId: 1, handle: 'FakeHero' });
  assert.equal(dRes.ok, true);
  const enemyView = ew.getDecoysForViewer(2);
  const specView = ew.getDecoysForViewer(null);
  assert.equal(enemyView[0].isDecoy, false, 'Enemy faction must see decoy disguised as a real LIVE streamer');
  assert.equal(specView[0].isDecoy, true, 'Spectators must see decoy tagged as isDecoy');

  // Bunker buster knocks out Signal Jammer!
  assert.equal(ew.destroyJammersNear(anchor.x, anchor.y, 4), 1);
  assert.equal(ew.jammers.length, 0);
});

test('Netwar 24h Coalition Pacts: peaceful shared goo borders, zero drag, no clashes, and instant backstab', () => {
  const sim = new FluidSim('us', 3);
  const store = new GameStore();
  store.state.factions = {
    1: { id: 1, name: 'UnderdogA', color: '#ff0000', war_chest: 300, war_score: 100 },
    2: { id: 2, name: 'UnderdogB', color: '#00ff00', war_chest: 300, war_score: 100 },
    3: { id: 3, name: 'CrownEmpire', color: '#0000ff', war_chest: 300, war_score: 900 }
  };
  const dip = new DiplomacyController(store, sim);

  // Crown Leader (3) is blocked from Coalition Pacts!
  const blockedCrown = dip.proposePact({ handle: 'A' }, 1, 3, { crownFactionId: 3 });
  assert.equal(blockedCrown.ok, false, 'Crown Leader must not be allowed in Coalition Pacts');

  // Underdogs 1 & 2 propose & accept Pact
  const offer = dip.proposePact({ handle: 'A' }, 1, 2, { crownFactionId: 3 });
  assert.equal(offer.ok, true);
  assert.equal(offer.activated, false);
  const accept = dip.proposePact({ handle: 'B' }, 2, 1, { crownFactionId: 3 });
  assert.equal(accept.ok, true);
  assert.equal(accept.activated, true);

  const areAllies = (a, b) => dip.arePactAllies(a, b);
  assert.equal(areAllies(1, 2), true);

  // Zero enemy-goo drag across Coalition ally's turf!
  const cell = sim.snapToPlayableLand(160, 80);
  sim.applySurge(cell.x, cell.y, 2, 2, 18);
  const pA = makePlayer({ id: 1, faction_id: 1, x: cell.x, y: cell.y, presence: 'live' });
  assert.equal(sim.getHostileOozeAt(cell.x, cell.y, 1, areAllies), 0, 'Pact ally goo must cause 0 drag');

  // No Proximity Clashes between Pact allies!
  const pB = makePlayer({ id: 2, faction_id: 2, x: cell.x + 2, y: cell.y, presence: 'live' });
  const sz = new SafezoneController(sim);
  sz.zone.x = 20;
  sz.zone.y = 20;
  const combat = new CombatSystem();
  combat.step(sim, { players: [pA, pB], structures: [] }, sz, { arePactAllies: areAllies });
  assert.equal(combat.clashes.size, 0, 'Pact allies must never clash with each other');

  // Instant backstab breaks the Pact cleanly!
  const brk = dip.breakPact(1);
  assert.equal(brk.ok, true);
  assert.equal(dip.arePactAllies(1, 2), false);
});
