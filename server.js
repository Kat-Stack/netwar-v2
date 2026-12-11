require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const session = require('express-session');
const { Server } = require('socket.io');
const timelapse = require('./src/timelapse');


const {
  state, initDB, randomBrightColor,
  createFaction, updateWarChest, createPlayer, updatePlayerPos,
  addStructure, removeStructuresNear, addClip, upvoteClip, logEvent, clearMapDB
} = require('./src/state');
const { NOOSPHERE_CLUSTERS, vectorizeText3D, getNoosphereStats } = require('./src/noosphere');
const { ITEMS, getItemById } = require('./src/items');
const sim = require('./src/fluidSim');
const diplomacy = require('./src/diplomacy');

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server);

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'netwar_dev_secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
});

app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);
app.use(express.static('public'));

// --- Discord OAuth2 ---
app.get('/auth/discord', (req, res) => {
  const params = new URLSearchParams({
    client_id: process.env.DISCORD_CLIENT_ID,
    redirect_uri: process.env.DISCORD_REDIRECT_URI,
    response_type: 'code',
    scope: 'identify'
  });
  res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`);
});

app.get('/auth/discord/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.redirect('/');
  try {
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: process.env.DISCORD_REDIRECT_URI
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.redirect('/');

    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const user = await userRes.json();
    req.session.discordUser = { id: user.id, username: user.global_name || user.username };
    req.session.save(() => res.redirect('/'));
  } catch (err) {
    console.error('Discord OAuth error:', err);
    res.redirect('/');
  }
});

app.get('/auth/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

app.get('/overlay/:handle', (req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/shop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shop.html')));
app.get('/clips', (req, res) => res.sendFile(path.join(__dirname, 'public', 'clips.html')));
app.get('/timelapse', (req, res) => res.sendFile(path.join(__dirname, 'public', 'timelapse.html')));
app.get('/api/timelapse', (req, res) => {
  res.json({
    W: sim.W,
    H: sim.H,
    land: Array.from(sim.land),
    terrain: Array.from(sim.terrain),
    frames: timelapse.readSnapshots()
  });
});


const TOWER_COSTS = { nullifier: 50, shield: 75, sprayer: 100 };
const onlinePlayers = new Map();
let paused = false;
let prizePool = 0;

function broadcastWorldMeta() {
  io.emit('metaUpdate', {
    factions: state.factions,
    players: state.players,
    genealogy: state.genealogy,
    clips: state.clips,
    items: ITEMS,
    prizePool,
    noosphere: getNoosphereStats(state),
    proposal: diplomacy.getPublicProposal()
  });
}

let tickCount = 0;

setInterval(() => {
  if (!paused) {
    const { multipliers } = getNoosphereStats(state);
    sim.stepSimulation(state, multipliers);
    tickCount++;
  }

  const sparse = sim.getSparseCells();
  const sparseBuf = Buffer.from(sparse.buffer, sparse.byteOffset, sparse.byteLength);

  // Log a timelapse frame every 25 ticks (~10 seconds)
  if (!paused && tickCount % 25 === 0) {
    timelapse.recordSnapshot(state, sparse);
  }

  io.emit('tick', {
    sparse: sparseBuf,
    structures: state.structures,
    hubs: sim.CITY_HUBS,
    streamers: state.players.filter(p => p.role === 'streamer' && p.x != null)
  });
}, 400);


io.on('connection', (socket) => {
  const discordUser = socket.request.session?.discordUser || null;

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
    items: ITEMS,
    prizePool,
    noosphere: getNoosphereStats(state),
    towerCosts: TOWER_COSTS,
    discordUser,
    paused,
    proposal: diplomacy.getPublicProposal()
  });

  if (discordUser) {
    const existing = state.players.find(p => p.discord_id === discordUser.id);
    if (existing) {
      onlinePlayers.set(socket.id, existing.id);
      socket.emit('loggedIn', existing);
    }
  }

  socket.on('login', async ({ handle, role, factionId, newFactionName }) => {
    try {
      const sessionDiscord = socket.request.session?.discordUser || null;
      const clean = (handle || sessionDiscord?.username || '').trim().slice(0, 24);
      if (!clean) return;

      let player = sessionDiscord
        ? state.players.find(p => p.discord_id === sessionDiscord.id)
        : state.players.find(p => p.handle.toLowerCase() === clean.toLowerCase());

      if (!player) {
        let targetFacId = Number(factionId) || Number(Object.keys(state.factions)[0]) || 1;
        if (newFactionName && newFactionName.trim()) {
          const newFac = await createFaction(newFactionName.trim().slice(0, 24), randomBrightColor(), null, 250);
          targetFacId = newFac.id;
          await logEvent('FOUND', `FOUNDED: ${clean} created ${newFac.name}`);
        }
        player = await createPlayer({
          handle: clean,
          role: role === 'mod' ? 'mod' : 'streamer',
          factionId: targetFacId,
          discordId: sessionDiscord ? sessionDiscord.id : null
        });
      }

      onlinePlayers.set(socket.id, player.id);
      socket.emit('loggedIn', player);
      broadcastWorldMeta();
    } catch (err) {
      console.error('Login error:', err);
      socket.emit('toast', 'Handle already taken or login failed.');
    }
  });

  socket.on('mapAction', async ({ tool, x, y, adminMode, adminFactionId }) => {
    try {
      const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
      if (!player) return;
      if (x < 1 || x >= sim.W - 1 || y < 1 || y >= sim.H - 1) return;
      if (!sim.land[y * sim.W + x]) return;

      const targetFactionId = adminMode ? Number(adminFactionId) : player.faction_id;
      const fac = state.factions[targetFactionId];
      if (!fac) return;

      if (tool === 'moveStreamer') {
        if (player.role !== 'streamer' && !adminMode) return;
        await updatePlayerPos(player.id, x, y);
        broadcastWorldMeta();
      } else if (tool === 'spawnBotStreamer' && adminMode) {
        await createPlayer({
          handle: `BotStreamer_${Date.now().toString().slice(-4)}`,
          role: 'streamer',
          factionId: targetFactionId,
          x, y
        });
        broadcastWorldMeta();
      } else if (TOWER_COSTS[tool]) {
        if (player.role !== 'mod' && !adminMode) return;
        if (!adminMode) {
          const discount = sim.hasPerk(targetFactionId, 'tech') ? 0.7 : 1.0;
          const cost = Math.round(TOWER_COSTS[tool] * discount);
          if (fac.war_chest < cost) {
            socket.emit('toast', `Need $${cost} in War Chest to build ${tool} (have $${fac.war_chest})`);
            return;
          }
          await updateWarChest(targetFactionId, fac.war_chest - cost);
        }
        await addStructure({ type: tool, x, y, factionId: targetFactionId, ownerPlayerId: player.id });
        broadcastWorldMeta();
      } else if (tool === 'surge') {
        sim.applySurge(x, y, targetFactionId, 4, 10);
      } else if (tool === 'erase') {
        await removeStructuresNear(x, y, 4);
        if (adminMode) {
          for (const p of state.players) {
            if (p.x != null && Math.hypot(p.x - x, p.y - y) <= 3 && p.id !== player.id) {
              await updatePlayerPos(p.id, null, null);
            }
          }
        }
        broadcastWorldMeta();
      }
    } catch (err) {
      console.error('mapAction error:', err);
    }
  });

  socket.on('submitClip', async ({ title, url, factionId, authorName, adminMode, adminFactionId }) => {
    try {
      const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
      const cleanTitle = (title || '').trim().slice(0, 120);
      if (!cleanTitle) return;

      const targetFactionId = adminMode
        ? Number(adminFactionId)
        : (Number(factionId) || player?.faction_id || Number(Object.keys(state.factions)[0]));
      if (!state.factions[targetFactionId]) return;

      const vec = vectorizeText3D(cleanTitle);
      const mediaBonus = sim.hasPerk(targetFactionId, 'media') ? 2 : 1;

      const originStreamer =
        (player && player.role === 'streamer' && player.x != null && !adminMode ? player : null) ||
        state.players.find(p => p.faction_id === targetFactionId && p.role === 'streamer' && p.x != null);

      const author = adminMode
        ? `[ADMIN → ${state.factions[targetFactionId].name}]`
        : (player?.handle || (authorName || 'AnonClipper').trim().slice(0, 24));

      const clip = await addClip({
        title: cleanTitle,
        url: (url || '').trim().slice(0, 300) || null,
        author,
        factionId: targetFactionId,
        x: vec.x, y: vec.y, z: vec.z,
        clusterId: vec.clusterId, cluster: vec.cluster,
        originX: originStreamer ? originStreamer.x - sim.W / 2 : 0,
        originZ: originStreamer ? originStreamer.y - sim.H / 2 : 0,
        originY: originStreamer ? sim.terrain[originStreamer.y * sim.W + originStreamer.x] : 2,
        weight: mediaBonus
      });

      io.emit('clipBeam', clip);
      broadcastWorldMeta();
    } catch (err) {
      console.error('submitClip error:', err);
    }
  });

  socket.on('upvoteClip', async ({ clipId }) => {
    try {
      const updated = await upvoteClip(clipId);
      if (updated) broadcastWorldMeta();
    } catch (err) {
      console.error('upvoteClip error:', err);
    }
  });

  socket.on('donateWarChest', async ({ adminMode, adminFactionId } = {}) => {
    try {
      const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
      if (!player) return;
      const facId = adminMode ? Number(adminFactionId) : player.faction_id;
      if (!state.factions[facId]) return;
      await updateWarChest(facId, state.factions[facId].war_chest + 100);
      broadcastWorldMeta();
    } catch (err) {
      console.error('donateWarChest error:', err);
    }
  });

  socket.on('proposeSplit', async ({ splinterNames, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const sourceFacId = adminMode ? Number(adminFactionId) : player.faction_id;
    const options = (splinterNames || []).map(s => s.trim().slice(0, 24)).filter(Boolean);
    const res = await diplomacy.startSplit(player, sourceFacId, options, adminMode, onlinePlayers, broadcastWorldMeta);
    if (!res.ok) socket.emit('toast', res.reason);
  });

  socket.on('proposeMerge', async ({ targetFactionId, mergedName, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const sourceFacId = adminMode ? Number(adminFactionId) : player.faction_id;
    const name = (mergedName || '').trim().slice(0, 24);
    const res = await diplomacy.startMerge(player, sourceFacId, Number(targetFactionId), name, adminMode, onlinePlayers, broadcastWorldMeta);
    if (!res.ok) socket.emit('toast', res.reason);
  });

  socket.on('castVote', ({ choice }) => {
    const playerId = onlinePlayers.get(socket.id);
    if (playerId) diplomacy.castVote(playerId, choice, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('forceResolveProposal', () => diplomacy.resolveProposal(broadcastWorldMeta));
  socket.on('togglePause', () => { paused = !paused; io.emit('pauseState', paused); });

  socket.on('resetMap', async () => {
    try {
      sim.clearMap();
      await clearMapDB();
      sim.clearMap(); // Wipe anything re-emitted while waiting on Neon DB
	  timelapse.clearSnapshots();
      broadcastWorldMeta();
    } catch (err) {
      console.error('resetMap error:', err);
    }
  });


  // --- Modular Viewer Shop Handler ---
  socket.on('viewerPurchase', async ({ itemId, targetHandle, buyerName }) => {
    try {
      const item = getItemById(itemId);
      const buyer = (buyerName || 'AnonViewer').trim().slice(0, 24);
      const target = state.players.find(p => p.handle.toLowerCase() === (targetHandle || '').toLowerCase());
      if (!item || !target || !state.factions[target.faction_id]) return;

      const fac = state.factions[target.faction_id];
      const eff = item.effect;

      // Offensive strikes fund the Macro Prize Pool (don't pay the rival you're nuking)
      const isOffensive = item.category === 'offensive';
      const chestCut = isOffensive ? 0 : Math.round(item.price * (item.warChestSplit || 0));
      const poolCut = isOffensive ? item.price : Math.round(item.price * (item.prizePoolSplit || 0));
      prizePool += poolCut;

      if (eff.type === 'fund') {
        await updateWarChest(fac.id, fac.war_chest + eff.amount);
      } else if (chestCut > 0) {
        await updateWarChest(fac.id, fac.war_chest + chestCut);
      }

      if (eff.type === 'surge' && target.x != null) {
        sim.applySurge(target.x, target.y, target.faction_id, eff.radius, eff.amount);
      } else if (eff.type === 'structure' && target.x != null) {
        await addStructure({
          type: eff.structureType,
          x: target.x,
          y: target.y,
          factionId: target.faction_id,
          ownerPlayerId: target.id
        });
      } else if (eff.type === 'blast' && target.x != null) {
        sim.applyBlast(target.x, target.y, eff.radius, eff.power);
        if (eff.destroysStructures) {
          await removeStructuresNear(target.x, target.y, eff.radius);
        }
      }

      const message = `${buyer} deployed ${item.name} on ${target.handle}! (+$${poolCut} Prize Pool)`;
      io.emit('overlayAlert', {
        targetHandle: target.handle,
        factionId: target.faction_id,
        buyerName: buyer,
        item: item.id,
        message,
        color: item.category === 'offensive' ? '#ff2a6d' : fac.color
      });
      io.emit('toast', message);
      broadcastWorldMeta();
    } catch (err) {
      console.error('viewerPurchase error:', err);
    }
  });

  socket.on('disconnect', () => onlinePlayers.delete(socket.id));
});

const PORT = process.env.PORT || 3000;

initDB()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Netwar V2 (Modular Shop + Neon DB) running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to connect to Neon DB:', err);
    process.exit(1);
  });
