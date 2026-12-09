const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const { state, saveState, randomBrightColor, logEvent } = require('./src/state');
const { NOOSPHERE_CLUSTERS, vectorizeText3D, getNoosphereStats } = require('./src/noosphere');
const sim = require('./src/fluidSim');
const diplomacy = require('./src/diplomacy');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

app.get('/overlay/:handle', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'overlay.html'));
});

app.get('/shop', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'shop.html'));
});

const TOWER_COSTS = { nullifier: 50, shield: 75, sprayer: 100 };
const onlinePlayers = new Map(); // socket.id -> player.id
let paused = false;

function broadcastWorldMeta() {
  io.emit('metaUpdate', {
    factions: state.factions,
    players: state.players,
    genealogy: state.genealogy,
    clips: state.clips,
    noosphere: getNoosphereStats(state),
    proposal: diplomacy.getPublicProposal()
  });
}

// 5Hz Simulation Loop
setInterval(() => {
  if (!paused) {
    const { multipliers } = getNoosphereStats(state);
    sim.stepSimulation(state, multipliers);
  }
  io.emit('tick', {
    ooze: sim.getPackedOoze(),
    faction: sim.faction,
    structures: state.structures,
    hubs: sim.CITY_HUBS,
    streamers: state.players.filter(p => p.role === 'streamer' && p.x != null)
  });
}, 200);

io.on('connection', (socket) => {
  socket.emit('init', {
    W: sim.W,
    H: sim.H,
    terrain: Array.from(sim.terrain),
    land: Array.from(sim.land),
    hubs: sim.CITY_HUBS,
    factions: state.factions,
    players: state.players,
    genealogy: state.genealogy,
    structures: state.structures,
    clips: state.clips,
    clusters: NOOSPHERE_CLUSTERS,
    noosphere: getNoosphereStats(state),
    towerCosts: TOWER_COSTS,
    paused,
    proposal: diplomacy.getPublicProposal()
  });

  socket.on('login', ({ handle, role, factionId, newFactionName }) => {
    const clean = (handle || '').trim().slice(0, 24);
    if (!clean) return;

    let player = state.players.find(p => p.handle.toLowerCase() === clean.toLowerCase());
    if (!player) {
      let targetFacId = Number(factionId) || 1;
      if (newFactionName && newFactionName.trim()) {
        targetFacId = state.nextFactionId++;
        state.factions[targetFacId] = {
          id: targetFacId,
          name: newFactionName.trim().slice(0, 24),
          color: randomBrightColor(),
          parent_id: null,
          war_chest: 250
        };
        logEvent('FOUND', `FOUNDED: ${clean} created ${newFactionName.trim()}`);
      }
      player = {
        id: state.nextPlayerId++,
        handle: clean,
        role: role === 'mod' ? 'mod' : 'streamer',
        faction_id: targetFacId,
        x: null,
        y: null
      };
      state.players.push(player);
      saveState();
    }

    onlinePlayers.set(socket.id, player.id);
    socket.emit('loggedIn', player);
    broadcastWorldMeta();
  });

  socket.on('mapAction', ({ tool, x, y, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    if (x < 1 || x >= sim.W - 1 || y < 1 || y >= sim.H - 1) return;
    if (!sim.land[y * sim.W + x]) return;

    const targetFactionId = adminMode ? Number(adminFactionId) : player.faction_id;
    const fac = state.factions[targetFactionId];
    if (!fac) return;

    if (tool === 'moveStreamer') {
      if (player.role !== 'streamer' && !adminMode) return;
      player.x = x;
      player.y = y;
      saveState();
      broadcastWorldMeta();
    } else if (tool === 'spawnBotStreamer' && adminMode) {
      state.players.push({
        id: state.nextPlayerId++,
        handle: `BotStreamer_${state.players.length + 1}`,
        role: 'streamer',
        faction_id: targetFactionId,
        x, y
      });
      saveState();
      broadcastWorldMeta();
    } else if (TOWER_COSTS[tool]) {
      if (player.role !== 'mod' && !adminMode) return;

      // Apply War Chest cost (30% discount if holding Austin Tech Hub; free in Admin Mode)
      if (!adminMode) {
        const discount = sim.hasPerk(targetFactionId, 'tech') ? 0.7 : 1.0;
        const cost = Math.round(TOWER_COSTS[tool] * discount);
        if (fac.war_chest < cost) {
          socket.emit('toast', `Need $${cost} in War Chest to build ${tool} (have $${fac.war_chest})`);
          return;
        }
        fac.war_chest -= cost;
      }

      state.structures.push({
        id: state.nextStructId++,
        type: tool,
        x, y,
        factionId: targetFactionId,
        ownerPlayerId: player.id
      });
      saveState();
      broadcastWorldMeta();
    } else if (tool === 'surge') {
      sim.applySurge(x, y, targetFactionId, 4, 10);
    } else if (tool === 'erase') {
      state.structures = state.structures.filter(s => Math.hypot(s.x - x, s.y - y) > 4);
      if (adminMode) {
        for (const p of state.players) {
          if (p.x != null && Math.hypot(p.x - x, p.y - y) <= 3 && p.id !== player.id) {
            p.x = null; p.y = null;
          }
        }
      }
      saveState();
      broadcastWorldMeta();
    }
  });

  socket.on('submitClip', ({ title, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const cleanTitle = (title || '').trim().slice(0, 120);
    if (!cleanTitle) return;

    const targetFactionId = adminMode ? Number(adminFactionId) : player.faction_id;
    const vec = vectorizeText3D(cleanTitle);
    const mediaBonus = sim.hasPerk(targetFactionId, 'media') ? 2 : 1;

    const originStreamer =
      state.players.find(p => p.id === player.id && p.role === 'streamer' && p.x != null && !adminMode) ||
      state.players.find(p => p.faction_id === targetFactionId && p.role === 'streamer' && p.x != null);

    const clip = {
      id: state.nextClipId++,
      title: cleanTitle,
      author: adminMode ? `[ADMIN → ${state.factions[targetFactionId]?.name}]` : player.handle,
      factionId: targetFactionId,
      x: vec.x,
      y: vec.y,
      z: vec.z,
      clusterId: vec.clusterId,
      cluster: vec.cluster,
      originX: originStreamer ? originStreamer.x - sim.W / 2 : 0,
      originZ: originStreamer ? originStreamer.y - sim.H / 2 : 0,
      originY: originStreamer ? sim.terrain[originStreamer.y * sim.W + originStreamer.x] : 2,
      weight: mediaBonus,
      timestamp: Date.now()
    };

    state.clips.unshift(clip);
    state.clips = state.clips.slice(0, 90);
    saveState();

    io.emit('clipBeam', clip);
    broadcastWorldMeta();
  });

  socket.on('donateWarChest', ({ adminMode, adminFactionId } = {}) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const facId = adminMode ? Number(adminFactionId) : player.faction_id;
    if (!state.factions[facId]) return;
    state.factions[facId].war_chest += 100;
    saveState();
    broadcastWorldMeta();
  });

  socket.on('proposeSplit', ({ splinterNames, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const sourceFacId = adminMode ? Number(adminFactionId) : player.faction_id;
    const options = (splinterNames || []).map(s => s.trim().slice(0, 24)).filter(Boolean);
    diplomacy.startSplit(player, sourceFacId, options, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('proposeMerge', ({ targetFactionId, mergedName, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const sourceFacId = adminMode ? Number(adminFactionId) : player.faction_id;
    const name = (mergedName || '').trim().slice(0, 24);
    diplomacy.startMerge(player, sourceFacId, Number(targetFactionId), name, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('castVote', ({ choice }) => {
    const playerId = onlinePlayers.get(socket.id);
    if (playerId) diplomacy.castVote(playerId, choice, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('forceResolveProposal', () => diplomacy.resolveProposal(broadcastWorldMeta));

  socket.on('togglePause', () => {
    paused = !paused;
    io.emit('pauseState', paused);
  });

  socket.on('resetMap', () => {
    sim.clearMap();
    state.structures = [];
    state.clips = [];
    for (const p of state.players) { p.x = null; p.y = null; }
    saveState();
    broadcastWorldMeta();
  });

  socket.on('viewerPurchase', ({ item, targetHandle, buyerName }) => {
    const buyer = (buyerName || 'AnonViewer').trim().slice(0, 24);
    const target = state.players.find(p => p.handle.toLowerCase() === (targetHandle || '').toLowerCase());
    if (!target || !state.factions[target.faction_id]) return;

    const fac = state.factions[target.faction_id];
    let message = '';

    if (item === 'fund') {
      fac.war_chest += 100;
      message = `${buyer} dropped +$100 into ${fac.name}'s War Chest!`;
      saveState();
      broadcastWorldMeta();
    } else if (item === 'surge' && target.x != null) {
      sim.applySurge(target.x, target.y, target.faction_id, 5, 12);
      message = `${buyer} triggered an OOZE SURGE on ${target.handle}!`;
    } else if (item === 'shield' && target.x != null) {
      state.structures.push({
        id: state.nextStructId++,
        type: 'shield',
        x: target.x,
        y: target.y,
        factionId: target.faction_id,
        ownerPlayerId: target.id
      });
      message = `${buyer} deployed an EMERGENCY SHIELD on ${target.handle}!`;
      saveState();
    } else if (item === 'sabotage' && target.x != null) {
      sim.applySabotage(target.x, target.y, 6);
      message = `${buyer} SABOTAGED ${target.handle} — local ooze vaporized!`;
    } else {
      return;
    }

    io.emit('overlayAlert', {
      targetHandle: target.handle,
      factionId: target.faction_id,
      buyerName: buyer,
      item,
      message,
      color: item === 'sabotage' ? '#ff2a6d' : fac.color
    });
  });

  socket.on('disconnect', () => {
    onlinePlayers.delete(socket.id);
  });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Netwar V2 running at http://localhost:${PORT}`);
});