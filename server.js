require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const session = require('express-session');
const { Server } = require('socket.io');
const timelapse = require('./src/timelapse');
const movement = require('./src/movement');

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
  saveUninitialized: true, // Issues session cookie on HTTP load before Socket.IO connects
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    secure: false // Set to true ONLY if running strictly behind HTTPS
  }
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
  if (!code) {
    console.error('Discord OAuth callback missing code:', req.query);
    return res.redirect('/?auth_err=no_code');
  }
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
    if (!tokenData.access_token) {
      console.error('Discord token exchange failed:', tokenData);
      return res.redirect(
        '/?auth_err=' + encodeURIComponent(tokenData.error_description || tokenData.error || 'token_failed')
      );
    }

    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const user = await userRes.json();
    if (!user.id) {
      console.error('Discord /users/@me failed:', user);
      return res.redirect('/?auth_err=user_fetch_failed');
    }

    req.session.discordUser = { id: user.id, username: user.global_name || user.username };
    req.session.save((err) => {
      if (err) console.error('Session save error:', err);
      res.redirect('/');
    });
  } catch (err) {
    console.error('Discord OAuth error:', err);
    res.redirect('/?auth_err=exception');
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

// --- Game Config & Helpers ---
const TOWER_COSTS = { nullifier: 50, shield: 75, sprayer: 100 };
const onlinePlayers = new Map();
let paused = false;
let prizePool = 0;

const ADMIN_DISCORD_IDS = new Set(
  (process.env.ADMIN_DISCORD_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
);
const TOTAL_LAND_CELLS = sim.land.reduce((acc, v) => acc + (v ? 1 : 0), 0) || 1;
const WIN_THRESHOLD = 0.65; // 65% US territory wins the round
let roundEnding = false;

function isSocketAdmin(socket) {
  if (process.env.DEV_ADMIN === 'true') return true;
  const du = socket.request.session?.discordUser;
  return Boolean(du && ADMIN_DISCORD_IDS.has(String(du.id)));
}

function findRandomLandCell() {
  for (let tries = 0; tries < 250; tries++) {
    const x = 4 + Math.floor(Math.random() * (sim.W - 8));
    const y = 4 + Math.floor(Math.random() * (sim.H - 8));
    if (!sim.land[y * sim.W + x]) continue;
    const tooClose = state.players.some(
      p => p.x != null && Math.hypot(p.x - x, p.y - y) < 8
    );
    if (!tooClose) return { x, y };
  }
  for (let i = 0; i < sim.land.length; i++) {
    if (sim.land[i]) return { x: i % sim.W, y: Math.floor(i / sim.W) };
  }
  return { x: Math.floor(sim.W / 2), y: Math.floor(sim.H / 2) };
}

function pickBalancedFactionId() {
  const ids = Object.keys(state.factions).map(Number);
  if (!ids.length) return 1;
  ids.sort((a, b) => {
    const ca = state.players.filter(p => p.faction_id === a).length;
    const cb = state.players.filter(p => p.faction_id === b).length;
    return ca - cb;
  });
  return ids[0];
}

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

// --- 2.5Hz Simulation Loop + Movement + Timelapse + Win Condition ---
let tickCount = 0;

setInterval(() => {
  if (!paused) {
    movement.stepMovement(state, (p) => {
      updatePlayerPos(p.id, Math.round(p.x), Math.round(p.y)).catch(() => {});
    });
    const { multipliers } = getNoosphereStats(state);
    sim.stepSimulation(state, multipliers);
    tickCount++;
  }

  const sparse = sim.getSparseCells();
  const sparseBuf = Buffer.from(sparse.buffer, sparse.byteOffset, sparse.byteLength);

  // Check 65% territory win condition
  if (!paused && !roundEnding && sparse.length > 0) {
    const counts = {};
    for (let i = 0; i < sparse.length; i += 2) {
      const fId = sparse[i + 1] >> 8;
      counts[fId] = (counts[fId] || 0) + 1;
    }
    for (const [fId, cnt] of Object.entries(counts)) {
      const ratio = cnt / TOTAL_LAND_CELLS;
      if (ratio >= WIN_THRESHOLD && state.factions[fId]) {
        roundEnding = true;
        const winner = state.factions[fId];
        const pct = (ratio * 100).toFixed(1);
        logEvent('WIN', `VICTORY: ${winner.name} conquered ${pct}% of the US!`);
        io.emit('roundWon', { winner, pct, resetInSec: 15 });

        setTimeout(async () => {
          try {
            sim.clearMap();
            await clearMapDB();
            sim.clearMap();
            timelapse.clearSnapshots();
            roundEnding = false;
            broadcastWorldMeta();
            io.emit('roundReset');
          } catch (err) {
            console.error('Auto-reset error:', err);
            roundEnding = false;
          }
        }, 15000);
        break;
      }
    }
  }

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

// --- Socket.io Connections ---
io.on('connection', (socket) => {
  const discordUser = socket.request.session?.discordUser || null;
  const isAdmin = isSocketAdmin(socket);
  const lastAction = new Map();

  function rateLimit(key, ms) {
    const now = Date.now();
    if (now - (lastAction.get(key) || 0) < ms) return true;
    lastAction.set(key, now);
    return false;
  }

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
    isAdmin,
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

      let player = null;
      if (sessionDiscord) {
        player = state.players.find(p => p.discord_id === sessionDiscord.id);
      } else if (socket.request.session?.guestPlayerId) {
        player = state.players.find(p => p.id === socket.request.session.guestPlayerId);
      }

      if (!player) {
        const handleMatch = state.players.find(
          p => p.handle.toLowerCase() === clean.toLowerCase()
        );
        if (handleMatch) {
          if (sessionDiscord && !handleMatch.discord_id) {
            handleMatch.discord_id = sessionDiscord.id;
            player = handleMatch;
          } else {
            socket.emit('toast', 'Handle is already taken — pick another or log in with Discord.');
            return;
          }
        }
      }

      if (!player) {
        let targetFacId = factionId === 'auto' || !factionId
          ? pickBalancedFactionId()
          : Number(factionId);
        if (!state.factions[targetFacId]) targetFacId = pickBalancedFactionId();

        if (newFactionName && newFactionName.trim()) {
          const newFac = await createFaction(newFactionName.trim().slice(0, 24), randomBrightColor(), null, 250);
          targetFacId = newFac.id;
          await logEvent('FOUND', `FOUNDED: ${clean} created ${newFac.name}`);
        }

        const cleanRole = role === 'mod' ? 'mod' : 'streamer';
        const spawn = cleanRole === 'streamer' ? findRandomLandCell() : { x: null, y: null };

        player = await createPlayer({
          handle: clean,
          role: cleanRole,
          factionId: targetFacId,
          discordId: sessionDiscord ? sessionDiscord.id : null,
          x: spawn.x,
          y: spawn.y
        });

        if (!sessionDiscord && socket.request.session) {
          socket.request.session.guestPlayerId = player.id;
          socket.request.session.save();
        }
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
      if (rateLimit('mapAction', 250)) return;
      const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
      if (!player) return;
      if (x < 1 || x >= sim.W - 1 || y < 1 || y >= sim.H - 1) return;
      if (!sim.land[y * sim.W + x]) return;

      const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
      const targetFactionId = useAdmin ? Number(adminFactionId) : player.faction_id;
      const fac = state.factions[targetFactionId];
      if (!fac) return;

      if (tool === 'moveStreamer') {
        if (player.role !== 'streamer' && !useAdmin) return;
        if (player.x == null || player.y == null) {
          await updatePlayerPos(player.id, x, y);
        } else {
          movement.setWaypoint(player, x, y);
        }
        broadcastWorldMeta();
      } else if (tool === 'spawnBotStreamer' && useAdmin) {
        await createPlayer({
          handle: `BotStreamer_${Date.now().toString().slice(-4)}`,
          role: 'streamer',
          factionId: targetFactionId,
          x, y
        });
        broadcastWorldMeta();
      } else if (TOWER_COSTS[tool]) {
        if (player.role !== 'mod' && !useAdmin) return;
        if (!useAdmin) {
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
        if (!useAdmin) return socket.emit('toast', 'Use the Viewer Shop for Ooze Surges.');
        sim.applySurge(x, y, targetFactionId, 4, 10);
      } else if (tool === 'erase') {
        if (player.role !== 'mod' && !useAdmin) return;
        await removeStructuresNear(x, y, 4);
        if (useAdmin) {
          for (const p of state.players) {
            if (p.x != null && Math.hypot(p.x - x, p.y - y) <= 3 && p.id !== player.id) {
              p.targetX = null;
              p.targetY = null;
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
      if (rateLimit('submitClip', 5000)) return socket.emit('toast', 'Wait 5s between clips.');
      const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
      const cleanTitle = (title || '').trim().slice(0, 120);
      if (!cleanTitle) return;

      const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
      const targetFactionId = useAdmin
        ? Number(adminFactionId)
        : (Number(factionId) || player?.faction_id || Number(Object.keys(state.factions)[0]));
      if (!state.factions[targetFactionId]) return;

      const vec = vectorizeText3D(cleanTitle);
      const mediaBonus = sim.hasPerk(targetFactionId, 'media') ? 2 : 1;

      const originStreamer =
        (player && player.role === 'streamer' && player.x != null && !useAdmin ? player : null) ||
        state.players.find(p => p.faction_id === targetFactionId && p.role === 'streamer' && p.x != null);

      const ox = originStreamer ? Math.round(originStreamer.x) : null;
      const oy = originStreamer ? Math.round(originStreamer.y) : null;

      const author = useAdmin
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
        originY: (ox != null && oy != null) ? (sim.terrain[oy * sim.W + ox] || 2) : 2,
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
      if (rateLimit('upvoteClip', 500)) return;
      const updated = await upvoteClip(clipId);
      if (updated) broadcastWorldMeta();
    } catch (err) {
      console.error('upvoteClip error:', err);
    }
  });

  socket.on('donateWarChest', async ({ adminMode, adminFactionId } = {}) => {
    try {
      if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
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
    const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
    const sourceFacId = useAdmin ? Number(adminFactionId) : player.faction_id;
    const options = (splinterNames || []).map(s => s.trim().slice(0, 24)).filter(Boolean);
    const res = await diplomacy.startSplit(player, sourceFacId, options, useAdmin, onlinePlayers, broadcastWorldMeta);
    if (!res.ok) socket.emit('toast', res.reason);
  });

  socket.on('proposeMerge', async ({ targetFactionId, mergedName, adminMode, adminFactionId }) => {
    const player = state.players.find(p => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
    const sourceFacId = useAdmin ? Number(adminFactionId) : player.faction_id;
    const name = (mergedName || '').trim().slice(0, 24);
    const res = await diplomacy.startMerge(player, sourceFacId, Number(targetFactionId), name, useAdmin, onlinePlayers, broadcastWorldMeta);
    if (!res.ok) socket.emit('toast', res.reason);
  });

  socket.on('castVote', ({ choice }) => {
    const playerId = onlinePlayers.get(socket.id);
    if (playerId) diplomacy.castVote(playerId, choice, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('forceResolveProposal', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    diplomacy.resolveProposal(broadcastWorldMeta);
  });

  socket.on('togglePause', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    paused = !paused;
    io.emit('pauseState', paused);
  });

  socket.on('resetMap', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    try {
      sim.clearMap();
      await clearMapDB();
      sim.clearMap();
      timelapse.clearSnapshots();
      broadcastWorldMeta();
    } catch (err) {
      console.error('resetMap error:', err);
    }
  });

  // --- Modular Viewer Shop Handler ---
  socket.on('viewerPurchase', async ({ itemId, targetHandle, buyerName }) => {
    try {
      if (rateLimit('viewerPurchase', 3000)) return socket.emit('toast', 'Shop cooldown: wait 3s.');
      const item = getItemById(itemId);
      const buyer = (buyerName || 'AnonViewer').trim().slice(0, 24);
      const target = state.players.find(p => p.handle.toLowerCase() === (targetHandle || '').toLowerCase());
      if (!item || !target || !state.factions[target.faction_id]) return;

      const adminBypass = isSocketAdmin(socket);
      if (!adminBypass && socket.request.session) {
        if (socket.request.session.betaCredits == null) socket.request.session.betaCredits = 100;
        if (socket.request.session.betaCredits < item.price) {
          return socket.emit('toast', `Beta shop budget: $${socket.request.session.betaCredits} left (need $${item.price}).`);
        }
        socket.request.session.betaCredits -= item.price;
        socket.request.session.save();
      }

      const fac = state.factions[target.faction_id];
      const eff = item.effect;

      const isOffensive = item.category === 'offensive';
      const chestCut = isOffensive ? 0 : Math.round(item.price * (item.warChestSplit || 0));
      const poolCut = isOffensive ? item.price : Math.round(item.price * (item.prizePoolSplit || 0));
      prizePool += poolCut;

      if (eff.type === 'fund') {
        await updateWarChest(fac.id, fac.war_chest + eff.amount);
      } else if (chestCut > 0) {
        await updateWarChest(fac.id, fac.war_chest + chestCut);
      }

      const tx = target.x != null ? Math.round(target.x) : null;
      const ty = target.y != null ? Math.round(target.y) : null;

      if (eff.type === 'speed') {
        movement.applySpeedModifier(target, eff.mult, eff.durationMs);
      } else if (eff.type === 'surge' && tx != null) {
        sim.applySurge(tx, ty, target.faction_id, eff.radius, eff.amount);
      } else if (eff.type === 'structure' && tx != null) {
        await addStructure({
          type: eff.structureType,
          x: tx,
          y: ty,
          factionId: target.faction_id,
          ownerPlayerId: target.id
        });
      } else if (eff.type === 'blast' && tx != null) {
        sim.applyBlast(tx, ty, eff.radius, eff.power);
        if (eff.destroysStructures) {
          await removeStructuresNear(tx, ty, eff.radius);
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
