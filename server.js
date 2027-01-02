import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import session from 'express-session';
import { Server } from 'socket.io';

import { CONFIG, PACING_PRESETS, applyPacingPreset, getCampaignAct } from './src/config.js';
import { listMapPresets } from './src/maps/index.js';
import { GameStore, randomBrightColor } from './src/store.js';
import { FluidSim, normalizeStructureType } from './src/sim/fluidSim.js';
import { setWaypoint, applySpeedModifier, updateIrlGps, disableIrlGps, stepMovement } from './src/sim/movement.js';
import { SafezoneController } from './src/sim/safezone.js';
import { CombatSystem } from './src/sim/combat.js';
import { CrateController } from './src/sim/crates.js';
import { TrooperSystem } from './src/sim/troopers.js';
import { ElectronicWarfareSystem } from './src/sim/ew.js';
import { DiplomacyController } from './src/diplomacy.js';
import { ITEMS, BOUNTY_TIERS, BOUNTY_SPLITS, computeSplitCents, getItemById } from './src/items.js';
import { isStripeConfigured, createStripeCheckoutSession, verifyStripeWebhookSignature } from './src/payments.js';
import { PgSessionStore } from './src/pgSessionStore.js';
import { ChatFuelManager } from './src/chat/manager.js';
import * as timelapse from './src/timelapse.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isProd = process.env.NODE_ENV === 'production';
const DEV_ADMIN_ENABLED = isProd
  ? process.env.DEV_ADMIN === 'true'
  : process.env.DEV_ADMIN !== 'false';
const USING_DEV_SESSION_SECRET = !process.env.SESSION_SECRET;

const app = express();
app.set('trust proxy', 1);
// Mount Stripe webhook with raw body BEFORE express.json so HMAC-SHA256 verifies exact bytes!
app.post('/api/stripe-webhook', express.raw({ type: 'application/json', limit: '64kb' }), (req, res) =>
  handleStripeWebhook(req, res)
);
app.use(express.json({ limit: '16kb' }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

let activeSessionStore = null;
let activeSessionMiddleware = null;

function buildSessionMiddleware(pgStore = null) {
  const opts = {
    secret: process.env.SESSION_SECRET || 'netwar_ctf_dev_secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 14 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE === 'true'
    }
  };
  if (pgStore) opts.store = pgStore;
  return session(opts);
}

const sessionMiddleware = (req, res, next) => {
  if (!activeSessionMiddleware) return next();
  return activeSessionMiddleware(req, res, next);
};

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

// --- Core Game Systems (loaded & hydrated in boot() after store.init()) ---
const store = new GameStore();
const sim = new FluidSim(CONFIG.MAP_PRESET, 0);
const safezone = new SafezoneController(sim);
const combat = new CombatSystem();
const crates = new CrateController(sim);
const troopers = new TrooperSystem(sim);
const ew = new ElectronicWarfareSystem(sim);
const diplomacy = new DiplomacyController(store, sim);

const onlinePlayers = new Map(); // socketId -> playerId
const targetItemCooldowns = new Map(); // `${targetPlayerId}:${itemId}` -> expiresAt
const hubBountyCooldowns = new Map(); // hubId -> expiresAt
const crateBlockedNoticeAt = new Map(); // `${playerId}:${crateId}` -> lastToastAt
const sessionBetaCredits = new Map(); // sessionId -> remaining beta credits
const swarmPassSessions = new Set(); // sessionId -> unlocked via Stripe webhook even across redirects
const chatIngestRate = new Map(); // ip -> { count, resetAt }
const loginIpLastAt = new Map(); // ip -> lastLoginMs

let paused = false;
let roundEnding = false;
let tickCount = 0;
let demoSeq = 1;

// Season 2 hook: external faction multipliers (e.g. clip clouds) plug straight in here
const externalMultipliers = {};

const ADMIN_KICK_IDS = new Set(
  (process.env.ADMIN_KICK_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

function isSocketAdmin(socket) {
  if (DEV_ADMIN_ENABLED) return true;
  const ku = socket.request.session?.kickUser;
  return Boolean(ku && ADMIN_KICK_IDS.has(String(ku.id)));
}

function isHttpAdmin(req) {
  if (DEV_ADMIN_ENABLED) return true;
  const ku = req.session?.kickUser;
  return Boolean(ku && ADMIN_KICK_IDS.has(String(ku.id)));
}

function socketHasSwarmPass(sock) {
  if (!sock) return false;
  if (sock.request?.session?.hasSwarmPass) return true;
  const sid = sock.request?.sessionID;
  if (sid && swarmPassSessions.has(sid)) {
    if (sock.request?.session) {
      sock.request.session.hasSwarmPass = true;
      sock.request.session.save(() => {});
    }
    return true;
  }
  return false;
}

function sanitizeText(value, maxLen = 24) {
  return String(value ?? '')
    .replace(/[\x00-\x1F\x7F<>"'\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
}

function getSocketIp(socket) {
  const fwd = socket.handshake?.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return socket.handshake?.address || 'local';
}

function getSessionCreditKey(socket) {
  return socket.request?.sessionID || `sock:${socket.id}`;
}

function getSessionBetaCredits(socket) {
  const key = getSessionCreditKey(socket);
  if (!sessionBetaCredits.has(key)) {
    const fromSess = socket.request?.session?.betaCredits;
    const initVal = Number.isFinite(Number(fromSess)) ? Number(fromSess) : 200;
    sessionBetaCredits.set(key, initVal);
  }
  return sessionBetaCredits.get(key);
}

function setSessionBetaCredits(socket, amount) {
  const key = getSessionCreditKey(socket);
  const val = Math.max(0, Number(amount) || 0);
  sessionBetaCredits.set(key, val);
  if (socket.request?.session) {
    socket.request.session.betaCredits = val;
    socket.request.session.save(() => {});
  }
  return val;
}

function getViewerFactionId(sock, playersById = null) {
  if (!sock) return null;
  if (sock.handshake?.query?.role === 'overlay') return null;
  if (sock.data?.adminGodMode && isSocketAdmin(sock)) return null;
  const pId = onlinePlayers.get(sock.id);
  if (pId != null) {
    const pl = playersById ? playersById.get(pId) : store.state.players.find((x) => x.id === pId);
    if (pl) return pl.faction_id;
  }
  const tr = troopers.getBySocket(sock.id);
  if (tr) return tr.faction_id;
  return null;
}

function filterPlayersForViewer(rawPlayers, viewerFacId, now = Date.now()) {
  if (viewerFacId == null) return rawPlayers;
  return rawPlayers.map((ps) => {
    if (
      ps.role === 'streamer' &&
      ps.x != null &&
      ps.y != null &&
      ew.isJammedForViewer(ps.x, ps.y, ps.faction_id, viewerFacId, now)
    ) {
      return {
        ...ps,
        x: null,
        y: null,
        targetX: null,
        targetY: null,
        jammed: true
      };
    }
    return ps;
  });
}

function isIrlAuthorized(socket, player, payloadToken = null) {
  if (!player) return false;
  if (onlinePlayers.get(socket.id) === player.id) return true;
  const sessKickId = socket.request?.session?.kickUser?.id;
  if (sessKickId && player.kick_id && String(sessKickId) === String(player.kick_id)) return true;
  if (isSocketAdmin(socket)) return true;
  if (payloadToken && player.irl_token && String(payloadToken) === String(player.irl_token)) return true;
  if (!isProd && DEV_ADMIN_ENABLED) return true;
  return false;
}

function returnStolenFlagsOnRest(player) {
  if (!player.stolenFlags?.length) return false;
  for (const tf of player.stolenFlags) {
    const owner = store.state.players.find((pl) => pl.id === tf.fromPlayerId);
    if (owner) {
      owner.hasFlag = true;
      owner.flagRegenAt = 0;
      owner.gooHijackedByFactionId = null;
      owner.gooHijackedByPlayerId = null;
      owner.gooHijackedByHandle = null;
      owner.gooHijackedUntil = 0;
    }
  }
  player.stolenFlags = [];
  return true;
}

function clearAllTransientSystems() {
  combat.reset();
  crates.reset();
  troopers.reset();
  ew.reset();
  diplomacy.reset();
  targetItemCooldowns.clear();
  hubBountyCooldowns.clear();
  crateBlockedNoticeAt.clear();
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function wakeStreamer(player, _reason = 'activity', now = Date.now()) {
  if (!player || player.role !== 'streamer') return;
  const wasResting = player.presence !== 'live';
  player.presence = 'live';
  player.lastActiveAt = now;
  player.liveUntil = player.is_bot ? Number.MAX_SAFE_INTEGER : now + CONFIG.LIVE_IDLE_TIMEOUT_MS;
  if (wasResting && !player.is_bot) {
    io.emit('toast', {
      message: `🔴 ${player.handle} went LIVE on the battlefield!`,
      x: player.x,
      y: player.y,
      zoom: 5.5
    });
  }
}

const chatFuel = new ChatFuelManager({
  store,
  sim,
  combat,
  arePactAllies: (fa, fb) => diplomacy.arePactAllies(fa, fb),
  onWake: (player, reason, ts) => wakeStreamer(player, reason, ts),
  onPulse: (pulse) => {
    io.emit('chatPulse', pulse);
  }
});

// --- 30-Day Campaign, Frontier & Anti-Snowball Helpers ---
function getCampaignDay(now = Date.now()) {
  const c = store.state.campaign;
  const elapsedMs = Math.max(0, now - (c.startedAt || now));
  return Math.max(1, Math.floor(elapsedMs / 86_400_000) + 1);
}

function computeCrownAndUnderdogs() {
  const factions = Object.values(store.state.factions).filter((f) =>
    store.state.players.some((p) => p.faction_id === f.id)
  );
  factions.sort((a, b) => (b.war_score || 0) - (a.war_score || 0));

  let crownFactionId = null;
  const top = factions[0];
  const second = factions[1];
  if (top && (top.war_score || 0) >= CONFIG.CROWN_MIN_SCORE) {
    const secondScore = second ? second.war_score || 0 : 0;
    if (secondScore === 0 || top.war_score >= secondScore * CONFIG.CROWN_LEAD_RATIO) {
      crownFactionId = top.id;
    }
  }

  const underdogGooMults = {};
  const underdogScoreMults = {};
  const topScore = top?.war_score || 0;
  for (const f of Object.values(store.state.factions)) {
    if (topScore >= CONFIG.CROWN_MIN_SCORE) {
      const gap = Math.max(0, 1 - (f.war_score || 0) / topScore);
      underdogGooMults[f.id] = Number((1.0 + Math.min(0.4, gap * 0.45)).toFixed(3));
      underdogScoreMults[f.id] = Number((1.0 + Math.min(0.25, gap * 0.3)).toFixed(3));
    } else {
      underdogGooMults[f.id] = 1.0;
      underdogScoreMults[f.id] = 1.0;
    }
  }

  return { crownFactionId, underdogGooMults, underdogScoreMults };
}

function buildStandings(counts = null, crownFactionId = null) {
  const cellCounts = counts || sim.getFactionCellCounts();
  const totalPlayable = Math.max(1, sim.playableLandCells);
  const activeFactions = Object.values(store.state.factions).filter(
    (f) => store.state.players.some((p) => p.faction_id === f.id) || (cellCounts[f.id] || 0) > 0
  );
  const list = (activeFactions.length ? activeFactions : Object.values(store.state.factions)).map((f) => {
    const members = store.state.players.filter((p) => p.faction_id === f.id);
    const streamers = members.filter((p) => p.role === 'streamer');
    const liveCount = streamers.filter((p) => p.presence === 'live' || p.is_bot).length;
    const cells = cellCounts[f.id] || 0;
    return {
      id: f.id,
      name: f.name,
      color: f.color,
      warScore: Math.round(f.war_score || 0),
      warChest: Math.round(f.war_chest || 0),
      flagsCaptured: f.flags_captured || 0,
      turfPct: Number(((cells / totalPlayable) * 100).toFixed(1)),
      memberCount: members.length,
      streamerCount: streamers.length,
      liveCount,
      trooperCount: troopers.getCountByFaction(f.id),
      isCrown: crownFactionId === f.id
    };
  });
  list.sort((a, b) => b.warScore - a.warScore || b.turfPct - a.turfPct);
  return list;
}

function getCampaignSummary(now = Date.now(), crownFactionId = null) {
  const c = store.state.campaign;
  const totalDays = c.durationDays || CONFIG.CAMPAIGN_DURATION_DAYS;
  const day = Math.min(totalDays, getCampaignDay(now));
  const act = getCampaignAct(day);
  const endsAt = (c.startedAt || now) + totalDays * 86_400_000;
  const remainingMs = Math.max(0, endsAt - now);
  const elapsedPct = Math.min(100, Math.round(((now - (c.startedAt || now)) / (totalDays * 86_400_000)) * 100));

  return {
    campaignId: c.campaignId,
    day,
    totalDays,
    actName: act.name,
    weekMult: act.mult,
    startedAt: c.startedAt,
    endsAt,
    remainingMs,
    elapsedPct,
    prizePool: store.state.prizePool,
    frontierOverride: c.frontierOverride,
    crownFactionId,
    frontier: sim.getFrontierPublic()
  };
}

function evaluateFrontierExpansion(announce = true) {
  const c = store.state.campaign;
  const stages = sim.frontierStages || [];
  if (!stages.length) return false;

  const day = getCampaignDay();
  const deployedStreamers = store.state.players.filter((p) => p.role === 'streamer' && p.x != null).length;

  let nextStage;
  if (c.frontierOverride != null) {
    nextStage = Math.max(0, Math.min(stages.length - 1, Number(c.frontierOverride)));
  } else {
    const byCount = stages.reduce((best, st, idx) => (deployedStreamers >= (st.minStreamers || 0) ? idx : best), 0);
    const byDay = stages.reduce((best, st, idx) => (day >= (st.minDay || 1) ? idx : best), 0);
    nextStage = Math.max(c.frontierStage || 0, sim.frontierStage || 0, byCount, byDay);
  }

  if (nextStage === sim.frontierStage && c.frontierStage === nextStage) return false;

  const expanded = nextStage > sim.frontierStage;
  const frontierInfo = sim.setFrontierStage(nextStage);
  c.frontierStage = nextStage;
  store.saveCampaignState().catch(() => {});

  if (announce && expanded) {
    const msg = `⚡ STORMWALL LIFTED! ${frontierInfo.name} unlocked (${frontierInfo.unlockPct}% of ${sim.map.name} open)!`;
    store.logEvent('FRONTIER', msg).catch(() => {});
    io.emit('toast', { message: msg, sfx: 'safezone' });
    io.emit('mapEffect', { type: 'frontier_expand', stage: nextStage, unlockPct: frontierInfo.unlockPct });
    recordEventTimelapse('FRONTIER', msg);
  }
  return true;
}

function recordEventTimelapse(type, label) {
  const sparse = sim.getSparseTriples();
  if (!sparse.length) return;
  const { crownFactionId } = computeCrownAndUnderdogs();
  timelapse.recordSnapshot(store.state, sparse, {
    W: sim.W,
    H: sim.H,
    mapId: sim.map.id,
    day: getCampaignDay(),
    totalDays: store.state.campaign.durationDays,
    frontier: sim.getFrontierPublic(),
    standings: buildStandings(null, crownFactionId),
    event: { type, label }
  });
}

function findPlayableSpawnCell(preferRim = false) {
  let best = null;
  let bestScore = -Infinity;
  const pool = sim.playableCells;
  const usePool = pool && pool.length > 0;

  for (let tries = 0; tries < (usePool ? 120 : 260); tries++) {
    let x;
    let y;
    let idx;
    if (usePool) {
      idx = pool[Math.floor(Math.random() * pool.length)];
      x = idx % sim.W;
      y = Math.floor(idx / sim.W);
      if (x < 2 || x >= sim.W - 2 || y < 2 || y >= sim.H - 2) continue;
    } else {
      x = 4 + Math.floor(Math.random() * (sim.W - 8));
      y = 4 + Math.floor(Math.random() * (sim.H - 8));
      idx = y * sim.W + x;
      if (!sim.playable[idx]) continue;
    }

    let minDist = 60;
    for (const p of store.state.players) {
      if (p.role === 'streamer' && p.x != null) {
        minDist = Math.min(minDist, Math.hypot(p.x - x, p.y - y));
      }
    }
    const oozePenalty = sim.ooze[idx] * 2.5;
    const score = minDist - oozePenalty + (preferRim ? Math.random() * 6 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { x, y };
    }
    if (!preferRim && minDist >= 10 && sim.ooze[idx] < 0.5) return { x, y };
  }

  if (best) return best;
  const st = sim.frontierStages[0] || { cx: sim.W / 2, cy: sim.H / 2 };
  return sim.snapToPlayableLand(st.cx, st.cy);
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

function publicFactionsMap() {
  const out = {};
  for (const [id, f] of Object.entries(store.state.factions)) {
    out[id] = {
      id: f.id,
      name: f.name,
      color: f.color,
      parent_id: f.parent_id,
      war_chest: Math.round(f.war_chest || 0),
      war_score: Math.round(f.war_score || 0),
      domination_score: Math.round(f.domination_score || 0),
      flags_captured: f.flags_captured || 0
    };
  }
  return out;
}

function publicPlayerSummary(p) {
  const now = Date.now();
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
    presence: p.is_bot ? 'live' : p.presence || 'resting',
    isLive: p.is_bot || p.presence === 'live',
    rebelActive: (p.rebelLiveTicks || 0) > 0,
    rebelShielded: (p.rebelShieldUntil || 0) > now,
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
    gooHijackedByFactionId: p.gooHijackedUntil && now < p.gooHijackedUntil ? p.gooHijackedByFactionId : null,
    gooHijackedByHandle: p.gooHijackedUntil && now < p.gooHijackedUntil ? p.gooHijackedByHandle : null,
    gooHijackedUntil: p.gooHijackedUntil && now < p.gooHijackedUntil ? p.gooHijackedUntil : 0,
    encircledQuadrants: p.encircledQuadrants || 0,
    encircledLabel: p.encircledLabel || null,
    inSafezone: p.inSafezone,
    chatHype: p.chatHype,
    chat_platform: p.chat_platform,
    chat_channel: p.chat_channel,
    earningsCents: Number(p.earnings_cents || 0),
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
  const now = Date.now();
  const { crownFactionId } = computeCrownAndUnderdogs();
  const campaign = getCampaignSummary(now, crownFactionId);
  const standings = buildStandings(null, crownFactionId);
  const rawPlayers = store.state.players.map(publicPlayerSummary);
  const playersById = new Map(store.state.players.map((p) => [p.id, p]));

  const baseMeta = {
    map: {
      id: sim.map.id,
      name: sim.map.name,
      W: sim.W,
      H: sim.H,
      regions: sim.map.regions || []
    },
    mapPresets: listMapPresets(),
    pacing: CONFIG.PACING,
    pacingPresets: Object.values(PACING_PRESETS).map((p) => ({ id: p.id, name: p.name })),
    campaign,
    frontier: campaign.frontier,
    crownFactionId,
    standings,
    factions: publicFactionsMap(),
    genealogy: store.state.genealogy,
    recentDrops: store.state.recentDrops,
    items: ITEMS,
    prizePool: store.state.prizePool,
    stripeEnabled: isStripeConfigured(),
    bounties: store.getActiveBounties(),
    bountyTiers: BOUNTY_TIERS,
    bountySplits: BOUNTY_SPLITS,
    revenueSummary: store.getRevenueSummary(),
    towerCosts: CONFIG.TOWER_COSTS,
    structureCaps: CONFIG.STRUCTURE_CAPS,
    proposal: diplomacy.getPublicProposal(),
    pacts: diplomacy.getPublicPacts(),
    chatLinks: chatFuel.getStatusSummary()
  };

  // Per-bucket fog-of-war filtering so jammed enemy streamer coordinates never leak in metaUpdate!
  const filteredByBucket = new Map();
  for (const [, sock] of io.sockets.sockets) {
    const viewerFacId = getViewerFactionId(sock, playersById);
    let playersForBucket = filteredByBucket.get(viewerFacId);
    if (!playersForBucket) {
      playersForBucket = filterPlayersForViewer(rawPlayers, viewerFacId, now);
      filteredByBucket.set(viewerFacId, playersForBucket);
    }
    sock.emit('metaUpdate', {
      ...baseMeta,
      players: playersForBucket,
      hasSwarmPass: socketHasSwarmPass(sock)
    });
  }

  for (const [sockId, playerId] of onlinePlayers.entries()) {
    const s = io.sockets.sockets.get(sockId);
    const p = playersById.get(playerId);
    if (s && p) sendPrivateFactionCode(s, p);
  }
}

// --- Unified Economy Fulfillment (Shop Drops, Swarm Pass & Hit Contract Bounties) ---
function planEmergencyWall(target, eff) {
  const tx = target?.x != null ? Math.round(target.x) : null;
  const ty = target?.y != null ? Math.round(target.y) : null;
  if (tx == null || ty == null) {
    return { ok: false, reason: 'Target streamer must be deployed on the map.' };
  }
  const existingWalls = store.state.structures.filter(
    (s) => s.factionId === target.faction_id && s.type === 'wall'
  ).length;
  if (existingWalls >= CONFIG.STRUCTURE_CAPS.wall) {
    return { ok: false, reason: `Wall cap reached (${CONFIG.STRUCTURE_CAPS.wall}) for ${target.handle}'s faction.` };
  }
  const half = Math.floor((eff.length || 9) / 2);
  let nx = 0;
  let ny = -3;
  const rivals = store.state.players.filter(
    (pl) => pl.role === 'streamer' && pl.x != null && pl.faction_id !== target.faction_id
  );
  if (rivals.length) {
    rivals.sort((a, b) => Math.hypot(a.x - tx, a.y - ty) - Math.hypot(b.x - tx, b.y - ty));
    const r = rivals[0];
    const d = Math.hypot(r.x - tx, r.y - ty) || 1;
    nx = Math.round(((r.x - tx) / d) * 3);
    ny = Math.round(((r.y - ty) / d) * 3);
  }
  const px = -ny;
  const py = nx;
  const pLen = Math.hypot(px, py) || 1;
  const rawX1 = Math.max(1, Math.min(sim.W - 2, Math.round(tx + nx - (px / pLen) * half)));
  const rawY1 = Math.max(1, Math.min(sim.H - 2, Math.round(ty + ny - (py / pLen) * half)));
  const rawX2 = Math.max(1, Math.min(sim.W - 2, Math.round(tx + nx + (px / pLen) * half)));
  const rawY2 = Math.max(1, Math.min(sim.H - 2, Math.round(ty + ny + (py / pLen) * half)));
  const p1 = sim.isPlayable(rawX1, rawY1) ? { x: rawX1, y: rawY1 } : sim.snapToPlayableLand(rawX1, rawY1);
  const p2 = sim.isPlayable(rawX2, rawY2) ? { x: rawX2, y: rawY2 } : sim.snapToPlayableLand(rawX2, rawY2);
  const midX = (p1.x + p2.x) / 2;
  const midY = (p1.y + p2.y) / 2;
  const nearHub = sim.hubs.some((h) => Math.hypot(h.x - midX, h.y - midY) <= 3);
  if (nearHub) {
    return { ok: false, reason: 'Cannot deploy Emergency Wall directly on top of a City Hub!' };
  }
  return { ok: true, plannedWall: { x: p1.x, y: p1.y, x2: p2.x, y2: p2.y } };
}

function validateShopPurchase({ item, target = null, now = Date.now() }) {
  if (!item) {
    return { ok: false, reason: 'Invalid shop item.' };
  }
  const eff = item.effect || {};

  // Zero-P2W Season 1 Swarm Pass does NOT require a map target!
  if (eff.type === 'swarm_pass') {
    return { ok: true, plannedWall: null };
  }

  if (!target || !store.state.factions[target.faction_id]) {
    return { ok: false, reason: 'Invalid shop item or target.' };
  }

  const isMapTargeted = eff.type !== 'fund';
  if (isMapTargeted && (target.role !== 'streamer' || target.x == null || target.y == null)) {
    return {
      ok: false,
      reason: `${target.handle} must be a deployed streamer on the map for ${item.name}.`
    };
  }

  const isTargetLive = target.is_bot || target.presence === 'live';
  if (item.requiresLive && !isTargetLive) {
    return {
      ok: false,
      reason: `${target.handle} is RESTING (offline) — ${item.name} requires a LIVE target.`
    };
  }

  const cdKey = `${target.id}:${item.id}`;
  const cdUntil = targetItemCooldowns.get(cdKey) || 0;
  if (now < cdUntil) {
    const secs = Math.ceil((cdUntil - now) / 1000);
    return {
      ok: false,
      cooldownUntil: cdUntil,
      reason: `${item.name} on ${target.handle} cooling down (${secs}s left).`
    };
  }

  let plannedWall = null;
  if (eff.type === 'wall') {
    const wallPlan = planEmergencyWall(target, eff);
    if (!wallPlan.ok) return { ok: false, reason: wallPlan.reason };
    plannedWall = wallPlan.plannedWall;
  }

  return { ok: true, plannedWall };
}

async function executeShopPurchase({
  item,
  target = null,
  buyer = 'AnonViewer',
  refHandle = null,
  mode = 'beta',
  stripeSessionId = null,
  socket = null,
  sessionId = null,
  plannedWall = null
}) {
  const now = Date.now();
  const eff = item.effect || {};
  const split = computeSplitCents(item.price, item);

  // --- Season 1 Swarm Pass (Zero-P2W Cosmetic) ---
  if (eff.type === 'swarm_pass') {
    const cleanRef = sanitizeText(refHandle || '', 24);
    const refPlayer = cleanRef
      ? store.state.players.find(
          (pl) => pl.handle.toLowerCase() === cleanRef.toLowerCase() && pl.role === 'streamer'
        )
      : target && target.role === 'streamer'
        ? target
        : null;

    const streamerCutCents = refPlayer ? split.streamerCents : 0;
    const platformCutCents = refPlayer ? split.platformCents : split.platformCents + split.streamerCents;

    if (socket?.request?.session) {
      socket.request.session.hasSwarmPass = true;
      socket.request.session.save(() => {});
    }
    if (socket) {
      troopers.setSwarmPass(socket.id, true);
    }
    const sid = sessionId || socket?.request?.sessionID || null;
    if (sid) {
      swarmPassSessions.add(sid);
    }

    await store.recordLedgerTx({
      mode,
      kind: 'swarm_pass',
      stripeSessionId,
      buyerName: buyer,
      itemId: item.id,
      itemName: item.name,
      targetPlayerId: refPlayer?.id ?? null,
      targetHandle: refPlayer?.handle ?? '',
      factionId: refPlayer?.faction_id ?? null,
      refHandle: refPlayer?.handle ?? null,
      grossCents: split.grossCents,
      warChestCut: 0,
      streamerCutCents,
      prizePoolCutCents: split.prizePoolCents,
      platformCutCents,
      creditPlayerId: refPlayer?.id ?? null
    });

    const refSuffix = refPlayer ? ` (20% → ${refPlayer.handle})` : '';
    const msg = `⭐ ${buyer} unlocked the Season 1 Swarm Pass!${refSuffix}`;
    io.emit('toast', { message: msg, sfx: 'boost' });
    io.emit('overlayAlert', {
      kind: 'buff',
      targetHandle: refPlayer?.handle || buyer,
      factionId: refPlayer?.faction_id ?? null,
      buyerName: buyer,
      item: item.id,
      message: msg,
      color: '#fbbf24'
    });
    broadcastWorldMeta();
    return {
      ok: true,
      itemId: item.id,
      targetHandle: refPlayer?.handle || '',
      hasSwarmPass: true,
      split
    };
  }

  // --- Standard Tactical Shop Drops (Help / Sabotage) ---
  if (!target || !store.state.factions[target.faction_id]) {
    return { ok: false, reason: 'Invalid shop target.' };
  }

  const cdKey = `${target.id}:${item.id}`;
  const nextCooldownUntil = item.cooldownMs ? now + item.cooldownMs : 0;
  if (nextCooldownUntil) targetItemCooldowns.set(cdKey, nextCooldownUntil);

  const fac = store.state.factions[target.faction_id];
  const isOffensive = item.category === 'offensive';
  const arePactAllies = (fa, fb) => diplomacy.arePactAllies(fa, fb, now);
  const tx = target.x != null ? Math.round(target.x) : null;
  const ty = target.y != null ? Math.round(target.y) : null;

  const chestCut = isOffensive ? 0 : Math.round(item.price * (item.warChestSplit || 0));

  await store.recordLedgerTx({
    mode,
    kind: 'shop',
    stripeSessionId,
    buyerName: buyer,
    itemId: item.id,
    itemName: item.name,
    targetPlayerId: target.id,
    targetHandle: target.handle,
    factionId: fac.id,
    refHandle: sanitizeText(refHandle || '', 24) || target.handle,
    grossCents: split.grossCents,
    warChestCut: chestCut,
    streamerCutCents: split.streamerCents,
    prizePoolCutCents: split.prizePoolCents,
    platformCutCents: split.platformCents,
    creditPlayerId: target.id
  });

  if (eff.type === 'fund') {
    await store.updateWarChest(fac.id, fac.war_chest + eff.amount);
  } else if (chestCut > 0) {
    await store.updateWarChest(fac.id, fac.war_chest + chestCut);
  }

  let extraMsg = '';
  let effectKind = isOffensive ? 'blast' : 'boost';

  if (eff.type === 'speed') {
    applySpeedModifier(target, eff.mult, eff.durationMs, { cleanseEmp: Boolean(eff.cleanseEmp) });
    if (isOffensive) target.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;
  } else if (eff.type === 'surge' && tx != null) {
    sim.applySurge(tx, ty, target.faction_id, eff.radius, eff.amount, {
      arePactAllies,
      respectHomeShield: true
    });
  } else if (eff.type === 'wall') {
    const resolvedWall = plannedWall || planEmergencyWall(target, eff).plannedWall || null;
    if (resolvedWall) {
      await store.addStructure({
        type: 'wall',
        x: resolvedWall.x,
        y: resolvedWall.y,
        x2: resolvedWall.x2,
        y2: resolvedWall.y2,
        factionId: target.faction_id,
        ownerPlayerId: target.id
      });
    }
  } else if (eff.type === 'shield_dome' && tx != null) {
    await store.addStructure({
      type: 'shield_dome',
      x: tx,
      y: ty,
      factionId: target.faction_id,
      ownerPlayerId: target.id,
      expiresAt: now + (eff.durationMs || 45_000)
    });
  } else if (eff.type === 'structure' && tx != null) {
    await store.addStructure({
      type: eff.structureType,
      x: tx,
      y: ty,
      factionId: target.faction_id,
      ownerPlayerId: target.id
    });
  } else if (eff.type === 'bunker_buster' && tx != null) {
    target.combatLogoutUntil = now + CONFIG.COMBAT_LOGOUT_MS;
    sim.rebuildHomeShields(store.state);
    const res = sim.breachAt(tx, ty, {
      radius: eff.radius,
      oozeDmg: eff.oozeDmg,
      structDmg: eff.structDmg,
      structures: store.state.structures,
      defenderFactionId: target.faction_id
    });

    if (res.intercepted && res.interceptedDome) {
      await store.removeStructureById(res.interceptedDome.id);
      extraMsg += ' 🛡️ INTERCEPTED by Aegis Dome!';
      effectKind = 'boost';
    } else {
      for (const bw of res.breachedWalls) {
        await store.splitWallStructure(bw.wall, bw.stubs);
      }
      for (const ds of res.destroyedStructures) {
        await store.removeStructureById(ds.id);
      }
      const killedJammers = ew.destroyJammersNear(tx, ty, eff.radius, target.faction_id);
      if (killedJammers > 0) {
        extraMsg += ' 📡 Signal Jammer knocked out!';
      }
      if (res.breachedWalls.length > 0) {
        effectKind = 'wall_breach';
        extraMsg += ` 💥 WALL BREACHED (${res.floodedCells} cells flooding)!`;
        await store.logEvent('BREACH', `💥 WALL BREACH! ${buyer}'s Bunker Buster blew open ${target.handle}'s dam!`);
        recordEventTimelapse('BREACH', `${buyer} breached ${target.handle}'s wall!`);
      }
    }
  }

  let capNote = '';
  if (item.clashSwing) {
    const nudge = combat.nudgeClashForPlayer(target.id, item.clashSwing, isOffensive, { isPaid: true });
    if (nudge.capped) capNote = ' (Paid Clash Cap reached — chat decides!)';
  }

  const poolUsdStr = (split.prizePoolCents / 100).toFixed(2);
  const message = `${buyer} deployed ${item.name} on ${target.handle}!${extraMsg}${capNote} (+$${poolUsdStr} Pool)`;
  const playersById = new Map(store.state.players.map((pl) => [pl.id, pl]));
  const sfx = isOffensive ? 'boom' : 'boost';

  // Fog-safe effect & toast delivery: never leak jammed target (x, y) to enemy factions!
  for (const [, sock] of io.sockets.sockets) {
    const viewerFacId = getViewerFactionId(sock, playersById);
    const targetJammed =
      tx != null &&
      ty != null &&
      ew.isJammedForViewer(target.x, target.y, target.faction_id, viewerFacId, now);

    if (!targetJammed && tx != null && ty != null) {
      sock.emit('mapEffect', {
        type: effectKind,
        x: tx,
        y: ty,
        radius: eff.radius || 5,
        color: isOffensive ? '#f43f5e' : fac.color
      });
      sock.emit('toast', {
        message,
        x: target.x,
        y: target.y,
        zoom: 6.4,
        sfx
      });
    } else {
      sock.emit('toast', { message, sfx });
    }
  }

  io.emit('overlayAlert', {
    kind: isOffensive ? 'sabotage' : 'buff',
    targetHandle: target.handle,
    factionId: target.faction_id,
    buyerName: buyer,
    item: item.id,
    message,
    color: isOffensive ? '#ff2a6d' : fac.color
  });

  broadcastWorldMeta();
  return {
    ok: true,
    itemId: item.id,
    targetHandle: target.handle,
    cooldownUntil: nextCooldownUntil,
    split
  };
}

async function executeBountyPost({
  target,
  amountUsd,
  posterName = 'AnonViewer',
  mode = 'beta',
  stripeSessionId = null
}) {
  const tier = Number(amountUsd);
  if (!BOUNTY_TIERS.includes(tier)) {
    return { ok: false, reason: `Invalid bounty tier. Choose $${BOUNTY_TIERS.join(', $')}.` };
  }
  if (!target || target.role !== 'streamer' || !store.state.factions[target.faction_id]) {
    return { ok: false, reason: 'Target must be an active streamer.' };
  }

  const split = computeSplitCents(tier, {
    streamerSplit: BOUNTY_SPLITS.hunter,
    prizePoolSplit: BOUNTY_SPLITS.prizePool,
    platformSplit: BOUNTY_SPLITS.platform
  });

  const bounty = await store.createBounty({
    targetPlayerId: target.id,
    targetHandle: target.handle,
    targetFactionId: target.faction_id,
    posterName,
    amountCents: split.grossCents,
    hunterCutCents: split.streamerCents,
    prizePoolCutCents: split.prizePoolCents,
    platformCutCents: split.platformCents,
    mode,
    stripeSessionId
  });

  const hunterUsd = (split.streamerCents / 100).toFixed(2);
  const msg = `💀 HIT CONTRACT POSTED: $${tier} Bounty on ${target.handle}'s Flag! (Hunter earns $${hunterUsd})`;
  await store.logEvent('BOUNTY', `${msg} — Posted by ${posterName}`);
  io.emit('toast', { message: msg, sfx: 'clash' });
  io.emit('overlayAlert', {
    kind: 'bounty',
    targetHandle: target.handle,
    factionId: target.faction_id,
    buyerName: posterName,
    message: msg,
    color: '#ef4444'
  });
  broadcastWorldMeta();
  return { ok: true, bounty };
}

async function handleStripeWebhook(req, res) {
  if (!isStripeConfigured()) {
    return res.status(503).json({ ok: false, reason: 'Stripe webhook not configured.' });
  }
  const sig = verifyStripeWebhookSignature(
    req.body,
    req.headers['stripe-signature'],
    process.env.STRIPE_WEBHOOK_SECRET
  );
  if (!sig.ok) {
    return res.status(400).json({ ok: false, reason: sig.reason });
  }

  let event;
  try {
    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    event = JSON.parse(rawStr);
  } catch {
    return res.status(400).json({ ok: false, reason: 'Invalid JSON payload.' });
  }

  try {
    if (event?.type === 'checkout.session.completed') {
      const sess = event.data?.object;
      if (!sess?.id) {
        return res.status(400).json({ ok: false, reason: 'Missing Checkout Session ID.' });
      }
      if (await store.hasProcessedStripeSession(sess.id)) {
        return res.json({ received: true, duplicate: true });
      }

      const meta = sess.metadata || {};
      const kind = String(meta.kind || 'shop');
      const buyer =
        sanitizeText(meta.buyerName || sess.customer_details?.name || '', 24) || 'StripeViewer';
      const targetHandle = String(meta.targetHandle || '');
      const targetPlayerId = meta.targetPlayerId ? Number(meta.targetPlayerId) : null;
      const target =
        (targetPlayerId != null
          ? store.state.players.find((pl) => pl.id === targetPlayerId)
          : null) ||
        (targetHandle
          ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
          : null);

      if (kind === 'bounty') {
        const amountUsd = Number(meta.amountUsd || Math.round((sess.amount_total || 0) / 100));
        await executeBountyPost({
          target,
          amountUsd,
          posterName: buyer,
          mode: 'stripe',
          stripeSessionId: sess.id
        });
      } else {
        const itemId = kind === 'swarm_pass' ? 'swarm_pass' : String(meta.itemId || '');
        const item = getItemById(itemId);
        if (item) {
          const connectedSock = meta.socketId ? io.sockets.sockets.get(String(meta.socketId)) : null;
          await executeShopPurchase({
            item,
            target,
            buyer,
            refHandle: meta.refHandle || null,
            mode: 'stripe',
            stripeSessionId: sess.id,
            socket: connectedSock || null,
            sessionId: meta.sessionId ? String(meta.sessionId) : null
          });
        }
      }
    }
    return res.json({ received: true });
  } catch (err) {
    console.error('[Stripe Webhook] fulfillment error:', err);
    return res.status(500).json({ ok: false, reason: 'Webhook fulfillment failed.' });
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
      }),
      signal: AbortSignal.timeout(10_000)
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
      },
      signal: AbortSignal.timeout(10_000)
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
app.get('/health', (req, res) => {
  const { crownFactionId } = computeCrownAndUnderdogs();
  res.json({
    ok: true,
    map: sim.map.id,
    pacing: CONFIG.PACING,
    day: getCampaignDay(),
    frontierStage: sim.frontierStage,
    players: store.state.players.length,
    liveStreamers: store.state.players.filter((p) => p.role === 'streamer' && (p.presence === 'live' || p.is_bot)).length,
    crownFactionId
  });
});

app.get('/shop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shop.html')));
app.get('/overlay/:handle', (req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/irl/:handle', (req, res) => res.sendFile(path.join(__dirname, 'public', 'irl.html')));
app.get('/timelapse', (req, res) => res.sendFile(path.join(__dirname, 'public', 'timelapse.html')));

app.get('/api/maps', (req, res) => {
  res.json({ active: sim.map.id, presets: listMapPresets() });
});

app.get('/api/timelapse', async (req, res, next) => {
  try {
    const maxFrames = Number(req.query.maxFrames) || 600;
    const range = String(req.query.range || 'all');
    const frames = await timelapse.readSnapshots({ maxFrames, range });
    res.json({
      mapName: sim.map.name,
      W: sim.W,
      H: sim.H,
      land: Array.from(sim.land),
      terrain: Array.from(sim.terrain),
      frames
    });
  } catch (err) {
    next(err);
  }
});

// Universal webhook for external chat bridges (YouTube, TikTok, Facebook, Instagram, Trovo, custom bots)
app.post('/api/chat-ingest', (req, res) => {
  const now = Date.now();
  const ip =
    (typeof req.headers['x-forwarded-for'] === 'string' && req.headers['x-forwarded-for'].split(',')[0].trim()) ||
    req.ip ||
    'unknown';
  let bucket = chatIngestRate.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 10_000 };
    chatIngestRate.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > 60) {
    return res.status(429).json({ ok: false, reason: 'Rate limit exceeded (max 60 req/10s)' });
  }

  const secret = process.env.CHAT_INGEST_SECRET;
  if (!secret) {
    if (isProd) {
      return res.status(503).json({ ok: false, reason: 'Chat ingest secret not configured' });
    }
  } else {
    const provided = String(req.headers['x-netwar-secret'] ?? '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(secret, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, reason: 'Invalid secret' });
    }
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { handle, platform = 'external', userId, username = 'Viewer', text = '' } = body;
  const player = store.state.players.find(
    (p) => p.handle.toLowerCase() === String(handle ?? '').toLowerCase()
  );
  if (!player) return res.status(404).json({ ok: false, reason: 'Streamer not found' });

  const result = chatFuel.ingestMessage(player.id, {
    platform: sanitizeText(platform, 16) || 'external',
    userId: userId != null ? String(userId).slice(0, 64) : undefined,
    username: sanitizeText(username, 24) || 'Viewer',
    text: sanitizeText(text, 120)
  });
  res.json({ ok: true, ...result });
});

// --- Stripe Checkout Creation (Shop Drops, Hit Contract Bounties & Season 1 Swarm Pass) ---
app.post('/api/checkout/create', async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({
      ok: false,
      reason: 'Stripe Checkout is not configured (Beta Credits mode is active).'
    });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const kind = String(body.kind || 'shop');
  const buyer =
    sanitizeText(body.buyerName || req.session?.kickUser?.username || '', 24) || 'AnonViewer';
  const cleanRef = sanitizeText(body.refHandle || '', 24) || '';
  const socketId = body.socketId ? String(body.socketId).slice(0, 64) : '';
  const sessionId = req.sessionID ? String(req.sessionID).slice(0, 128) : '';

  const rawReturn = typeof body.returnPath === 'string' ? body.returnPath.trim() : '/shop';
  const safeReturn =
    rawReturn.startsWith('/') && !rawReturn.startsWith('//') && !rawReturn.includes('..')
      ? rawReturn.split('?')[0]
      : '/shop';
  const origin = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

  let title = '';
  let description = '';
  let amountCents = 0;
  let metadata = {};

  if (kind === 'bounty') {
    const tier = Number(body.amountUsd ?? body.amount);
    if (!BOUNTY_TIERS.includes(tier)) {
      return res.status(400).json({
        ok: false,
        reason: `Invalid bounty tier. Choose $${BOUNTY_TIERS.join(', $')}.`
      });
    }
    const targetHandle = String(body.targetHandle || '');
    const target = store.state.players.find(
      (pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase() && pl.role === 'streamer'
    );
    if (!target || !store.state.factions[target.faction_id]) {
      return res.status(400).json({ ok: false, reason: 'Target streamer not found.' });
    }
    amountCents = Math.round(tier * 100);
    title = `Netwar Hit Contract: $${tier} Bounty on ${target.handle}`;
    description = `70% to flag hunter, 15% Season Prize Pool, 15% Platform`;
    metadata = {
      kind: 'bounty',
      targetHandle: target.handle,
      targetPlayerId: String(target.id),
      amountUsd: String(tier),
      buyerName: buyer
    };
  } else if (kind === 'shop' || kind === 'swarm_pass') {
    const resolvedItemId = kind === 'swarm_pass' ? 'swarm_pass' : String(body.itemId || '');
    const item = getItemById(resolvedItemId);
    if (!item) {
      return res.status(400).json({ ok: false, reason: 'Invalid shop item.' });
    }
    const targetHandle = String(body.targetHandle || '');
    const target = targetHandle
      ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
      : null;

    const validation = validateShopPurchase({ item, target });
    if (!validation.ok) {
      return res.status(400).json({
        ok: false,
        reason: validation.reason,
        cooldownUntil: validation.cooldownUntil
      });
    }

    amountCents = Math.round(item.price * 100);
    title =
      item.effect.type === 'swarm_pass'
        ? `Netwar ${item.name}`
        : `Netwar Drop: ${item.name} → ${target.handle}`;
    description = item.desc;
    metadata = {
      kind: item.effect.type === 'swarm_pass' ? 'swarm_pass' : 'shop',
      itemId: item.id,
      targetHandle: target?.handle || '',
      targetPlayerId: target ? String(target.id) : '',
      buyerName: buyer,
      refHandle: cleanRef,
      socketId,
      sessionId
    };
  } else {
    return res.status(400).json({ ok: false, reason: 'Unsupported checkout kind.' });
  }

  const successUrl = `${origin}${safeReturn}?checkout=success&kind=${encodeURIComponent(metadata.kind)}&item=${encodeURIComponent(metadata.itemId || '')}`;
  const cancelUrl = `${origin}${safeReturn}?checkout=cancel`;

  const created = await createStripeCheckoutSession({
    title,
    description,
    amountCents,
    successUrl,
    cancelUrl,
    metadata
  });
  if (!created.ok) {
    return res.status(502).json({ ok: false, reason: created.reason });
  }
  return res.json({ ok: true, id: created.id, url: created.url });
});

// --- Admin Streamer Payouts CSV Export ---
app.get('/api/admin/payouts.csv', (req, res) => {
  if (!isHttpAdmin(req)) {
    return res.status(403).json({ ok: false, reason: 'Admin only.' });
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="netwar-payouts.csv"');
  return res.send(store.buildPayoutsCsv());
});

// Final Express error handler
app.use((err, req, res, _next) => {
  console.error('[Express]', err?.message || err);
  if (res.headersSent) return;
  const status = Number(err?.status || err?.statusCode) || 500;
  res.status(status).json({
    ok: false,
    reason: status === 413 ? 'Payload too large' : 'Internal server error'
  });
});

// --- Simulation Tick Loop (2.5 Hz) ---
function startSimulationLoop() {
  setInterval(() => {
    const now = Date.now();
    chatFuel.decayHype(now);

    const { crownFactionId, underdogGooMults, underdogScoreMults } = computeCrownAndUnderdogs();
    const day = getCampaignDay(now);
    const act = getCampaignAct(day);

    if (!paused) {
      // Auto-rest idle streamers (every 10 ticks = 4s) & prevent offline flag hoarding
      if (tickCount % 10 === 0) {
        let presenceChanged = false;
        for (const p of store.state.players) {
          if (p.role !== 'streamer' || p.is_bot) continue;
          if (
            p.presence === 'live' &&
            p.manualPresence !== 'live' &&
            now > (p.liveUntil || 0) &&
            !combat.getActiveClashForPlayer(p.id)
          ) {
            p.presence = 'resting';
            p.targetX = null;
            p.targetY = null;
            presenceChanged = true;
            if (returnStolenFlagsOnRest(p)) {
              io.emit('toast', `🌙 ${p.handle} went Offline — unbanked stolen flags returned to their owners.`);
            }
          }
        }
        if (presenceChanged) broadcastWorldMeta();
      }

      // Check Frontier expansion every 50 ticks (~20s)
      if (tickCount > 0 && tickCount % 50 === 0) {
        if (evaluateFrontierExpansion(true)) broadcastWorldMeta();
      }

      const { zone, phaseChanged } = safezone.step(now);
      if (phaseChanged) {
        const msg =
          zone.phase === 'CLOSING'
            ? `⚠️ Hotzone over ${zone.hubName} is CLOSING — move in!`
            : zone.phase === 'SHOWDOWN'
              ? `🔥 SHOWDOWN over ${zone.hubName}! Shield dropped — 1.5x Goo & War Score inside!`
              : `🛡️ Sanctuary opened over ${zone.hubName}! (Bank stolen flags here)`;
        io.emit('toast', { message: msg, x: zone.x, y: zone.y, zoom: 5.4, sfx: 'safezone' });
        if (zone.phase === 'SHOWDOWN') {
          io.emit('mapEffect', { type: 'showdown', x: zone.x, y: zone.y, radius: zone.radius });
        }
      }

      const arePactAllies = (fa, fb) => diplomacy.arePactAllies(fa, fb, now);
      diplomacy.prunePacts(now);
      ew.step(now);

      stepMovement(
        sim,
        store.state,
        zone,
        (p) => {
          store.updatePlayerPos(p.id, Number(p.x.toFixed(4)), Number(p.y.toFixed(4))).catch(() => {});
        },
        { arePactAllies }
      );

      // Rebuild Resting Home Shields BEFORE troopers step so shields are never 1 tick stale
      sim.rebuildHomeShields(store.state);

      troopers.step(tickCount, now, {
        structures: store.state.structures,
        arePactAllies,
        onDespawn: (sockId) => {
          io.sockets.sockets.get(sockId)?.emit('trooperLeft', { reason: 'Idle timeout (3 min) — click Join Swarm to jump back in!' });
        }
      });

      crates.step(store.state, {
        now,
        onSpawn: (crate) => {
          const msg = `📦 CARE PACKAGE DROPPED! Secure the zone around it (75% turf, no conflict) to claim +$${crate.credits} & Turbo!`;
          io.emit('toast', { message: msg, x: crate.x, y: crate.y, zoom: 5.8, sfx: 'safezone' });
          io.emit('mapEffect', { type: 'rebel_drop', x: crate.x, y: crate.y, radius: 6, color: '#fbbf24' });
        },
        onBlocked: (crate, player, info) => {
          const key = `${player.id}:${crate.id}`;
          if (now - (crateBlockedNoticeAt.get(key) || 0) < 6000) return;
          crateBlockedNoticeAt.set(key, now);
          const msg =
            info.reason === 'rival_nearby'
              ? `⚔️ Crate contested! Drive rival streamers out of the drop zone to claim!`
              : info.reason === 'enemy_goo'
                ? `⚔️ Crate in conflict! Clear enemy goo around the drop zone to claim!`
                : `🌊 Hold more turf around the Crate to claim (${info.controlPct}% / ${info.neededPct}% owned)!`;
          for (const [sockId, pId] of onlinePlayers.entries()) {
            if (pId === player.id) {
              io.sockets.sockets.get(sockId)?.emit('toast', msg);
            }
          }
        },
        onClaim: async (crate, claimer) => {
          const fac = store.state.factions[claimer.faction_id];
          const pts = Math.round(crate.score * act.mult);
          await store.addWarScore(claimer.faction_id, pts, crate.credits);
          sim.applySurge(crate.x, crate.y, claimer.faction_id, 5, 11);
          applySpeedModifier(claimer, 2.0, 25_000, { cleanseEmp: true });
          const msg = `📦 ${claimer.handle} (${fac?.name || 'Faction'}) CLAIMED the Care Package! (+$${crate.credits} Chest, Goo Surge & Turbo!)`;
          await store.logEvent('CRATE', msg);
          io.emit('toast', { message: msg, x: crate.x, y: crate.y, zoom: 6.2, sfx: 'flag' });
          io.emit('mapEffect', { type: 'boost', x: crate.x, y: crate.y, radius: 7, color: fac?.color || '#fbbf24' });
          io.emit('overlayAlert', {
            kind: 'flag',
            targetHandle: claimer.handle,
            factionId: claimer.faction_id,
            message: msg,
            color: '#fbbf24'
          });
          broadcastWorldMeta();
        }
      });

      combat.step(sim, store.state, safezone, {
        crownFactionId,
        troopers,
        arePactAllies,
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
            const basePts = CONFIG.CLASH_WIN_SCORE * (ev.beatCrown ? CONFIG.CROWN_BOUNTY_MULT : 1);
            const scoreAward = Math.round(basePts * act.mult);
            const bountyCredits = ev.beatCrown ? 75 : 0;
            store.addWarScore(ev.winnerFactionId, scoreAward, bountyCredits).catch(() => {});
            store.logEvent('CLASH', `${ev.message} (+${scoreAward} War Score)`).catch(() => {});
            io.emit('overlayAlert', {
              kind: 'flag',
              targetHandle: ev.winnerHandle,
              factionId: ev.winnerFactionId,
              message: `${ev.message} (+${scoreAward} PTS)`,
              color: '#fbbf24'
            });
            if (ev.loserFactionId != null) {
              const hijackMins = Math.round((CONFIG.FLAG_HIJACK_MS || 600_000) / 60_000);
              io.emit('overlayAlert', {
                kind: 'sabotage',
                targetHandle: ev.loserHandle,
                factionId: ev.loserFactionId,
                message: `🚩 FLAG STOLEN! ${ev.winnerHandle || 'Rival'} defeated ${ev.loserHandle || 'ally'} & hijacked their goo for ${hijackMins}m!`,
                color: '#ff2a6d'
              });
            }
            // Auto-claim any active Hit Contract Bounties on the defeated flag holder!
            if ((ev.stolenFlags?.length || ev.stolenList?.length) && ev.loserId != null && ev.winnerId != null) {
              const winnerPlayer = store.state.players.find((pl) => pl.id === ev.winnerId);
              if (winnerPlayer) {
                store
                  .claimBountiesForTarget(ev.loserId, winnerPlayer)
                  .then((res) => {
                    if (res && res.claimedCount > 0) {
                      const payoutStr = (res.totalHunterCents / 100).toFixed(2);
                      const bMsg = `💰 BOUNTY CLAIMED! ${winnerPlayer.handle} collected $${payoutStr} for taking ${ev.loserHandle}'s flag!`;
                      store.logEvent('BOUNTY_CLAIM', bMsg).catch(() => {});
                      io.emit('toast', { message: bMsg, x: ev.x, y: ev.y, zoom: 6.4, sfx: 'flag' });
                      io.emit('overlayAlert', {
                        kind: 'bounty',
                        targetHandle: winnerPlayer.handle,
                        factionId: winnerPlayer.faction_id,
                        message: bMsg,
                        color: '#fbbf24'
                      });
                      broadcastWorldMeta();
                    }
                  })
                  .catch((err) => console.error('claimBountiesForTarget error:', err.message));
              }
            }
            recordEventTimelapse('CLASH', ev.message);
            broadcastWorldMeta();
          }
        },
        onBankFlag: async (player, banked, credits, info = {}) => {
          const scoreAward = Math.round((info.baseScore || CONFIG.FLAG_BANK_SCORE) * act.mult);
          await store.addFlagCaptureStat(player.faction_id, credits, scoreAward);
          const crownTxt = info.crownBonusCount ? ' 👑 CROWN BOUNTY!' : '';
          const msg = `🏆 ${player.handle} BANKED ${banked.length} flag(s) at ${info.bankedAt || 'Sanctuary'}! (+${scoreAward} PTS, +$${credits})${crownTxt}`;
          await store.logEvent('FLAG_BANK', msg);
          io.emit('toast', { message: msg, x: player.x, y: player.y, zoom: 6.2, sfx: 'flag' });
          io.emit('overlayAlert', {
            kind: 'flag',
            targetHandle: player.handle,
            factionId: player.faction_id,
            message: msg,
            color: '#fbbf24'
          });
          recordEventTimelapse('FLAG_BANK', msg);
          broadcastWorldMeta();
        }
      });

      sim.step(store.state, {
        safezone: zone,
        externalMultipliers,
        underdogGooMults,
        arePactAllies,
        onMeshFlip: (structure, newFacId) => {
          store.updateStructureFaction(structure.id, newFacId).catch(() => {});
          const facName = store.state.factions[newFacId]?.name || `Faction #${newFacId}`;
          io.emit('toast', {
            message: `📡 Outpost captured by ${facName}!`,
            x: structure.x,
            y: structure.y,
            zoom: 6.2,
            sfx: 'boost'
          });
        },
        onStructureDestroyed: (s) => {
          store.removeStructureById(s.id).catch(() => {});
          if (s.type !== 'shield_dome') {
            io.emit('mapEffect', { type: 'blast', x: s.x, y: s.y, radius: 4 });
            io.emit('toast', {
              message: `💥 ${s.type.toUpperCase()} overrun & destroyed!`,
              x: s.x,
              y: s.y,
              zoom: 6.2,
              sfx: 'boom'
            });
          }
          broadcastWorldMeta();
        },
        onHubFlip: (hub, prevOwner, newOwner) => {
          const fac = store.state.factions[newOwner];
          if (!fac) return;
          let bonusTxt = '';
          if (prevOwner && prevOwner === crownFactionId) {
            const cd = hubBountyCooldowns.get(hub.id) || 0;
            if (now >= cd) {
              hubBountyCooldowns.set(hub.id, now + 30 * 60_000);
              const pts = Math.round(40 * act.mult);
              store.addWarScore(newOwner, pts, 60).catch(() => {});
              bonusTxt = ` 👑 (+${pts} PTS, +$60 Bounty)`;
            }
          }
          const msg = `🏙️ ${fac.name} captured ${hub.name}!${bonusTxt}`;
          store.logEvent('HUB', msg).catch(() => {});
          io.emit('toast', { message: msg, x: hub.x, y: hub.y, zoom: 5.8, sfx: 'flag' });
          recordEventTimelapse('HUB', msg);
        }
      });

      // Every 25 ticks (10 seconds): 30-Day War Score & Passive War Chest Accrual
      if (tickCount > 0 && tickCount % 25 === 0) {
        const dtMin = (CONFIG.TICK_MS * 25) / 60_000;
        const counts = sim.getFactionCellCounts();
        const totalPlayable = Math.max(1, sim.playableLandCells);
        const unlockedHubs = sim.getUnlockedHubs();

        for (const fac of Object.values(store.state.factions)) {
          const streamers = store.state.players.filter(
            (p) => p.faction_id === fac.id && p.role === 'streamer' && p.x != null
          );
          const liveCount = streamers.filter((p) => p.presence === 'live' || p.is_bot).length;
          const cells = counts[fac.id] || 0;
          if (cells === 0 && liveCount === 0) continue;

          const share = cells / totalPlayable;
          const ownedHubs = unlockedHubs.filter((h) => h.ownerFactionId === fac.id).length;
          const liveInShowdown =
            zone.phase === 'SHOWDOWN'
              ? streamers.filter((p) => (p.presence === 'live' || p.is_bot) && p.inSafezone).length
              : 0;

          // Active factions earn 1.0x passive score; fully sleeping factions earn 0.35x
          const activityMult = liveCount > 0 ? 1.0 : 0.35;
          const underdogMult = underdogScoreMults[fac.id] || 1.0;

          const turfPts = 10 * Math.sqrt(share) * act.mult * activityMult * underdogMult * dtMin;
          const hubPts = 2.0 * ownedHubs * act.mult * activityMult * dtMin;
          const showdownPts = 12.0 * liveInShowdown * act.mult * dtMin;

          fac.war_score = Number(((fac.war_score || 0) + turfPts + hubPts + showdownPts).toFixed(1));
          fac.domination_score = Number(((fac.domination_score || 0) + showdownPts).toFixed(1));

          // Anti-bankruptcy War Chest trickle while LIVE (+ Showdown bonus)
          if (liveCount > 0) {
            const passiveChest = (5 + ownedHubs * 3 + liveInShowdown * 24) * dtMin;
            fac.war_chest = Math.round((fac.war_chest || 0) + passiveChest);
          }
        }
      }

      // Full 30-day checkpoint flush & periodic memory pruning every 60s (150 ticks)
      if (tickCount > 0 && tickCount % 150 === 0) {
        for (const [k, exp] of targetItemCooldowns.entries()) {
          if (now >= exp) targetItemCooldowns.delete(k);
        }
        for (const [k, exp] of hubBountyCooldowns.entries()) {
          if (now >= exp) hubBountyCooldowns.delete(k);
        }
        for (const [k, ts] of crateBlockedNoticeAt.entries()) {
          if (now - ts >= 60_000) crateBlockedNoticeAt.delete(k);
        }
        for (const [ip, b] of chatIngestRate.entries()) {
          if (now >= b.resetAt) chatIngestRate.delete(ip);
        }
        for (const [ip, ts] of loginIpLastAt.entries()) {
          if (now - ts >= 60_000) loginIpLastAt.delete(ip);
        }
        if (sessionBetaCredits.size > 10_000) {
          let drop = sessionBetaCredits.size - 8_000;
          for (const k of sessionBetaCredits.keys()) {
            sessionBetaCredits.delete(k);
            if (--drop <= 0) break;
          }
        }
        store
          .flushCheckpoint(sim, safezone, diplomacy)
          .catch((err) => console.error('Checkpoint error:', err.message));
      }

      tickCount++;
    }

    const sparse = sim.getSparseTriples();
    const sparseBuf = Buffer.from(sparse.buffer, sparse.byteOffset, sparse.byteLength);
    const counts = sim.getFactionCellCounts();
    const standings = buildStandings(counts, crownFactionId);

    // Win Condition Check:
    // - In `campaign` pacing: 30-Day Season Clock crowns #1 War Score at endsAt!
    // - In `blitz` pacing: fast 60% unlocked-turf knockout for demos/testing!
    if (!paused && !roundEnding) {
      const c = store.state.campaign;
      const endsAt = (c.startedAt || now) + (c.durationDays || 30) * 86_400_000;
      let winner = null;
      let winSummary = '';

      if (CONFIG.PACING === 'campaign' && now >= endsAt && standings.length > 0) {
        winner = store.state.factions[standings[0].id];
        winSummary = `Finished 30-Day Season #1 with ${standings[0].warScore} War Score (${standings[0].turfPct}% turf)!`;
      } else if (CONFIG.PACING === 'blitz' && sparse.length > 0) {
        for (const [fId, cnt] of Object.entries(counts)) {
          const ratio = cnt / Math.max(1, sim.playableLandCells);
          if (ratio >= CONFIG.WIN_THRESHOLD && store.state.factions[fId]) {
            winner = store.state.factions[fId];
            winSummary = `Conquered ${(ratio * 100).toFixed(1)}% of the active frontier!`;
            break;
          }
        }
      }

      if (winner) {
        roundEnding = true;
        store.logEvent('WIN', `👑 VICTORY: ${winner.name} — ${winSummary}`).catch(() => {});
        recordEventTimelapse('WIN', `${winner.name} WON THE SEASON!`);
        io.emit('roundWon', {
          winner,
          summary: winSummary,
          mapName: sim.map.name,
          resetInSec: CONFIG.ROUND_RESET_SEC
        });

        setTimeout(async () => {
          try {
            sim.clearMap();
            clearAllTransientSystems();
            await store.resetRound({ keepPlayers: true, resetCampaign: true });
            sim.setFrontierStage(0);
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
      }
    }

    // Pacing-aware timelapse recording (10s in blitz, 10 min in 30-day campaign)
    if (!paused && tickCount > 0 && tickCount % CONFIG.TIMELAPSE_INTERVAL_TICKS === 0) {
      timelapse.recordSnapshot(store.state, sparse, {
        W: sim.W,
        H: sim.H,
        mapId: sim.map.id,
        day,
        totalDays: store.state.campaign.durationDays,
        frontier: sim.getFrontierPublic(),
        standings
      });
    }

    const baseTick = {
      sparse: sparseBuf,
      structures: store.state.structures,
      hubs: sim.hubs,
      crates: crates.getPublic(),
      jammers: ew.getPublicJammers(),
      safezone: safezone.getPublic(),
      links: combat.links,
      clashes: combat.getPublicClashes(),
      standings,
      campaign: getCampaignSummary(now, crownFactionId)
    };
    const playersById = new Map(store.state.players.map((p) => [p.id, p]));
    const rawStreamers = store.state.players
      .filter((p) => p.role === 'streamer' && p.x != null)
      .map(publicPlayerSummary);

    // Server-authoritative Information Warfare filtering cached ONCE per distinct viewerFacId bucket!
    // Spectators & Admin God Mode (`viewerFacId == null`) see the FULL show (ghostly Dark sleepers, Jammer zones, Ghost Decoys);
    // Deployed faction members NEVER receive undetected Dark enemy sleepers or jammed enemy units!
    const bucketCache = new Map();
    for (const [, sock] of io.sockets.sockets) {
      const viewerFacId = getViewerFactionId(sock, playersById);
      let bucket = bucketCache.get(viewerFacId);
      if (!bucket) {
        const visibleStreamers =
          viewerFacId == null
            ? rawStreamers
            : rawStreamers.filter(
                (s) => !ew.isJammedForViewer(s.x, s.y, s.faction_id, viewerFacId, now)
              );
        const decoys = ew.getDecoysForViewer(viewerFacId);
        const visibleTroopers = troopers.getPublicForViewer(viewerFacId, ew, now);
        bucket = {
          streamers: decoys.length ? [...visibleStreamers, ...decoys] : visibleStreamers,
          troopers: visibleTroopers
        };
        bucketCache.set(viewerFacId, bucket);
      }

      sock.emit('tick', {
        ...baseTick,
        streamers: bucket.streamers,
        troopers: bucket.troopers
      });
    }
  }, CONFIG.TICK_MS);
}

// --- Socket.IO Connection Handlers ---
io.on('connection', (socket) => {
  const kickUser = socket.request.session?.kickUser || null;
  const isAdmin = isSocketAdmin(socket);
  const isOverlaySocket = socket.handshake.query?.role === 'overlay';
  socket.data.adminGodMode = false;
  const lastAction = new Map();

  function rateLimit(key, ms) {
    const now = Date.now();
    if (now - (lastAction.get(key) || 0) < ms) return true;
    lastAction.set(key, now);
    return false;
  }

  function safeOn(eventName, handler) {
    socket.on(eventName, async (payload, ack) => {
      try {
        const p = payload && typeof payload === 'object' ? payload : {};
        await handler(p, typeof ack === 'function' ? ack : null);
      } catch (err) {
        console.error('[Socket]', eventName, err);
      }
    });
  }

  function sendInitPayload(targetSocket) {
    const now = Date.now();
    const { crownFactionId } = computeCrownAndUnderdogs();
    const campaign = getCampaignSummary(now, crownFactionId);
    const viewerFacId = getViewerFactionId(targetSocket);
    const rawPlayers = store.state.players.map(publicPlayerSummary);
    const visiblePlayers = filterPlayersForViewer(rawPlayers, viewerFacId, now);
    const visibleTroopers = troopers.getPublicForViewer(viewerFacId, ew, now);

    targetSocket.emit('init', {
      map: {
        id: sim.map.id,
        name: sim.map.name,
        W: sim.W,
        H: sim.H,
        bounds: sim.map.bounds,
        defaultView: sim.map.defaultView,
        regions: sim.map.regions || [],
        totalLandCells: sim.map.totalLandCells,
        playableLandCells: sim.playableLandCells
      },
      mapPresets: listMapPresets(),
      pacing: CONFIG.PACING,
      pacingPresets: Object.values(PACING_PRESETS).map((p) => ({ id: p.id, name: p.name })),
      campaign,
      frontier: campaign.frontier,
      crownFactionId,
      standings: buildStandings(null, crownFactionId),
      W: sim.W,
      H: sim.H,
      totalLandCells: sim.playableLandCells,
      hubs: sim.hubs,
      crates: crates.getPublic(),
      jammers: ew.getPublicJammers(),
      troopers: visibleTroopers,
      safezone: safezone.getPublic(),
      clashes: combat.getPublicClashes(),
      factions: publicFactionsMap(),
      players: visiblePlayers,
      genealogy: store.state.genealogy,
      recentDrops: store.state.recentDrops,
      structures: store.state.structures,
      items: ITEMS,
      prizePool: store.state.prizePool,
      stripeEnabled: isStripeConfigured(),
      bounties: store.getActiveBounties(),
      bountyTiers: BOUNTY_TIERS,
      bountySplits: BOUNTY_SPLITS,
      revenueSummary: store.getRevenueSummary(),
      hasSwarmPass: socketHasSwarmPass(targetSocket),
      betaCredits: getSessionBetaCredits(targetSocket),
      towerCosts: CONFIG.TOWER_COSTS,
      structureCaps: CONFIG.STRUCTURE_CAPS,
      kickUser,
      kickConfigured: Boolean(process.env.KICK_CLIENT_ID && process.env.KICK_REDIRECT_URI),
      isAdmin: isSocketAdmin(targetSocket),
      adminGodMode: Boolean(targetSocket.data?.adminGodMode),
      paused,
      proposal: diplomacy.getPublicProposal(),
      pacts: diplomacy.getPublicPacts(),
      chatLinks: chatFuel.getStatusSummary()
    });
  }

  // Auto-restore Kick or Guest session BEFORE sendInitPayload (skip for overlay sockets!)
  let restoredPlayer = null;
  if (!isOverlaySocket) {
    if (kickUser) {
      const existing = store.state.players.find((p) => p.kick_id === kickUser.id);
      if (existing) {
        onlinePlayers.set(socket.id, existing.id);
        restoredPlayer = existing;
      }
    } else if (socket.request.session?.guestPlayerId) {
      const existing = store.state.players.find((p) => p.id === socket.request.session.guestPlayerId);
      if (existing) {
        onlinePlayers.set(socket.id, existing.id);
        restoredPlayer = existing;
      }
    }
  }

  sendInitPayload(socket);

  if (restoredPlayer) {
    socket.emit('loggedIn', publicPlayerSummary(restoredPlayer));
    sendPrivateFactionCode(socket, restoredPlayer);
  }

  // --- Admin God Mode (lets Admins bypass fog-of-war to inspect jammed units, dark sleepers & decoys) ---
  safeOn('setAdminGodMode', (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    socket.data.adminGodMode = Boolean(p.enabled);
    socket.emit('adminGodModeState', { enabled: socket.data.adminGodMode });
    broadcastWorldMeta();
  });

  safeOn('login', async (p) => {
    if (rateLimit('login', 1000)) return socket.emit('toast', 'Please wait 1s before trying to log in again.');
    const ip = getSocketIp(socket);
    const now = Date.now();
    if (!isAdmin && now - (loginIpLastAt.get(ip) || 0) < 1000) {
      return socket.emit('toast', 'Too many login attempts — please wait 1s.');
    }
    loginIpLastAt.set(ip, now);

    const { handle, role, factionId, newFactionName, modInviteCode } = p;
    const sessionKick = socket.request.session?.kickUser || null;
    const clean = sanitizeText(handle ?? sessionKick?.username ?? '', 24);
    if (!clean) return;
    if (/^bot_/i.test(clean)) {
      return socket.emit('toast', 'Handles starting with "Bot_" are reserved for AI bots.');
    }

    let player = null;
    if (sessionKick) {
      player = store.state.players.find((pl) => pl.kick_id === sessionKick.id);
    } else if (socket.request.session?.guestPlayerId) {
      player = store.state.players.find((pl) => pl.id === socket.request.session.guestPlayerId);
    }

    if (!player) {
      const handleMatch = store.state.players.find(
        (pl) => pl.handle.toLowerCase() === clean.toLowerCase()
      );
      if (handleMatch) {
        if (sessionKick && !handleMatch.kick_id) {
          await store.updatePlayerKickId(handleMatch.id, sessionKick.id);
          player = handleMatch;
        } else if (isAdmin) {
          player = handleMatch;
        } else {
          return socket.emit('toast', 'Handle already taken — pick another handle or log in with Kick.');
        }
      }
    }

    let isNewRebelDrop = false;
    const campaignDay = getCampaignDay();

    if (!player) {
      let targetFacId =
        factionId === 'auto' || !factionId ? pickBalancedFactionId() : Number(factionId);
      if (!store.state.factions[targetFacId]) targetFacId = pickBalancedFactionId();

      const cleanRole = role === 'mod' ? 'mod' : 'streamer';
      const cleanFacName = sanitizeText(newFactionName ?? '', 24);
      const creatingNewFaction = Boolean(cleanFacName);

      if (cleanRole === 'mod' && !creatingNewFaction && !isAdmin) {
        if (!store.verifyModInviteCode(targetFacId, modInviteCode)) {
          return socket.emit(
            'toast',
            `Invalid Mod Invite Code for ${store.state.factions[targetFacId]?.name}. Ask your faction streamer for the 6-char code!`
          );
        }
      }

      if (creatingNewFaction) {
        if (Object.keys(store.state.factions).length >= 24) {
          return socket.emit('toast', 'Maximum 24 active factions reached for this season.');
        }
        // Day-scaled catch-up War Chest so late-month founders can build Walls & Turrets on Stream 1!
        const starterChest = 250 + Math.min(350, (campaignDay - 1) * 15);
        const newFac = await store.createFaction(
          cleanFacName,
          randomBrightColor(),
          null,
          starterChest
        );
        targetFacId = newFac.id;
        await store.logEvent('FOUND', `FOUNDED: ${clean} created ${newFac.name} (Starter Chest: $${starterChest})`);
      }

      const isLateJoin = campaignDay >= 2 || creatingNewFaction;
      const spawn = cleanRole === 'streamer' ? findPlayableSpawnCell(isLateJoin) : { x: null, y: null };
      const rebelTicks = cleanRole === 'streamer' && isLateJoin ? CONFIG.REBEL_LIVE_TICKS : 0;

      player = await store.createPlayer({
        handle: clean,
        role: cleanRole,
        factionId: targetFacId,
        kickId: sessionKick ? sessionKick.id : null,
        x: spawn.x,
        y: spawn.y,
        presence: 'live',
        rebelLiveTicks: rebelTicks
      });

      if (cleanRole === 'streamer' && spawn.x != null) {
        // Always give new streamers a crisp landing splash; Day 2+ gets full Rebel Drop!
        const splashRadius = isLateJoin ? 5 : 3;
        const splashAmt = isLateJoin ? 12 : 8;
        sim.applySurge(spawn.x, spawn.y, targetFacId, splashRadius, splashAmt, {
          clearEnemyFirst: isLateJoin,
          respectHomeShield: true
        });
        if (isLateJoin) {
          player.rebelShieldUntil = Date.now() + CONFIG.REBEL_SHIELD_MS;
          isNewRebelDrop = true;
        }
      }

      if (sessionKick && cleanRole === 'streamer' && !player.chat_channel) {
        await store.updatePlayerChatLink(player.id, 'kick', sessionKick.username);
      }

      if (!sessionKick && socket.request.session) {
        socket.request.session.guestPlayerId = player.id;
        socket.request.session.save(() => {});
      }
    }

    if (player.role === 'streamer') {
      wakeStreamer(player, 'login');
    }

    // Check if this new streamer pushed us into the next Frontier Stage!
    evaluateFrontierExpansion(true);

    troopers.leave(socket.id);
    onlinePlayers.set(socket.id, player.id);
    socket.emit('loggedIn', publicPlayerSummary(player));
    sendPrivateFactionCode(socket, player);

    if (isNewRebelDrop) {
      const fac = store.state.factions[player.faction_id];
      const msg = `☄️ REBEL DROP! ${player.handle} (${fac?.name}) landed with a 3h Surge & 60m Spawn Shield!`;
      await store.logEvent('REBEL_DROP', msg);
      io.emit('mapEffect', {
        type: 'rebel_drop',
        x: player.x,
        y: player.y,
        radius: 7,
        color: fac?.color || '#fbbf24'
      });
      io.emit('toast', { message: msg, x: player.x, y: player.y, zoom: 5.8, sfx: 'boost' });
      recordEventTimelapse('REBEL_DROP', msg);
    }

    broadcastWorldMeta();
  });

  // --- LIVE / RESTING Presence Toggle ---
  safeOn('setPresence', (p) => {
    const mode = String(p.mode ?? '');
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player || player.role !== 'streamer') return;
    const now = Date.now();
    if (mode === 'resting') {
      if (combat.getActiveClashForPlayer(player.id)) {
        return socket.emit('toast', 'Cannot go Resting during an active Live Clash!');
      }
      if (now < (player.combatLogoutUntil || 0)) {
        const left = Math.ceil((player.combatLogoutUntil - now) / 1000);
        return socket.emit('toast', `Combat timer active — wait ${left}s before going Resting.`);
      }
      player.presence = 'resting';
      player.manualPresence = 'resting';
      player.targetX = null;
      player.targetY = null;
      if (returnStolenFlagsOnRest(player)) {
        io.emit('toast', `🌙 ${player.handle} rested — unbanked stolen flags returned to their owners.`);
      } else {
        socket.emit('toast', '🌙 Camp fortified (RESTING). Your flag & core camp are safe while offline.');
      }
    } else {
      player.manualPresence = null;
      wakeStreamer(player, 'manual', now);
    }
    broadcastWorldMeta();
  });

  // --- Map Actions (Move, 3 Simplified Mod Structures, Erase) ---
  safeOn('mapAction', async (p) => {
    if (rateLimit('mapAction', 220)) return;
    const { tool, x, y, x2, y2, lat, lng, lat2, lng2, adminMode, adminFactionId } = p;
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return;

    let gx = Number(x);
    let gy = Number(y);
    let fx = gx;
    let fy = gy;
    if (lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
      const mapped = sim.map.latLngToGrid(Number(lat), Number(lng), 1);
      if (!mapped.inBounds) return;
      gx = mapped.x;
      gy = mapped.y;
      const mappedFloat =
        typeof sim.map.latLngToGridFloat === 'function'
          ? sim.map.latLngToGridFloat(Number(lat), Number(lng), 0)
          : mapped;
      fx = mappedFloat.x;
      fy = mappedFloat.y;
    }

    if (!Number.isFinite(gx) || !Number.isFinite(gy)) return;
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
    if (gx < 1 || gx >= sim.W - 1 || gy < 1 || gy >= sim.H - 1) return;

    const cellX = Math.round(gx);
    const cellY = Math.round(gy);
    if (!sim.playable[cellY * sim.W + cellX]) {
      const snapped = sim.snapToPlayableLand(cellX, cellY);
      if (Math.hypot(snapped.x - cellX, snapped.y - cellY) > 4) {
        return socket.emit('toast', 'That area is still locked behind the Stormwall Frontier!');
      }
      gx = snapped.x;
      gy = snapped.y;
      fx = snapped.x;
      fy = snapped.y;
    } else {
      gx = cellX;
      gy = cellY;
    }

    const useAdmin = Boolean(adminMode && isSocketAdmin(socket));
    const targetFactionId = useAdmin ? Number(adminFactionId) : player.faction_id;
    const fac = store.state.factions[targetFactionId];
    if (!fac) return;

    const cleanTool = String(tool ?? '');
    const normalizedTool = normalizeStructureType(cleanTool);

    if (cleanTool === 'moveStreamer') {
      if (player.role !== 'streamer' && !useAdmin) return;
      wakeStreamer(player, 'move');
      if (player.x == null || player.y == null) {
        await store.updatePlayerPos(player.id, fx, fy);
      } else {
        setWaypoint(sim, player, fx, fy);
      }
      broadcastWorldMeta();
    } else if (cleanTool === 'spawnBotStreamer' && useAdmin) {
      const botName = `Bot_${Date.now().toString().slice(-4)}_${demoSeq++}`;
      await store.createPlayer({
        handle: botName,
        role: 'streamer',
        factionId: targetFactionId,
        x: gx,
        y: gy,
        isBot: true,
        presence: 'live'
      });
      evaluateFrontierExpansion(true);
      broadcastWorldMeta();
    } else if (normalizedTool === 'wall') {
      if (player.role !== 'mod' && !useAdmin) return;
      let gx2 = null;
      let gy2 = null;
      if (lat2 != null && lng2 != null && Number.isFinite(Number(lat2)) && Number.isFinite(Number(lng2))) {
        const mapped2 = sim.map.latLngToGrid(Number(lat2), Number(lng2), 1);
        gx2 = mapped2.x;
        gy2 = mapped2.y;
      } else if (x2 != null || y2 != null) {
        const nx2 = Number(x2);
        const ny2 = Number(y2);
        if (!Number.isFinite(nx2) || !Number.isFinite(ny2)) return;
        gx2 = nx2;
        gy2 = ny2;
      } else {
        gx2 = Math.min(sim.W - 2, gx + 2);
        gy2 = gy;
      }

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
        const existingWalls = store.state.structures.filter(
          (s) => s.factionId === targetFactionId && s.type === 'wall'
        ).length;
        if (existingWalls >= CONFIG.STRUCTURE_CAPS.wall) {
          return socket.emit('toast', `Wall cap reached (${CONFIG.STRUCTURE_CAPS.wall}). Erase an old wall first!`);
        }
        if (sim.getHostileOozeAt(gx, gy, targetFactionId) > 2.5) {
          return socket.emit('toast', 'Cannot build Walls inside deep enemy goo!');
        }
        const nearHub = sim.hubs.some((h) => Math.hypot(h.x - gx, h.y - gy) <= 3);
        if (nearHub) {
          return socket.emit('toast', 'Cannot build Walls directly on top of a City Hub!');
        }
        const cost = CONFIG.TOWER_COSTS.wall;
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
    } else if (normalizedTool === 'jammer') {
      if (player.role !== 'mod' && !useAdmin) return;
      const cost = CONFIG.TOWER_COSTS.jammer || 45;
      if (!useAdmin && fac.war_chest < cost) {
        return socket.emit('toast', `Need $${cost} in War Chest to deploy Signal Jammer (have $${fac.war_chest})`);
      }
      const res = ew.deployJammer({ x: gx, y: gy, factionId: targetFactionId, ownerPlayerId: player.id });
      if (!res.ok) return socket.emit('toast', res.reason);
      if (!useAdmin) await store.updateWarChest(targetFactionId, fac.war_chest - cost);
      io.emit('toast', {
        message: `📡 ELECTRONIC FOG! ${fac.name} deployed a 90s Signal Jammer!`,
        x: gx,
        y: gy,
        zoom: 5.8,
        sfx: 'safezone'
      });
      io.emit('mapEffect', { type: 'boost', x: gx, y: gy, radius: 10, color: '#a855f7' });
      broadcastWorldMeta();
    } else if (normalizedTool === 'decoy') {
      if (player.role !== 'mod' && !useAdmin) return;
      const cost = CONFIG.TOWER_COSTS.decoy || 25;
      if (!useAdmin && fac.war_chest < cost) {
        return socket.emit('toast', `Need $${cost} in War Chest to deploy Ghost Decoy (have $${fac.war_chest})`);
      }
      const facStreamers = store.state.players.filter(
        (pl) => pl.role === 'streamer' && pl.faction_id === targetFactionId
      );
      const spoofHandle = facStreamers.length
        ? facStreamers[Math.floor(Math.random() * facStreamers.length)].handle
        : `Ghost_${fac.name.split(' ')[0]}`;
      const res = ew.deployDecoy({
        x: gx,
        y: gy,
        factionId: targetFactionId,
        ownerPlayerId: player.id,
        handle: spoofHandle
      });
      if (!res.ok) return socket.emit('toast', res.reason);
      if (!useAdmin) await store.updateWarChest(targetFactionId, fac.war_chest - cost);
      socket.emit('toast', `👻 Ghost Decoy "${spoofHandle}" deployed for 75s — enemy radar baited!`);
      broadcastWorldMeta();
    } else if (CONFIG.TOWER_COSTS[normalizedTool]) {
      if (player.role !== 'mod' && !useAdmin) return;
      if (!useAdmin) {
        const cap = CONFIG.STRUCTURE_CAPS[normalizedTool] || 10;
        const existing = store.state.structures.filter(
          (s) => s.factionId === targetFactionId && s.type === normalizedTool
        ).length;
        if (existing >= cap) {
          return socket.emit('toast', `${normalizedTool} cap reached (${cap}). Erase one first!`);
        }
        const cost = CONFIG.TOWER_COSTS[normalizedTool];
        if (fac.war_chest < cost) {
          return socket.emit(
            'toast',
            `Need $${cost} in War Chest to build ${normalizedTool} (have $${fac.war_chest})`
          );
        }
        await store.updateWarChest(targetFactionId, fac.war_chest - cost);
      }
      await store.addStructure({
        type: normalizedTool,
        x: gx,
        y: gy,
        factionId: targetFactionId,
        ownerPlayerId: player.id
      });
      broadcastWorldMeta();
    } else if (cleanTool === 'surge') {
      if (!useAdmin) return socket.emit('toast', 'Use the Viewer Shop for Goo Surges.');
      sim.applySurge(gx, gy, targetFactionId, 5, 11);
    } else if (cleanTool === 'erase') {
      if (player.role !== 'mod' && !useAdmin) return;
      await store.removeStructuresNear(gx, gy, 4, useAdmin ? null : player.faction_id);
      if (useAdmin) {
        for (const pl of store.state.players) {
          if (pl.x != null && Math.hypot(pl.x - gx, pl.y - gy) <= 3 && pl.id !== player.id) {
            pl.targetX = null;
            pl.targetY = null;
            await store.updatePlayerPos(pl.id, null, null);
          }
        }
      }
      broadcastWorldMeta();
    }
  });

  // --- Live IRL GPS (ON/OFF toggle + slow-march catch-up, never teleports!) ---
  safeOn('irlLocation', (p) => {
    if (rateLimit('irlLocation', 1000)) return;
    const handle = String(p.handle ?? '');
    const player = store.state.players.find(
      (pl) => pl.handle.toLowerCase() === handle.toLowerCase() && pl.role === 'streamer'
    );
    if (!player) return socket.emit('irlAck', { ok: false, reason: 'Deploy this streamer handle on the map first.' });
    if (!isIrlAuthorized(socket, player, p.token)) {
      return socket.emit('irlAck', { ok: false, reason: 'Unauthorized IRL GPS update.' });
    }
    wakeStreamer(player, 'irl');
    const res = updateIrlGps(sim, player, {
      lat: Number(p.lat),
      lng: Number(p.lng),
      hybridAvatar: Boolean(p.hybridAvatar)
    });
    if (!res) return socket.emit('irlAck', { ok: false, reason: 'Invalid GPS coordinates.' });
    socket.emit('irlAck', { ok: true, ...res });
    broadcastWorldMeta();
  });

  safeOn('disableIrl', (p) => {
    const me = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    const handle = String(p.handle ?? '');
    const target =
      (handle
        ? store.state.players.find((pl) => pl.handle.toLowerCase() === handle.toLowerCase() && pl.role === 'streamer')
        : null) || me;
    if (!target) return;
    if (!isIrlAuthorized(socket, target, p.token)) {
      return socket.emit('toast', 'Unauthorized IRL GPS toggle.');
    }
    disableIrlGps(target);
    socket.emit('toast', '📡 GPS OFF — piloting virtually (turn back on anytime to march to your GPS).');
    broadcastWorldMeta();
  });

  // --- Live Chat Connection & Test Chat Swarm ---
  safeOn('connectChat', async (p) => {
    const me = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const targetHandle = String(p.targetHandle ?? '');
    const target =
      (useAdmin && targetHandle
        ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;

    if (!target || target.role !== 'streamer') {
      return socket.emit('toast', 'Select or deploy as a streamer node to link chat.');
    }

    const platform = String(p.platform ?? '').trim().toLowerCase();
    const channel = String(p.channel ?? '').trim();
    const res = chatFuel.connectChannel(target.id, platform, channel, (status) => {
      socket.emit('toast', status.info);
      broadcastWorldMeta();
    });
    if (!res.ok) return socket.emit('toast', res.reason);
    await store.updatePlayerChatLink(target.id, platform, channel);
    broadcastWorldMeta();
  });

  safeOn('disconnectChat', async (p) => {
    const me = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const targetHandle = String(p.targetHandle ?? '');
    const target =
      (useAdmin && targetHandle
        ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;
    if (!target) return;
    chatFuel.disconnectChannel(target.id);
    await store.updatePlayerChatLink(target.id, null, null);
    broadcastWorldMeta();
  });

  safeOn('toggleChatSwarm', (p) => {
    const me = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    const useAdmin = isSocketAdmin(socket);
    const targetHandle = String(p.targetHandle ?? '');
    const target =
      (targetHandle
        ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
        : null) || me;
    if (!target || target.role !== 'streamer') return socket.emit('toast', 'Pick a streamer node first.');
    if (!useAdmin && target.id !== me?.id) return socket.emit('toast', 'Can only swarm your own node.');

    const active = chatFuel.toggleSwarm(target.id, target.handle, Boolean(p.enable), Number(p.rate) || 4);
    socket.emit('toast', active ? `Chat Swarm ON for ${target.handle}!` : `Chat Swarm OFF for ${target.handle}.`);
    broadcastWorldMeta();
  });

  safeOn('sendTestChat', (p) => {
    if (rateLimit('sendTestChat', 400)) return;
    const targetHandle = String(p.targetHandle ?? '');
    const target = store.state.players.find(
      (pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase() && pl.role === 'streamer'
    );
    if (!target) return;
    // Free web cheer NEVER wakes a RESTING streamer and binds cooldown strictly to socket.id!
    const res = chatFuel.ingestMessage(target.id, {
      platform: 'web',
      userId: `web:${socket.id}`,
      username: sanitizeText(p.username ?? '', 24) || 'WebViewer',
      text: sanitizeText(p.text ?? '', 120) || 'GOO!',
      allowWake: false
    });
    if (!res.accepted && res.reason === 'streamer_resting') {
      socket.emit('toast', `${target.handle} is RESTING (offline) — cheers only boost LIVE streamers.`);
    }
  });

  // --- Diplomacy, On-Stream Betrayal & Admin Controls ---
  safeOn('executeBetrayal', async (p) => {
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return socket.emit('toast', 'Deploy as a streamer first.');
    const useAdmin = Boolean(p.adminMode && isSocketAdmin(socket));
    const cleanFacName = sanitizeText(p.newFactionName ?? '', 24);
    const res = await diplomacy.executeBetrayal(player, cleanFacName, useAdmin);
    if (!res.ok) return socket.emit('toast', res.reason);

    io.emit('toast', {
      message: res.summary,
      x: player.x,
      y: player.y,
      zoom: 6.0,
      sfx: 'vote'
    });
    io.emit('mapEffect', {
      type: 'betrayal',
      x: player.x,
      y: player.y,
      radius: 8,
      color: res.rebelFaction.color
    });
    io.emit('overlayAlert', {
      kind: 'betrayal',
      targetHandle: player.handle,
      factionId: res.oldFaction?.id,
      message: res.summary,
      color: '#f59e0b'
    });
    recordEventTimelapse('BETRAYAL', res.summary);
    broadcastWorldMeta();
  });

  safeOn('donateWarChest', async (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    const facId = p.adminMode && p.adminFactionId ? Number(p.adminFactionId) : player?.faction_id;
    if (!facId || !store.state.factions[facId]) return;
    await store.updateWarChest(facId, store.state.factions[facId].war_chest + 100);
    broadcastWorldMeta();
  });

  safeOn('proposeSplit', async (p) => {
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(p.adminMode && isSocketAdmin(socket));
    if (!useAdmin && player.role !== 'streamer') {
      return socket.emit('toast', 'Only Streamers can call a Faction Split vote.');
    }
    const sourceFacId = useAdmin ? Number(p.adminFactionId) : player.faction_id;
    if (!Array.isArray(p.splinterNames)) {
      return socket.emit('toast', 'Provide splinter faction names as a list.');
    }
    const options = p.splinterNames
      .map((s) => sanitizeText(s, 24))
      .filter((s) => s && s !== '__STAY__');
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

  safeOn('proposeMerge', async (p) => {
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(p.adminMode && isSocketAdmin(socket));
    if (!useAdmin && player.role !== 'streamer') {
      return socket.emit('toast', 'Only Streamers can propose a Faction Merge.');
    }
    const sourceFacId = useAdmin ? Number(p.adminFactionId) : player.faction_id;
    const name = sanitizeText(p.mergedName ?? '', 24);
    const res = await diplomacy.startMerge(
      player,
      sourceFacId,
      Number(p.targetFactionId),
      name,
      useAdmin,
      onlinePlayers,
      broadcastWorldMeta
    );
    if (!res.ok) return socket.emit('toast', res.reason);
    io.emit('toast', {
      message: `🤝 MERGE VOTE CALLED: ${store.state.factions[sourceFacId]?.name || '?'} + ${
        store.state.factions[Number(p.targetFactionId)]?.name || '?'
      } -> "${name}"`,
      x: player.x,
      y: player.y,
      zoom: 5.5,
      sfx: 'vote'
    });
  });

  safeOn('castVote', (p) => {
    const playerId = onlinePlayers.get(socket.id);
    if (playerId && p.choice != null) {
      diplomacy.castVote(playerId, String(p.choice), onlinePlayers, broadcastWorldMeta);
    }
  });

  safeOn('forceResolveProposal', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    diplomacy.resolveProposal(broadcastWorldMeta, true);
  });

  safeOn('setFrontierOverride', (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    store.state.campaign.frontierOverride = p.stage === 'auto' || p.stage == null ? null : Number(p.stage);
    evaluateFrontierExpansion(true);
    broadcastWorldMeta();
    const info = sim.getFrontierPublic();
    io.emit('toast', `Frontier set to ${info.name} (${info.unlockPct}% unlocked).`);
  });

  safeOn('setCampaignDay', (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const targetDay = Math.max(1, Math.min(store.state.campaign.durationDays || 30, Math.floor(Number(p.day) || 1)));
    store.state.campaign.startedAt = Date.now() - (targetDay - 1) * 86_400_000;
    evaluateFrontierExpansion(true);
    store.saveCampaignState().catch(() => {});
    broadcastWorldMeta();
    const act = getCampaignAct(targetDay);
    io.emit('toast', `Season clock set to Day ${targetDay} (${act.name} • ${act.mult}x War Score)`);
  });

  safeOn('switchPacing', (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const applied = applyPacingPreset(String(p.pacingId ?? ''));
    if (!applied) return;
    store.state.campaign.pacing = applied.id;
    store.saveCampaignState().catch(() => {});
    broadcastWorldMeta();
    io.emit('toast', `Warfare pacing switched to: ${applied.name}`);
  });

  safeOn('togglePause', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    paused = !paused;
    io.emit('pauseState', paused);
  });

  safeOn('spawnCrate', () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const crate = crates.spawnCrate(Date.now());
    if (!crate) return socket.emit('toast', 'Already 2 active Care Packages on the map!');
    const msg = `📦 CARE PACKAGE DROPPED! Race there for +$${crate.credits} War Chest, Goo Surge & Turbo!`;
    io.emit('toast', { message: msg, x: crate.x, y: crate.y, zoom: 5.8, sfx: 'safezone' });
    io.emit('mapEffect', { type: 'rebel_drop', x: crate.x, y: crate.y, radius: 6, color: '#fbbf24' });
  });

  // --- Viewer Ground Troopers ("Foot Soldiers / Swarm") ---
  safeOn('joinTrooper', (p) => {
    if (rateLimit('joinTrooper', 1000)) return;
    // Leave streamer/mod online map when switching to Trooper so fog-of-war reflects Trooper faction!
    onlinePlayers.delete(socket.id);

    let targetStreamer = null;
    if (p.targetStreamerId != null) {
      targetStreamer = store.state.players.find(
        (pl) => pl.role === 'streamer' && pl.id === Number(p.targetStreamerId)
      );
    } else if (p.targetStreamerHandle) {
      const h = String(p.targetStreamerHandle).trim().toLowerCase();
      targetStreamer = store.state.players.find(
        (pl) => pl.role === 'streamer' && pl.handle.toLowerCase() === h
      );
    }

    const factionId = targetStreamer ? targetStreamer.faction_id : p.factionId;
    const targetFacId =
      factionId === 'auto' || !factionId || !store.state.factions[Number(factionId)]
        ? pickBalancedFactionId()
        : Number(factionId);
    const ip = isSocketAdmin(socket) ? 'admin' : getSocketIp(socket);

    const cleanHandle =
      sanitizeText(p.handle ?? socket.request.session?.kickUser?.username ?? '', 20) ||
      `Chatter_${socket.id.slice(0, 4)}`;

    let spawnPos = null;
    if (targetStreamer && targetStreamer.x != null && targetStreamer.y != null && sim.isPlayable(targetStreamer.x, targetStreamer.y)) {
      const jx = targetStreamer.x + (Math.random() - 0.5) * 4;
      const jy = targetStreamer.y + (Math.random() - 0.5) * 4;
      spawnPos = sim.isPlayable(jx, jy)
        ? { x: Number(jx.toFixed(4)), y: Number(jy.toFixed(4)) }
        : sim.snapToPlayableLand(targetStreamer.x, targetStreamer.y);
    }

    const res = troopers.enlist({
      socketId: socket.id,
      ip,
      handle: cleanHandle,
      factionId: targetFacId,
      state: store.state,
      spawnPos,
      hasSwarmPass: socketHasSwarmPass(socket)
    });
    if (!res.ok) return socket.emit('toast', res.reason);

    socket.emit('trooperJoined', {
      id: res.trooper.id,
      handle: res.trooper.handle,
      faction_id: res.trooper.faction_id,
      x: res.trooper.x,
      y: res.trooper.y,
      hasSwarmPass: Boolean(res.trooper.hasSwarmPass),
      joinedStreamer: targetStreamer?.handle || null,
      emitIntervalSec: Math.round((CONFIG.TROOPER_EMIT_TICKS * CONFIG.TICK_MS) / 1000),
      gooPerEmit: CONFIG.TROOPER_GOO_AMOUNT
    });
    broadcastWorldMeta();
  });

  safeOn('leaveTrooper', () => {
    if (troopers.leave(socket.id)) {
      socket.emit('trooperLeft', { reason: 'Returned to Spectator Satellite View.' });
      broadcastWorldMeta();
    }
  });

  safeOn('moveTrooper', (p) => {
    if (rateLimit('moveTrooper', 180)) return;
    let fx = Number(p.x);
    let fy = Number(p.y);
    if (p.lat != null && p.lng != null && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))) {
      const mapped =
        typeof sim.map.latLngToGridFloat === 'function'
          ? sim.map.latLngToGridFloat(Number(p.lat), Number(p.lng), 0)
          : sim.map.latLngToGrid(Number(p.lat), Number(p.lng), 1);
      if (!mapped.inBounds) return;
      fx = mapped.x;
      fy = mapped.y;
    }
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
    troopers.setWaypoint(socket.id, fx, fy);
  });

  safeOn('toggleTrooperStealth', (p) => {
    if (rateLimit('toggleTrooperStealth', 500)) return;
    const now = Date.now();
    const res = troopers.toggleStealth(socket.id, Boolean(p.stealth), now, {
      arePactAllies: (fa, fb) => diplomacy.arePactAllies(fa, fb, now)
    });
    if (!res.ok) return socket.emit('toast', res.reason);
    socket.emit('trooperStealthState', {
      stealth: res.stealth,
      ambushed: res.ambushed
    });
    if (res.ambushed) {
      const fac = store.state.factions[res.trooper.faction_id];
      io.emit('mapEffect', {
        type: 'rebel_drop',
        x: res.trooper.x,
        y: res.trooper.y,
        radius: 4,
        color: res.trooper.hasSwarmPass ? '#fbbf24' : fac?.color || '#f97316'
      });
      if (res.trooper.hasSwarmPass) {
        io.emit('toast', {
          message: `⭐ VETERAN SLEEPER AMBUSH! ${res.trooper.handle} went HOT (+${CONFIG.SLEEPER_AMBUSH_GOO} surge)!`,
          x: res.trooper.x,
          y: res.trooper.y,
          zoom: 6.2,
          sfx: 'boost'
        });
      } else {
        socket.emit('toast', `🔥 SLEEPER CELL WENT HOT! +${CONFIG.SLEEPER_AMBUSH_GOO} ambush goo erupted!`);
      }
    } else if (res.stealth) {
      socket.emit('toast', '👻 SLEEPER MODE (DARK): 0 goo, invisible to enemy radar unless spotted by a Beacon/Turret!');
    } else {
      socket.emit('toast', '🔥 HOT MODE: Emitting +1 goo every 4s!');
    }
  });

  safeOn('proposePact', async (p) => {
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return socket.emit('toast', 'Deploy as a streamer first.');
    const useAdmin = Boolean(p.adminMode && isSocketAdmin(socket));
    if (!useAdmin && player.role !== 'streamer') {
      return socket.emit('toast', 'Only Streamers can offer or accept Coalition Pacts.');
    }
    const fromFacId = useAdmin && p.adminFactionId ? Number(p.adminFactionId) : player.faction_id;
    const targetFacId = Number(p.targetFactionId);
    const { crownFactionId } = computeCrownAndUnderdogs();

    const res = diplomacy.proposePact(player, fromFacId, targetFacId, {
      crownFactionId,
      adminMode: useAdmin
    });
    if (!res.ok) return socket.emit('toast', res.reason);

    store.state.campaign.pactsJson = diplomacy.exportPacts();
    await store.saveCampaignState();

    const nameA = store.state.factions[fromFacId]?.name || `#${fromFacId}`;
    const nameB = store.state.factions[targetFacId]?.name || `#${targetFacId}`;
    if (res.activated) {
      const msg = `🤝 COALITION PACT FORMED: ${nameA} + ${nameB} (24h non-aggression & shared passage!)`;
      await store.logEvent('PACT', msg);
      io.emit('toast', { message: msg, sfx: 'vote' });
      io.emit('overlayAlert', { kind: 'buff', factionId: fromFacId, message: msg, color: '#38bdf8' });
      io.emit('overlayAlert', { kind: 'buff', factionId: targetFacId, message: msg, color: '#38bdf8' });
    } else {
      io.emit('toast', `🤝 ${nameA} offered a 24h Coalition Pact to ${nameB}! (${nameB}: open Diplomacy → Pact to accept)`);
    }
    broadcastWorldMeta();
  });

  safeOn('breakPact', async (p) => {
    const player = store.state.players.find((pl) => pl.id === onlinePlayers.get(socket.id));
    if (!player) return;
    const useAdmin = Boolean(p.adminMode && isSocketAdmin(socket));
    if (!useAdmin && player.role !== 'streamer') {
      return socket.emit('toast', 'Only Streamers can break a Coalition Pact.');
    }
    const facId = useAdmin && p.adminFactionId ? Number(p.adminFactionId) : player.faction_id;
    const res = diplomacy.breakPact(facId);
    if (!res.ok) return socket.emit('toast', res.reason);

    store.state.campaign.pactsJson = diplomacy.exportPacts();
    await store.saveCampaignState();

    const nameA = store.state.factions[facId]?.name || `#${facId}`;
    const nameB = store.state.factions[res.otherFacId]?.name || `#${res.otherFacId}`;
    const msg = `💔 PACT BROKEN! ${nameA} backstabbed ${nameB} — borders are HOT!`;
    await store.logEvent('BETRAYAL', msg);
    io.emit('toast', { message: msg, sfx: 'clash' });
    io.emit('overlayAlert', {
      kind: 'betrayal',
      factionId: res.otherFacId,
      message: msg,
      color: '#f59e0b'
    });
    broadcastWorldMeta();
  });

  safeOn('switchMap', async (p) => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    sim.loadMap(String(p.presetId ?? 'us'), 0);
    store.state.campaign.mapId = sim.map.id;
    store.state.campaign.frontierStage = 0;
    store.state.campaign.frontierOverride = null;
    clearAllTransientSystems();
    safezone.spawnNext(Date.now());
    await store.resetRound({ keepPlayers: true, resetCampaign: false });
    for (const pl of store.state.players) {
      if (pl.role === 'streamer' && pl.x != null) {
        const pos = findPlayableSpawnCell();
        await store.updatePlayerPos(pl.id, pos.x, pos.y);
      }
    }
    evaluateFrontierExpansion(false);
    await store.saveCampaignState();
    timelapse.clearSnapshots();
    for (const [, s] of io.sockets.sockets) {
      sendInitPayload(s);
    }
    io.emit('toast', `Switched theater to ${sim.map.name}!`);
  });

  safeOn('clearBots', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    for (const pl of store.state.players) {
      if (pl.is_bot) chatFuel.toggleSwarm(pl.id, pl.handle, false);
    }
    const removed = await store.clearBots();
    const removedTroopers = troopers.clearDemoTroopers();
    combat.reset();
    broadcastWorldMeta();
    io.emit('toast', `Cleared ${removed} bot streamer(s) and ${removedTroopers} demo trooper(s).`);
  });

  safeOn('resetMap', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    for (const pl of store.state.players) {
      if (pl.is_bot) chatFuel.toggleSwarm(pl.id, pl.handle, false);
    }
    const removedBots = await store.clearBots();
    sim.clearMap();
    sim.setFrontierStage(0);
    clearAllTransientSystems();
    await store.resetRound({ keepPlayers: true, resetCampaign: true });
    for (const pl of store.state.players) {
      if (pl.role === 'streamer' && pl.x != null && !sim.isPlayable(pl.x, pl.y)) {
        const pos = findPlayableSpawnCell();
        await store.updatePlayerPos(pl.id, pos.x, pos.y);
      }
    }
    timelapse.clearSnapshots();
    safezone.spawnNext(Date.now());
    broadcastWorldMeta();
    io.emit('toast', `Season reset (cleared ${removedBots} bot(s), all goo, walls, and towers).`);
  });

  safeOn('spawnDemoBattle', async () => {
    if (!isSocketAdmin(socket)) return socket.emit('toast', 'Admin only.');
    const facIds = Object.keys(store.state.factions).map(Number).slice(0, 3);
    if (facIds.length === 0) return;

    const unlockedHubs = sim.getUnlockedHubs();
    const center = unlockedHubs[0] || {
      x: sim.frontierStages[0]?.cx ?? Math.floor(sim.W / 2),
      y: sim.frontierStages[0]?.cy ?? Math.floor(sim.H / 2),
      name: 'Frontier Core'
    };
    const centerPos = sim.snapToPlayableLand(center.x, center.y);
    const now = Date.now();

    let spawnedBots = 0;
    const topFactions = [];

    for (let i = 0; i < facIds.length; i++) {
      const fId = facIds[i];
      const fac = store.state.factions[fId];
      if (!fac) continue;
      topFactions.push(fac);

      const angle = (i * Math.PI * 2) / facIds.length;
      const flankX = centerPos.x + Math.cos(angle) * 10;
      const flankY = centerPos.y + Math.sin(angle) * 10;

      // 2 rival bot streamers per faction with immediate goo pools + chat swarms
      let leadBot = null;
      for (let k = 0; k < 2; k++) {
        const offset = sim.snapToPlayableLand(
          flankX + (k === 0 ? -2 : 2) + (Math.random() - 0.5) * 4,
          flankY + (k === 0 ? -2 : 2) + (Math.random() - 0.5) * 4
        );
        const prefix = sanitizeText(fac.name.split(' ')[0], 10) || `F${fId}`;
        const bot = await store.createPlayer({
          handle: `Bot_${prefix}_${demoSeq++}`,
          role: 'streamer',
          factionId: fId,
          x: offset.x,
          y: offset.y,
          isBot: true,
          presence: 'live'
        });
        if (!leadBot) leadBot = bot;
        sim.applySurge(offset.x, offset.y, fId, 4, 11);
        chatFuel.toggleSwarm(bot.id, bot.handle, true, 3);
        spawnedBots++;
      }

      // 1 fortified Wall + 1 Turret + 1 Beacon per faction around their flank
      const wallMid = sim.snapToPlayableLand(
        centerPos.x + Math.cos(angle) * 6,
        centerPos.y + Math.sin(angle) * 6
      );
      const perpX = -Math.sin(angle) * 3;
      const perpY = Math.cos(angle) * 3;
      const w1 = sim.snapToPlayableLand(wallMid.x - perpX, wallMid.y - perpY);
      const w2 = sim.snapToPlayableLand(wallMid.x + perpX, wallMid.y + perpY);
      await store.addStructure({
        type: 'wall',
        x: w1.x,
        y: w1.y,
        x2: w2.x,
        y2: w2.y,
        factionId: fId,
        ownerPlayerId: leadBot?.id || null
      });

      const turretPos = sim.snapToPlayableLand(
        centerPos.x + Math.cos(angle + 0.25) * 8,
        centerPos.y + Math.sin(angle + 0.25) * 8
      );
      await store.addStructure({
        type: 'turret',
        x: turretPos.x,
        y: turretPos.y,
        factionId: fId,
        ownerPlayerId: leadBot?.id || null
      });

      const beaconPos = sim.snapToPlayableLand(
        centerPos.x + Math.cos(angle - 0.25) * 9,
        centerPos.y + Math.sin(angle - 0.25) * 9
      );
      await store.addStructure({
        type: 'beacon',
        x: beaconPos.x,
        y: beaconPos.y,
        factionId: fId,
        ownerPlayerId: leadBot?.id || null
      });

      // 1 Signal Jammer on faction 0 flank, 1 Ghost Decoy on faction 1 flank
      if (i === 0) {
        ew.deployJammer({ x: flankX, y: flankY, factionId: fId, ownerPlayerId: leadBot?.id || null, now });
      } else if (i === 1) {
        ew.deployDecoy({
          x: flankX,
          y: flankY,
          factionId: fId,
          ownerPlayerId: leadBot?.id || null,
          handle: leadBot?.handle || `Ghost_${fId}`,
          now
        });
      }
    }

    // 1 contested Supply Crate right in the battle center
    crates.spawnCrate(now, centerPos);

    // 9 demo Viewer Troopers (3 per faction, 1 Dark sleeper each)
    const demoTroopers = troopers.spawnDemoTroopers(topFactions, centerPos, sim);

    evaluateFrontierExpansion(true);
    broadcastWorldMeta();
    io.emit(
      'toast',
      `⚡ DEMO BATTLE LIVE near ${center.name}: ${spawnedBots} bots, fortifications, Supply Crate, EW Jammer/Decoy & ${demoTroopers.length} Swarm Troopers!`
    );
  });

  // --- Balanced Viewer Companion Shop + Swarm Pass (Beta Credits or Stripe Checkout) ---
  safeOn('viewerPurchase', async (p, ack) => {
    const itemId = String(p.itemId ?? '');
    const targetHandle = String(p.targetHandle ?? '');
    const respond = (result) => {
      const full = {
        betaCredits: getSessionBetaCredits(socket),
        hasSwarmPass: socketHasSwarmPass(socket),
        ...result
      };
      if (ack) ack(full);
      socket.emit('purchaseResult', full);
    };

    if (rateLimit('viewerPurchase', 1500)) {
      socket.emit('toast', 'Shop cooldown: wait 1.5s.');
      return respond({ ok: false, itemId, targetHandle, reason: 'Shop cooldown: wait 1.5s.' });
    }

    const adminBypass = isSocketAdmin(socket);
    if (isStripeConfigured() && !adminBypass) {
      return respond({
        ok: false,
        useStripe: true,
        itemId,
        targetHandle,
        reason: 'Live Stripe Checkout active — complete purchase via checkout.'
      });
    }

    const item = getItemById(itemId);
    const buyer = sanitizeText(p.buyerName ?? '', 24) || 'AnonViewer';
    const refHandle = sanitizeText(p.refHandle ?? '', 24) || null;
    const target = targetHandle
      ? store.state.players.find((pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase())
      : null;

    const validation = validateShopPurchase({ item, target });
    if (!validation.ok) {
      socket.emit('toast', validation.reason);
      return respond({
        ok: false,
        itemId: item?.id || itemId,
        targetHandle: target?.handle || targetHandle,
        cooldownUntil: validation.cooldownUntil,
        reason: validation.reason
      });
    }

    if (!adminBypass) {
      const curCredits = getSessionBetaCredits(socket);
      if (curCredits < item.price) {
        const reason = `Beta shop budget: $${curCredits} left (need $${item.price}).`;
        socket.emit('toast', reason);
        return respond({ ok: false, itemId: item.id, targetHandle: target?.handle || '', reason });
      }
      setSessionBetaCredits(socket, curCredits - item.price);
    }

    const res = await executeShopPurchase({
      item,
      target,
      buyer,
      refHandle,
      mode: 'beta',
      socket,
      plannedWall: validation.plannedWall
    });

    respond(res);
  });

  // --- Hit Contract Bounties ($25 / $50 / $100) ---
  safeOn('postBounty', async (p, ack) => {
    const targetHandle = String(p.targetHandle ?? '');
    const amountUsd = Number(p.amountUsd ?? p.amount);
    const respond = (result) => {
      const full = {
        betaCredits: getSessionBetaCredits(socket),
        ...result
      };
      if (ack) ack(full);
      socket.emit('bountyResult', full);
    };

    if (rateLimit('postBounty', 1500)) {
      socket.emit('toast', 'Bounty cooldown: wait 1.5s.');
      return respond({ ok: false, reason: 'Bounty cooldown: wait 1.5s.' });
    }

    if (isStripeConfigured()) {
      return respond({
        ok: false,
        useStripe: true,
        reason: 'Live Stripe Checkout active — use checkout button.'
      });
    }

    if (!BOUNTY_TIERS.includes(amountUsd)) {
      const reason = `Invalid bounty tier. Choose $${BOUNTY_TIERS.join(', $')}.`;
      socket.emit('toast', reason);
      return respond({ ok: false, reason });
    }

    const target = store.state.players.find(
      (pl) => pl.handle.toLowerCase() === targetHandle.toLowerCase() && pl.role === 'streamer'
    );
    if (!target || !store.state.factions[target.faction_id]) {
      const reason = 'Target must be a deployed streamer.';
      socket.emit('toast', reason);
      return respond({ ok: false, reason });
    }

    const adminBypass = isSocketAdmin(socket);
    if (!adminBypass) {
      const curCredits = getSessionBetaCredits(socket);
      if (curCredits < amountUsd) {
        const reason = `Beta shop budget: $${curCredits} left (need $${amountUsd}).`;
        socket.emit('toast', reason);
        return respond({ ok: false, reason });
      }
      setSessionBetaCredits(socket, curCredits - amountUsd);
    }

    const posterName =
      sanitizeText(p.posterName ?? p.buyerName ?? socket.request?.session?.kickUser?.username ?? '', 24) ||
      'AnonViewer';

    const res = await executeBountyPost({
      target,
      amountUsd,
      posterName,
      mode: 'beta'
    });
    respond(res);
  });

  socket.on('disconnect', () => {
    try {
      onlinePlayers.delete(socket.id);
      if (troopers.leave(socket.id)) {
        broadcastWorldMeta();
      }
    } catch (err) {
      console.error('[Socket]', 'disconnect', err);
    }
  });
});

async function gracefulShutdown() {
  chatFuel.shutdown();
  activeSessionStore?.close();
  try {
    await store.flushCheckpoint(sim, safezone, diplomacy);
    await store.close();
  } catch (err) {
    console.error('Graceful shutdown error:', err.message);
  }
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

// --- Safe Boot Order: Store -> SessionStore -> Campaign/Map/Pacing -> Frontier -> Pacts -> Validate Coords -> Safezone -> Fluid Snapshot -> Chat Links -> Listen ---
store
  .init()
  .then(async () => {
    activeSessionStore = store.usePostgres ? new PgSessionStore({ pool: store.pool }) : null;
    activeSessionMiddleware = buildSessionMiddleware(activeSessionStore);

    if (DEV_ADMIN_ENABLED) {
      console.warn(
        `[SECURITY WARNING] DEV_ADMIN is ACTIVE (NODE_ENV=${process.env.NODE_ENV || 'development'}). All sockets have admin privileges!`
      );
    }
    if (USING_DEV_SESSION_SECRET) {
      console.warn('[SECURITY WARNING] SESSION_SECRET is not set — using insecure development fallback secret!');
    }

    const camp = store.state.campaign;
    applyPacingPreset(camp.pacing || CONFIG.PACING);
    sim.loadMap(camp.mapId || CONFIG.MAP_PRESET, camp.frontierStage || 0);
    evaluateFrontierExpansion(false);

    if (camp.pactsJson) {
      diplomacy.importPacts(camp.pactsJson);
    }

    // Validate & snap every loaded player's (x, y) onto valid playable frontier coordinates
    for (const p of store.state.players) {
      if (p.role !== 'streamer' || p.x == null || p.y == null) continue;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !sim.isPlayable(p.x, p.y)) {
        const safePos =
          Number.isFinite(p.x) && Number.isFinite(p.y)
            ? sim.snapToPlayableLand(p.x, p.y)
            : findPlayableSpawnCell();
        await store.updatePlayerPos(p.id, safePos.x, safePos.y);
      }
    }

    // Validate & snap every loaded structure's (x, y, x2, y2) onto valid playable frontier coordinates
    for (const s of store.state.structures) {
      const p1Valid = Number.isFinite(s.x) && Number.isFinite(s.y) && sim.isPlayable(s.x, s.y);
      const p2Present = s.x2 != null || s.y2 != null;
      const p2Valid =
        !p2Present || (Number.isFinite(s.x2) && Number.isFinite(s.y2) && sim.isPlayable(s.x2, s.y2));
      if (!p1Valid || !p2Valid) {
        const safe1 =
          Number.isFinite(s.x) && Number.isFinite(s.y)
            ? sim.snapToPlayableLand(s.x, s.y)
            : findPlayableSpawnCell();
        let safeX2 = s.x2;
        let safeY2 = s.y2;
        if (p2Present) {
          const safe2 =
            Number.isFinite(s.x2) && Number.isFinite(s.y2)
              ? sim.snapToPlayableLand(s.x2, s.y2)
              : safe1;
          safeX2 = safe2.x;
          safeY2 = safe2.y;
        }
        await store.updateStructureCoords(s.id, safe1.x, safe1.y, safeX2, safeY2);
      }
    }

    if (camp.safezoneJson) {
      safezone.importState(camp.safezoneJson);
    } else {
      safezone.spawnNext(Date.now());
    }

    const snap = await store.loadSimSnapshot();
    if (snap && sim.importSnapshot(snap)) {
      console.log(`Restored long-term fluid snapshot (${snap.cellCount || (snap.cells?.length || 0) / 3} active goo cells).`);
    }

    // Best-effort auto-reconnect of saved Twitch/Kick chat links on boot (non-fatal)
    for (const p of store.state.players) {
      if (p.role === 'streamer' && p.chat_platform && p.chat_channel) {
        try {
          chatFuel.connectChannel(p.id, p.chat_platform, p.chat_channel);
        } catch (err) {
          console.warn(`[Boot] Could not reconnect chat for ${p.handle}:`, err.message);
        }
      }
    }

    startSimulationLoop();

    server.listen(CONFIG.PORT, () => {
      const frontier = sim.getFrontierPublic();
      console.log(
        `Netwar Ground War (${sim.map.name} | ${CONFIG.PACING} | Day ${getCampaignDay()}/${camp.durationDays} | ${frontier.name}) running at http://localhost:${CONFIG.PORT} [storage: ${
          store.usePostgres ? 'Postgres' : 'Local JSON'
        }]`
      );
    });
  })
  .catch((err) => {
    console.error('Failed to initialize Netwar store:', err);
    process.exit(1);
  });
