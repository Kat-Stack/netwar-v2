import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import session from 'express-session';
import { Server } from 'socket.io';

import { CONFIG, PACING_PRESETS, applyPacingPreset } from './src/config.js';
import { listMapPresets } from './src/maps/index.js';
import { GameStore, randomBrightColor } from './src/store.js';
import { FluidSim } from './src/sim/fluidSim.js';
import { setWaypoint, applySpeedModifier, updateIrlGps, stepMovement } from './src/sim/movement.js';
import { SafezoneController } from './src/sim/safezone.js';
import { CombatSystem } from './src/sim/combat.js';
import { DiplomacyController } from './src/diplomacy.js';
import { ITEMS, getItemById } from './src/items.js';
import { ChatFuelManager } from './src/chat/manager.js';
import * as timelapse from './src/timelapse.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server);

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'netwar_ctf_dev_secret',
  resave: false,
  saveUninitialized: true,
  cookie: {
    maxAge: 14 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true'
  }
});

app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);
app.use(
  express.static(path.join(__dirname, 'public'), {
    etag: false,
    setHeaders: (res) => {
      res.set('Cache-Control', 'no-store');
    }
  })
);

// --- Core Game Systems ---
const store = new GameStore();
const sim = new FluidSim(CONFIG.MAP_PRESET);
const safezone = new SafezoneController(sim);
const combat = new CombatSystem();
const diplomacy = new DiplomacyController(store, sim);
const chatFuel = new ChatFuelManager({
  store,
  sim,
  combat,
  onPulse: (pulse) => {
    io.emit('chatPulse', pulse);
  }
});

const onlinePlayers = new Map(); // socketId -> playerId
let paused = false;
let roundEnding = false;
let tickCount = 0;

// Season 2 hook: external faction multipliers (e.g. Noosphere clip cloud) can plug straight in here
const externalMultipliers = {};

const ADMIN_KICK_IDS = new Set(
  (process.env.ADMIN_KICK_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

function isSocketAdmin(socket) {
  if (process.env.DEV_ADMIN !== 'false') return true;
  const ku = socket.request.session?.kickUser;
  return Boolean(ku && ADMIN_KICK_IDS.has(String(ku.id)));
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function findRandomLandCell() {
  for (let tries = 0; tries < 250; tries++) {
    const x = 4 + Math.floor(Math.random() * (sim.W - 8));
    const y = 4 + Math.floor(Math.random() * (sim.H - 8));
    if (!sim.land[y * sim.W + x]) continue;
    const tooClose = store.state.players.some(
      (p) => p.x != null && Math.hypot(p.x - x, p.y - y) < 8
    );
    if (!tooClose) return { x, y };
  }
  return sim.map.snapToNearestLand(sim.W / 2, sim.H / 2);
}

function pickBalancedFactionId() {
  const ids = Object.keys(store.state.factions).map(Number);
  if (!ids.length) return 1;
  ids.sort((a, b) => {
    const ca = store.state.players.filter((p) => p.faction_id === a).length;
    const cb = store.state.players.filter((p) => p.faction_id === b).length;
    return ca - cb;
  });
  return ids[0];
}

// Strip private mod_invite_code from public faction broadcasts!
function publicFactionsMap() {
  const out = {};
  for (const [id, f] of Object.entries(store.state.factions)) {
    out[id] = {
      id: f.id,
      name: f.name,
      color: f.color,
      parent_id: f.parent_id,
      war_chest: f.war_chest,
      domination_score: f.domination_score,
      flags_captured: f.flags_captured
    };
  }
  return out;
}

function publicPlayerSummary(p) {
  return {
    id: p.id,
    handle: p.handle,
    role: p.role,
    faction_id: p.faction_id,
    x: p.x,
    y: p.y,
    targetX: p.targetX,
    targetY: p.targetY,
    is_bot: p.is_bot,
    speedMult: p.speedMult,
    speedBoostUntil: p.speedBoostUntil,
    irlLinked: p.irlLinked,
    irlHybridAvatar: p.irlHybridAvatar,
    irlBoost: p.irlBoost,
    gangCount: p.gangCount,
    gangMult: p.gangMult,
    hasFlag: p.hasFlag,
    flagRegenAt: p.flagRegenAt,
    stolenFlags: p.stolenFlags,
    inSafezone: p.inSafezone,
    chatHype: p.chatHype,
    chat_platform: p.chat_platform,
    chat_channel: p.chat_channel,
    swarmActive: chatFuel.swarm.isRunning(p.id)
  };
}

function sendPrivateFactionCode(socket, player) {
  if (!player) return;
  const fac = store.state.factions[player.faction_id];
  if (fac?.mod_invite_code) {
    socket.emit('factionSecret', { factionId: fac.id, modInviteCode: fac.mod_invite_code });
  }
}

function broadcastWorldMeta() {
  io.emit('metaUpdate', {
    map: { id: sim.map.id, name: sim.map.name, W: sim.W, H: sim.H },
    mapPresets: listMapPresets(),
    pacing: CONFIG.PACING,
    pacingPresets: Object.values(PACING_PRESETS).map((p) => ({ id: p.id, name: p.name })),
    factions: publicFactionsMap(),
    players: store.state.players.map(publicPlayerSummary),
    genealogy: store.state.genealogy,
    items: ITEMS,
    prizePool: store.state.prizePool,
    proposal: diplomacy.getPublicProposal(),
    chatLinks: chatFuel.getStatusSummary()
  });

  // Push updated invite code privately to each logged-in player's socket
  for (const [sockId, playerId] of onlinePlayers.entries()) {
    const s = io.sockets.sockets.get(sockId);
    const p = store.state.players.find((pl) => pl.id === playerId);
    if (s && p) sendPrivateFactionCode(s, p);
  }
}

// --- Kick.com OAuth 2.1 (PKCE S256) ---
app.get('/auth/kick', (req, res) => {
  if (!process.env.KICK_CLIENT_ID || !process.env.KICK_REDIRECT_URI) {
    return res.redirect('/?auth_err=kick_not_configured');
  }
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  const stateToken = base64Url(crypto.randomBytes(16));

  req.session.kickPkce = { verifier, state: stateToken };
  req.session.save(() => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: process.env.KICK_CLIENT_ID,
      redirect_uri: process.env.KICK_REDIRECT_URI,
      scope: 'user:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: stateToken
    });
    res.redirect(`https://id.kick.com/oauth/authorize?${params.toString()}`);
  });
});

app.get('/auth/kick/callback', async (req, res) => {
  const { code, state } = req.query;
  const saved = req.session.kickPkce;
  delete req.session.kickPkce;

  if (!code || !saved || state !== saved.state) {
    return res.redirect('/?auth_err=invalid_kick_state');
  }
  try {
    const tokenRes = await fetch('https://id.kick.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: process.env.KICK_CLIENT_ID,
        client_secret: process.env.KICK_CLIENT_SECRET || '',
        code: String(code),
        redirect_uri: process.env.KICK_REDIRECT_URI,
        code_verifier: saved.verifier
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      console.error('Kick token exchange failed:', tokenData);
      return res.redirect('/?auth_err=kick_token_failed');
    }

    const userRes = await fetch('https://api.kick.com/public/v1/users', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json'
      }
    });
    const userJson = await userRes.json();
    const user = Array.isArray(userJson?.data) ? userJson.data[0] : userJson?.data || userJson;
    if (!user?.user_id && !user?.id) {
      console.error('Kick /public/v1/users failed:', userJson);
      return res.redirect('/?auth_err=kick_user_failed');
    }

    req.session.kickUser = {
      id: String(user.user_id || user.id),
      username: user.name || user.username || `KickUser_${user.user_id || user.id}`,
      avatar: user.profile_picture || null
    };
    req.session.save(() => res.redirect('/?deploy=1'));
  } catch (err) {
    console.error('Kick OAuth error:', err.message);
    res.redirect('/?auth_err=kick_exception');
  }
});

app.get('/auth/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

// --- Pages & APIs ---
app.get('/health', (req, res) => res.json({ ok: true, map: sim.map.id, players: store.state.players.length }));
app.get('/shop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shop.html')));
app.get('/overlay/:handle', (req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/irl/:handle', (req, res) => res.sendFile(path.join(__dirname, 'public', 'irl.html')));
app.get('/timelapse', (req, res) => res.sendFile(path.join(__dirname, 'public', 'timelapse.html')));

app.get('/api/maps', (req, res) => {
  res.json({ active: sim.map.id, presets: listMapPresets() });
});

app.get('/api/timelapse', (req, res) => {
  res.json({
    mapName: sim.map.name,
    W: sim.W,
    H: sim.H,
    land: Array.from(sim.land),
    terrain: Array.from(sim.terrain),
    frames: timelapse.readSnapshots()
  });
});

// Universal webhook for external chat bridges (YouTube, TikTok, Facebook, Instagram, Trovo, custom bots)
app.post('/api/chat-ingest', (req, res) => {
  const secret = process.env.CHAT_INGEST_SECRET;
  if (secret && req.headers['x-netwar-secret'] !== secret) {
    return res.status(401).json({ ok: false, reason: 'Invalid secret' });
  }
  const { handle, platform = 'external', userId, username = 'Viewer', text = '' } = req.body || {};
  const player = store.state.players.find(
    (p) => p.handle.toLowerCase() === String(handle || '').toLowerCase()
  );
  if (!player) return res.status(404).json({ ok: false, reason: 'Streamer not found' });

  const result = chatFuel.ingestMessage(player.id, { platform, userId, username, text });
  res.json({ ok: true, ...result });
});

// --- Simulation Tick Loop (2.5 Hz) ---
setInterval(() => {
  const now = Date.now();
  chatFuel.decayHype(now);

  if (!paused) {
    const { zone, phaseChanged } = safezone.step(now);
    if (phaseChanged) {
      const msg =
        zone.phase === 'CLOSING'
          ? `⚠️ Safezone over ${zone.hubName} is CLOSING — move in!`
          : zone.phase === 'SHOWDOWN'
            ? `🔥 SHOWDOWN over ${zone.hubName}! Sanctuary shield dropped — 1.5x Goo & Bonus War Chest inside!`
            : `🛡️ New Sanctuary Safezone opened over ${zone.hubName}! (Bank stolen flags here)`;
      io.emit('toast', { message: msg, x: zone.x, y: zone.y, zoom: 5.2, sfx: 'safezone' });
    }

    stepMovement(sim, store.state, zone, (p) => {
      store.updatePlayerPos(p.id, Math.round(p.x), Math.round(p.y)).catch(() => {});
    });

    combat.step(sim, store.state, safezone, {
      onEvent: (ev) => {
        io.emit('combatEvent', ev);
        if (ev.message) {
          const sfx =
            ev.type === 'CLASH_START'
              ? 'clash'
              : ev.type === 'CLASH_WIN'
                ? 'flag'
                : undefined;
          io.emit('toast', {
            message: ev.message,
            x: ev.x,
            y: ev.y,
            zoom: ev.zoom || 6.4,
            sfx
          });
        }
        if (ev.type === 'CLASH_WIN') {
          store.logEvent('CLASH', ev.message).catch(() => {});
          broadcastWorldMeta();
        }
      },
      onBankFlag: async (player, banked, credits) => {
        await store.addFlagCaptureStat(player.faction_id, credits);
        const msg = `🏆 ${player.handle} BANKED ${banked.length} stolen flag(s) in the Safezone! (+$${credits} War Chest)`;
        await store.logEvent('FLAG_BANK', msg);
        io.emit('toast', { message: msg, x: player.x, y: player.y, zoom: 6.2, sfx: 'flag' });
        io.emit('overlayAlert', {
          targetHandle: player.handle,
          factionId: player.faction_id,
          message: msg,
          color: '#fbbf24'
        });
        broadcastWorldMeta();
      }
    });

    sim.step(store.state, {
      safezone: zone,
      externalMultipliers,
      onMeshFlip: (structure, newFacId) => {
        store.updateStructureFaction(structure.id, newFacId).catch(() => {});
      }
    });

    if (tickCount % 5 === 0) {
      for (const p of store.state.players) {
        if (p.role === 'streamer' && p.inSafezone && zone.phase === 'SHOWDOWN') {
          const fac = store.state.factions[p.faction_id];
          if (fac) {
            fac.domination_score = Number(((fac.domination_score || 0) + 1.5).toFixed(1));
            fac.war_chest = (fac.war_chest || 0) + 4;
          }
        }
      }
    }

    // Long-term persistence: checkpoint live goo grid every ~20s (50 ticks)
    if (tickCount > 0 && tickCount % 50 === 0) {
      store.saveSimSnapshot(sim.exportSnapshot()).catch(() => {});
    }

    tickCount++;
  }

  const sparse = sim.getSparseTriples();
  const sparseBuf = Buffer.from(sparse.buffer, sparse.byteOffset, sparse.byteLength);

  // Check territory win condition
  if (!paused && !roundEnding && sparse.length > 0) {
    const counts = sim.getFactionCellCounts();
    for (const [fId, cnt] of Object.entries(counts)) {
      const ratio = cnt / sim.map.totalLandCells;
      if (ratio >= CONFIG.WIN_THRESHOLD && store.state.factions[fId]) {
        roundEnding = true;
        const winner = store.state.factions[fId];
        const pct = (ratio * 100).toFixed(1);
        store.logEvent('WIN', `VICTORY: ${winner.name} conquered ${pct}% of ${sim.map.name}!`).catch(() => {});
        io.emit('roundWon', { winner, pct, mapName: sim.map.name, resetInSec: CONFIG.ROUND_RESET_SEC });

        setTimeout(async () => {
          try {
            sim.clearMap();
            combat.reset();
            await store.resetRound({ keepPlayers: true });
            timelapse.clearSnapshots();
            safezone.spawnNext(Date.now());
            roundEnding = false;
            broadcastWorldMeta();
            io.emit('roundReset');
          } catch (err) {
            console.error('Auto-reset error:', err);
            roundEnding = false;
          }
        }, CONFIG.ROUND_RESET_SEC * 1000);
        break;
      }
    }
  }

  if (!paused && tickCount % 25 === 0) {
    timelapse.recordSnapshot(store.state, sparse);
  }

  io.emit('tick', {
    sparse: sparseBuf,
    structures: store.state.structures,
    hubs: sim.hubs,
    safezone: safezone.getPublic(),
    links: combat.links,
    clashes: combat.getPublicClashes(),
    streamers: store.state.players
      .filter((p) => p.role === 'streamer' && p.x != null)
      .map(publicPlayerSummary)
  });
}, CONFIG.TICK_MS);

// --- Socket.IO Connection Handlers ---
io.on('connection', (socket) => {
  const kickUser = socket.request.session?.kickUser || null;
  const isAdmin = isSocketAdmin(socket);
  const lastAction = new Map();

  function rateLimit(key, ms) {
    const now = Date.now();
    if (now - (lastAction.get(key) || 0) < ms) return true;
    lastAction.set(key, now);
    return false;
  }

  function sendInitPayload(targetSocket) {
    targetSocket.emit('init', {
      map: {
        id: sim.map.id,
        name: sim.map.name,
        W: sim.W,
        H: sim.H,
        bounds: sim.map.bounds,
        defaultView: sim.map.defaultView,
        totalLandCells: sim.map.totalLandCells
      },
      mapPresets: listMapPresets(),
      pacing: CONFIG.PACING,
      pacingPresets: Object.values(PACING_PRESETS).map((p) => ({ id: p.id, name: p.name })),
      W: sim.W,
      H: sim.H,
      totalLandCells: sim.map.totalLandCells,
      hubs: sim.hubs,
      safezone: safezone.getPublic(),
      clashes: combat.getPublicClashes(),
      factions: publicFactionsMap(),
      players: store.state.players.map(publicPlayerSummary),
      genealogy: store.state.genealogy,
      structures: store.state.structures,
      items: ITEMS,
      prizePool: store.state.prizePool,
      towerCosts: CONFIG.TOWER_COSTS,
      kickUser,
      kickConfigured: Boolean(process.env.KICK_CLIENT_ID && process.env.KICK_REDIRECT_URI),
      isAdmin,
      paused,
      proposal: diplomacy.getPublicProposal(),
      chatLinks: chatFuel.getStatusSummary()
    });
  }

  sendInitPayload(socket);

  // Auto-restore Kick-authenticated player session
  if (kickUser) {
    const existing = store.state.players.find((p) => p.kick_id === kickUser.id);
    if (existing) {
      onlinePlayers.set(socket.id, existing.id);
      socket.emit('loggedIn', publicPlayerSummary(existing));
      sendPrivateFactionCode(socket, existing);
    }
  } else if (socket.request.session?.guestPlayerId) {
    const existing = store.state.players.find((p) => p.id === socket.request.session.guestPlayerId);
    if (existing) {
      onlinePlayers.set(socket.id, existing.id);
      socket.emit('loggedIn', publicPlayerSummary(existing));
      sendPrivateFactionCode(socket, existing);
    }
  }

  socket.on('login', async ({ handle, role, factionId, newFactionName, modInviteCode }) => {
    try {
      const sessionKick = socket.request.session?.kickUser || null;
      const clean = String(handle || sessionKick?.username || '').trim().slice(0, 24);
      if (!clean) return;

      let player = null;
      if (sessionKick) {
        player = store.state.players.find((p) => p.kick_id === sessionKick.id);
      } else if (socket.request.session?.guestPlayerId) {
        player = store.state.players.find((p) => p.id === socket.request.session.guestPlayerId);
      }

      if (!player) {
        const handleMatch = store.state.players.find(
          (p) => p.handle.toLowerCase() === clean.toLowerCase()
        );
        if (handleMatch) {
          if (sessionKick && !handleMatch.kick_id) {
            handleMatch.kick_id = sessionKick.id;
            player = handleMatch;
          } else if (isAdmin) {
            player = handleMatch;
          } else {
            return socket.emit('toast', 'Handle already taken — pick another handle or log in with Kick.');
          }
        }
      }

      if (!player) {
        let targetFacId =
          factionId === 'auto' || !factionId ? pickBalancedFactionId() : Number(factionId);
        if (!store.state.factions[targetFacId]) targetFacId = pickBalancedFactionId();

        const cleanRole = role === 'mod' ? 'mod' : 'streamer';
        const creatingNewFaction = Boolean(newFactionName && String(newFactionName).trim());

        // Anti-troll Mod gate: joining an existing faction as a Mod requires its Mod Invite Code (unless Admin)
        if (cleanRole === 'mod' && !creatingNewFaction && !isAdmin) {
          if (!store.verifyModInviteCode(targetFacId, modInviteCode)) {
            return socket.emit(
              'toast',
              `Invalid Mod Invite Code for ${store.state.factions[targetFacId]?.name}. Ask your faction streamer for the 6-char code!`
            );
          }
        }

        if (creatingNewFaction) {
          const newFac = await store.createFaction(
            String(newFactionName).trim().slice(0, 24),
            randomBrightColor(),
            null,
            250
          );
          targetFacId = newFac.id;
          await store.logEvent('FOUND', `FOUNDED: ${clean} created ${newFac.name}`);
        }

        const spawn = cleanRole === 'streamer' ? findRandomLandCell() : { x: null, y: null };

        player = await store.createPlayer({
          handle: clean,
          role: cleanRole,
          factionId: targetFacId,
          kickId: sessionKick ? sessionKick.id : null,
          x: spawn.x,
          y: spawn.y
        });

        // Auto-wire Kick chat slug for Kick-authenticated streamers
        if (sessionKick && cleanRole === 'streamer' && !player.chat_channel) {
          await store.updatePlayerChatLink(player.id, 'kick', sessionKick.username);
        }

        if (!sessionKick && socket.request.session) {
          socket.request.session.guestPlayerId = player.id;
          socket.request.session.save();
        }
      }

      onlinePlayers.set(socket.id, player.id);
      socket.emit('loggedIn', publicPlayerSummary(player));
      sendPrivateFactionCode(socket, player);
      broadcastWorldMeta();
    } catch (err) {
      console.error('Login error:', err);
      socket.emit('toast', 'Login failed.');
    }
  });

  socket.on('mapAction', async ({ tool, x, y, x2, y2, lat, lng, lat2, lng2, adminMode, adminFactionId }) => {
    try {
      if (rateLimit('mapAction', 220)) return;
      const player = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
      if (!player) return;

      let gx = x;
      let gy = y;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const mapped = sim.map.latLngToGrid(lat, lng, 1);
        if (!mapped.inBounds) return;
        gx = mapped.x;
        gy = mapped.y;
      }

      if (gx == null || gy == null || gx < 1 || gx >= sim.W - 1 || gy < 1 || gy >= sim.H - 1) return;
      if (!sim.land[gy * sim.W + gx]) {
        const snapped = sim.map.snapToNearestLand(gx, gy);
        if (Math.hypot(snapped.x - gx, snapped.y - gy) > 3) return;
        gx = snapped.x;
        gy = snapped.y;
      }

      const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
      const targetFactionId = useAdmin ? Number(adminFactionId) : player.faction_id;
      const fac = store.state.factions[targetFactionId];
      if (!fac) return;

      if (tool === 'moveStreamer') {
        if (player.role !== 'streamer' && !useAdmin) return;
        if (player.x == null || player.y == null) {
          await store.updatePlayerPos(player.id, gx, gy);
        } else {
          setWaypoint(sim, player, gx, gy);
        }
        broadcastWorldMeta();
      } else if (tool === 'spawnBotStreamer' && useAdmin) {
        const botName = `Bot_${Date.now().toString().slice(-4)}`;
        await store.createPlayer({
          handle: botName,
          role: 'streamer',
          factionId: targetFactionId,
          x: gx,
          y: gy,
          isBot: true
        });
        broadcastWorldMeta();
      } else if (tool === 'wall') {
        if (player.role !== 'mod' && !useAdmin) return;
        let gx2 = x2;
        let gy2 = y2;
        if (Number.isFinite(lat2) && Number.isFinite(lng2)) {
          const mapped2 = sim.map.latLngToGrid(lat2, lng2, 1);
          gx2 = mapped2.x;
          gy2 = mapped2.y;
        }
        if (gx2 == null || gy2 == null) {
          gx2 = Math.min(sim.W - 2, gx + 2);
          gy2 = gy;
        }
        // Clamp max wall segment length per build so walls stay tactical & cost-balanced
        const dx = gx2 - gx;
        const dy = gy2 - gy;
        const dist = Math.hypot(dx, dy);
        const maxLen = CONFIG.WALL_MAX_SEGMENT_CELLS;
        if (dist > maxLen) {
          gx2 = Math.round(gx + (dx / dist) * maxLen);
          gy2 = Math.round(gy + (dy / dist) * maxLen);
        }
        gx2 = Math.max(1, Math.min(sim.W - 2, Math.round(gx2)));
        gy2 = Math.max(1, Math.min(sim.H - 2, Math.round(gy2)));

        if (!useAdmin) {
          const discount = sim.hasPerk(targetFactionId, 'tech') ? 0.7 : 1.0;
          const cost = Math.round(CONFIG.TOWER_COSTS.wall * discount);
          if (fac.war_chest < cost) {
            return socket.emit('toast', `Need $${cost} in War Chest to build Wall (have $${fac.war_chest})`);
          }
          await store.updateWarChest(targetFactionId, fac.war_chest - cost);
        }

        await store.addStructure({
          type: 'wall',
          x: gx,
          y: gy,
          x2: gx2,
          y2: gy2,
          factionId: targetFactionId,
          ownerPlayerId: player.id
        });
        broadcastWorldMeta();
      } else if (CONFIG.TOWER_COSTS[tool]) {
        if (player.role !== 'mod' && !useAdmin) return;
        if (!useAdmin) {
          const discount = sim.hasPerk(targetFactionId, 'tech') ? 0.7 : 1.0;
          const cost = Math.round(CONFIG.TOWER_COSTS[tool] * discount);
          if (fac.war_chest < cost) {
            return socket.emit('toast', `Need $${cost} in War Chest to build ${tool} (have $${fac.war_chest})`);
          }
          await store.updateWarChest(targetFactionId, fac.war_chest - cost);
        }
        await store.addStructure({
          type: tool,
          x: gx,
          y: gy,
          factionId: targetFactionId,
          ownerPlayerId: player.id
        });
        broadcastWorldMeta();
      } else if (tool === 'surge') {
        if (!useAdmin) return socket.emit('toast', 'Use the Viewer Shop for Goo Surges.');
        sim.applySurge(gx, gy, targetFactionId, 5, 11);
      } else if (tool === 'erase') {
        if (player.role !== 'mod' && !useAdmin) return;
        await store.removeStructuresNear(gx, gy, 4, useAdmin ? null : player.faction_id);
        if (useAdmin) {
          for (const p of store.state.players) {
            if (p.x != null && Math.hypot(p.x - gx, p.y - gy) <= 3 && p.id !== player.id) {
              p.targetX = null;
              p.targetY = null;
              await store.updatePlayerPos(p.id, null, null);
            }
          }
        }
        broadcastWorldMeta();
      }
    } catch (err) {
      console.error('mapAction error:', err);
    }
  });

  // --- Hybrid IRL GPS updates from /irl/:handle ---
  socket.on('irlLocation', ({ handle, lat, lng, hybridAvatar }) => {
    if (rateLimit('irlLocation', 1000)) return;
    const player = store.state.players.find(
      (p) => p.handle.toLowerCase() === String(handle || '').toLowerCase() && p.role === 'streamer'
    );
    if (!player) return socket.emit('irlAck', { ok: false, reason: 'Deploy this streamer handle on the map first.' });
    const res = updateIrlGps(sim, player, {
      lat: Number(lat),
      lng: Number(lng),
      hybridAvatar: Boolean(hybridAvatar)
    });
    if (!res) return socket.emit('irlAck', { ok: false, reason: 'Invalid GPS coordinates.' });
    socket.emit('irlAck', { ok: true, ...res });
    broadcastWorldMeta();
  });

  // --- Live Chat Connection & Test Chat Swarm ---
  socket.on('connectChat', async ({ platform, channel, targetHandle }) => {
    const me = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const target =
      (useAdmin && targetHandle
        ? store.state.players.find((p) => p.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;

    if (!target || target.role !== 'streamer') {
      return socket.emit('toast', 'Select or deploy as a streamer node to link chat.');
    }

    const res = chatFuel.connectChannel(target.id, platform, channel, (status) => {
      socket.emit('toast', status.info);
      broadcastWorldMeta();
    });
    if (!res.ok) return socket.emit('toast', res.reason);
    await store.updatePlayerChatLink(target.id, platform, channel);
    broadcastWorldMeta();
  });

  socket.on('disconnectChat', async ({ targetHandle } = {}) => {
    const me = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const target =
      (useAdmin && targetHandle
        ? store.state.players.find((p) => p.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;
    if (!target) return;
    chatFuel.disconnectChannel(target.id);
    await store.updatePlayerChatLink(target.id, null, null);
    broadcastWorldMeta();
  });

  socket.on('toggleChatSwarm', ({ targetHandle, enable, rate = 4 } = {}) => {
    const me = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const target =
      (targetHandle
        ? store.state.players.find((p) => p.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;
    if (!target || target.role !== 'streamer') return socket.emit('toast', 'Pick a streamer node first.');
    if (!useAdmin && target.id !== me?.id) return socket.emit('toast', 'Can only swarm your own node.');

    const active = chatFuel.toggleSwarm(target.id, target.handle, Boolean(enable), Number(rate) || 4);
    socket.emit('toast', active ? `Chat Swarm ON for ${target.handle}!` : `Chat Swarm OFF for ${target.handle}.`);
    broadcastWorldMeta();
  });

  socket.on('sendTestChat', ({ targetHandle, username, text }) => {
    if (rateLimit('sendTestChat', 400)) return;
    const target = store.state.players.find(
      (p) => p.handle.toLowerCase() === String(targetHandle || '').toLowerCase() && p.role === 'streamer'
    );
    if (!target) return;
    chatFuel.ingestMessage(target.id, {
      platform: 'web',
      userId: `web:${socket.id}:${username || 'viewer'}`,
      username: username || 'WebViewer',
      text: text || 'GOO!'
    });
  });

  // --- Diplomacy & Admin Controls ---
  socket.on('donateWarChest', async ({ adminMode, adminFactionId } = {}) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const player = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const facId = adminMode ? Number(adminFactionId) : player.faction_id;
    if (!store.state.factions[facId]) return;
    await store.updateWarChest(facId, store.state.factions[facId].war_chest + 100);
    broadcastWorldMeta();
  });

  socket.on('proposeSplit', async ({ splinterNames, adminMode, adminFactionId }) => {
    const player = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
    const sourceFacId = useAdmin ? Number(adminFactionId) : player.faction_id;
    const options = (splinterNames || []).map((s) => String(s).trim().slice(0, 24)).filter(Boolean);
    const res = await diplomacy.startSplit(player, sourceFacId, options, useAdmin, onlinePlayers, broadcastWorldMeta);
    if (!res.ok) return socket.emit('toast', res.reason);
    io.emit('toast', {
      message: `⚡ SCHISM VOTE CALLED by ${player.handle} in ${store.state.factions[sourceFacId]?.name || 'Faction'}!`,
      x: player.x,
      y: player.y,
      zoom: 5.5,
      sfx: 'vote'
    });
  });

  socket.on('proposeMerge', async ({ targetFactionId, mergedName, adminMode, adminFactionId }) => {
    const player = store.state.players.find((p) => p.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
    const sourceFacId = useAdmin ? Number(adminFactionId) : player.faction_id;
    const name = String(mergedName || '').trim().slice(0, 24);
    const res = await diplomacy.startMerge(
      player,
      sourceFacId,
      Number(targetFactionId),
      name,
      useAdmin,
      onlinePlayers,
      broadcastWorldMeta
    );
    if (!res.ok) return socket.emit('toast', res.reason);
    io.emit('toast', {
      message: `🤝 MERGE VOTE CALLED: ${store.state.factions[sourceFacId]?.name || '?'} + ${
        store.state.factions[Number(targetFactionId)]?.name || '?'
      } -> "${name}"`,
      x: player.x,
      y: player.y,
      zoom: 5.5,
      sfx: 'vote'
    });
  });

  socket.on('castVote', ({ choice }) => {
    const playerId = onlinePlayers.get(socket.id);
    if (playerId) diplomacy.castVote(playerId, choice, onlinePlayers, broadcastWorldMeta);
  });

  socket.on('forceResolveProposal', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    diplomacy.resolveProposal(broadcastWorldMeta, true);
  });

  socket.on('switchPacing', ({ pacingId }) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const applied = applyPacingPreset(pacingId);
    if (!applied) return;
    broadcastWorldMeta();
    io.emit('toast', `Warfare pacing switched to: ${applied.name}`);
  });

  socket.on('togglePause', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    paused = !paused;
    io.emit('pauseState', paused);
  });

  socket.on('switchMap', async ({ presetId }) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    sim.loadMap(presetId);
    combat.reset();
    safezone.spawnNext(Date.now());
    await store.resetRound({ keepPlayers: true });
    for (const p of store.state.players) {
      if (p.role === 'streamer' && p.x != null) {
        const pos = findRandomLandCell();
        await store.updatePlayerPos(p.id, pos.x, pos.y);
      }
    }
    timelapse.clearSnapshots();
    for (const [, s] of io.sockets.sockets) {
      sendInitPayload(s);
    }
    io.emit('toast', `Switched theater to ${sim.map.name}!`);
  });

  socket.on('clearBots', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    for (const p of store.state.players) {
      if (p.is_bot) chatFuel.toggleSwarm(p.id, p.handle, false);
    }
    const removed = await store.clearBots();
    combat.reset();
    broadcastWorldMeta();
    io.emit('toast', `Cleared ${removed} bot streamer(s).`);
  });

  socket.on('resetMap', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    sim.clearMap();
    combat.reset();
    await store.resetRound({ keepPlayers: true });
    timelapse.clearSnapshots();
    safezone.spawnNext(Date.now());
    broadcastWorldMeta();
    io.emit('toast', 'Map & combat state reset.');
  });

  socket.on('spawnDemoBattle', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const facIds = Object.keys(store.state.factions).map(Number).slice(0, 3);
    const center = sim.hubs[0] || { x: Math.floor(sim.W / 2), y: Math.floor(sim.H / 2) };
    let spawned = 0;
    for (let i = 0; i < facIds.length; i++) {
      const fId = facIds[i];
      for (let k = 0; k < 2; k++) {
        const offset = sim.map.snapToNearestLand(
          center.x + (Math.random() - 0.5) * 16,
          center.y + (Math.random() - 0.5) * 16
        );
        const bot = await store.createPlayer({
          handle: `Bot_${store.state.factions[fId].name.split(' ')[0]}_${Date.now().toString().slice(-3)}${k}`,
          role: 'streamer',
          factionId: fId,
          x: offset.x,
          y: offset.y,
          isBot: true
        });
        chatFuel.toggleSwarm(bot.id, bot.handle, true, 3);
        spawned++;
      }
    }
    broadcastWorldMeta();
    io.emit('toast', `Spawned ${spawned} rival bot streamers + chat swarms near ${center.name}!`);
  });

  // --- Modular Viewer Companion Shop ---
  socket.on('viewerPurchase', async ({ itemId, targetHandle, buyerName }) => {
    try {
      if (rateLimit('viewerPurchase', 1500)) return socket.emit('toast', 'Shop cooldown: wait 1.5s.');
      const item = getItemById(itemId);
      const buyer = String(buyerName || 'AnonViewer').trim().slice(0, 24);
      const target = store.state.players.find(
        (p) => p.handle.toLowerCase() === String(targetHandle || '').toLowerCase()
      );
      if (!item || !target || !store.state.factions[target.faction_id]) return;

      const adminBypass = isSocketAdmin(socket);
      if (!adminBypass && socket.request.session) {
        if (socket.request.session.betaCredits == null) socket.request.session.betaCredits = 200;
        if (socket.request.session.betaCredits < item.price) {
          return socket.emit(
            'toast',
            `Beta shop budget: $${socket.request.session.betaCredits} left (need $${item.price}).`
          );
        }
        socket.request.session.betaCredits -= item.price;
        socket.request.session.save();
      }

      const fac = store.state.factions[target.faction_id];
      const eff = item.effect;
      const isOffensive = item.category === 'offensive';

      const chestCut = isOffensive ? 0 : Math.round(item.price * (item.warChestSplit || 0));
      const poolCut = isOffensive ? item.price : Math.round(item.price * (item.prizePoolSplit || 0));
      store.state.prizePool += poolCut;

      if (eff.type === 'fund') {
        await store.updateWarChest(fac.id, fac.war_chest + eff.amount);
      } else if (chestCut > 0) {
        await store.updateWarChest(fac.id, fac.war_chest + chestCut);
      }

      const tx = target.x != null ? Math.round(target.x) : null;
      const ty = target.y != null ? Math.round(target.y) : null;

      if (eff.type === 'speed') {
        applySpeedModifier(target, eff.mult, eff.durationMs);
      } else if (eff.type === 'surge' && tx != null) {
        sim.applySurge(tx, ty, target.faction_id, eff.radius, eff.amount);
      } else if (eff.type === 'wall' && tx != null) {
        // Place a defensive tactical wall berm beside the streamer facing the nearest rival!
        const half = Math.floor((eff.length || 9) / 2);
        let nx = 0;
        let ny = -3;
        const rivals = store.state.players.filter(
          (p) => p.role === 'streamer' && p.x != null && p.faction_id !== target.faction_id
        );
        if (rivals.length) {
          rivals.sort((a, b) => Math.hypot(a.x - tx, a.y - ty) - Math.hypot(b.x - tx, b.y - ty));
          const r = rivals[0];
          const d = Math.hypot(r.x - tx, r.y - ty) || 1;
          nx = Math.round(((r.x - tx) / d) * 3);
          ny = Math.round(((r.y - ty) / d) * 3);
        }
        // Perpendicular vector for the wall berm
        const px = -ny;
        const py = nx;
        const pLen = Math.hypot(px, py) || 1;
        const wx1 = Math.max(1, Math.min(sim.W - 2, Math.round(tx + nx - (px / pLen) * half)));
        const wy1 = Math.max(1, Math.min(sim.H - 2, Math.round(ty + ny - (py / pLen) * half)));
        const wx2 = Math.max(1, Math.min(sim.W - 2, Math.round(tx + nx + (px / pLen) * half)));
        const wy2 = Math.max(1, Math.min(sim.H - 2, Math.round(ty + ny + (py / pLen) * half)));
        await store.addStructure({
          type: 'wall',
          x: wx1,
          y: wy1,
          x2: wx2,
          y2: wy2,
          factionId: target.faction_id,
          ownerPlayerId: target.id
        });
      } else if (eff.type === 'structure' && tx != null) {
        await store.addStructure({
          type: eff.structureType,
          x: tx,
          y: ty,
          factionId: target.faction_id,
          ownerPlayerId: target.id
        });
      } else if (eff.type === 'blast' && tx != null) {
        sim.applyBlast(tx, ty, eff.radius, eff.power);
        if (eff.destroysStructures) {
          await store.removeStructuresNear(tx, ty, eff.radius, null);
        }
      }

      if (item.clashSwing) {
        combat.nudgeClashForPlayer(target.id, item.clashSwing, isOffensive);
      }

      const message = `${buyer} deployed ${item.name} on ${target.handle}! (+$${poolCut} Prize Pool)`;
      io.emit('overlayAlert', {
        targetHandle: target.handle,
        factionId: target.faction_id,
        buyerName: buyer,
        item: item.id,
        message,
        color: isOffensive ? '#ff2a6d' : fac.color
      });
      io.emit('toast', {
        message,
        x: target.x,
        y: target.y,
        zoom: 6.4,
        sfx: isOffensive ? 'boom' : 'boost'
      });
      broadcastWorldMeta();
    } catch (err) {
      console.error('viewerPurchase error:', err);
    }
  });

  socket.on('disconnect', () => onlinePlayers.delete(socket.id));
});

async function gracefulShutdown() {
  chatFuel.shutdown();
  try {
    await store.saveSimSnapshot(sim.exportSnapshot());
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

store
  .init()
  .then(async () => {
    const snap = await store.loadSimSnapshot();
    if (snap && sim.importSnapshot(snap)) {
      console.log(`Restored long-term fluid snapshot (${snap.cells.length / 3} active goo cells).`);
    }
    server.listen(CONFIG.PORT, () => {
      console.log(
        `Netwar Ground War (${sim.map.name} | ${CONFIG.PACING}) running at http://localhost:${CONFIG.PORT} [storage: ${
          store.usePostgres ? 'Postgres' : 'Local JSON'
        }]`
      );
    });
  })
  .catch((err) => {
    console.error('Failed to initialize Netwar store:', err);
    process.exit(1);
  });
