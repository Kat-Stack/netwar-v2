import { NetwarMapScene } from './mapScene.js';
import { escapeHtml, safeColor } from './escape.js';
import { sfx } from './sfx.js';

const socket = io();
const $ = (id) => document.getElementById(id);

// --- Capture ?ref= Referral Handle on Boot ---
try {
  const _bootRef = (new URLSearchParams(window.location.search).get('ref') || '')
    .replace(/^@/, '')
    .trim()
    .slice(0, 24);
  if (_bootRef) localStorage.setItem('netwar_ref', _bootRef);
} catch {
  // ignore storage errors in restricted contexts
}

// --- Core Client State ---
let worldFactions = {};
let worldPlayers = [];
let worldStandings = [];
let worldHubs = [];
let worldCrates = [];
let worldJammers = [];
let worldTroopers = [];
let worldBounties = [];
let worldStripeEnabled = false;
let worldRevenueSummary = null;
let worldPacts = { active: [], pending: [] };
let worldGenealogy = [];
let worldRecentDrops = [];
let worldStructures = [];
let worldClashes = [];
let worldSafezone = null;
let worldCounts = {};
let worldMap = { id: 'us', name: 'Continental US', regions: [] };
let worldPacing = 'campaign';
let worldCampaign = {
  day: 1,
  totalDays: 30,
  actName: 'Week 1: The Crucible',
  weekMult: 1.0,
  prizePool: 0,
  frontierOverride: null,
  crownFactionId: null
};
let worldFrontier = { stage: 0, maxStage: 3, name: 'Stage 1', unlockPct: 25, fullMap: false };
let worldPrizePool = 0;
let worldTowerCosts = { wall: 30, turret: 60, beacon: 80 };
let worldStructureCaps = { wall: 14, turret: 8, beacon: 5 };
let currentProposal = null;
let voteMinimized = false;

let me = null;
let myTrooper = null;
let isAdmin = false;
let isPaused = false;
let myModInviteCode = null;
let toastTarget = null;
let wallStart = null;

let selectedTool = 'moveStreamer';
let adminMode = false;
let adminFactionId = null;
let activeClashIdx = 0;
let activeIntelTab = 'roster';
let activeDiploTab = 'betray';
let lastFrontierKey = '';
let lastScoreboardRenderAt = 0;
let pendingConfirmFn = null;
let lastWasdMoveAt = 0;
let povAutoEntered = false;
let povMissingTicks = 0;
let localGpsWatchId = null;

let tickOozeBuf = null;
let tickFacBuf = null;

// Keyed DOM cache for smooth, jank-free scoreboard updates
const scoreboardRowMap = new Map();

// --- Helper Selectors ---
function getActiveFactions() {
  const withMembers = Object.values(worldFactions).filter((f) =>
    worldPlayers.some((p) => p.faction_id === f.id)
  );
  return withMembers.length ? withMembers : Object.values(worldFactions);
}

function getEffectiveFactionId() {
  if (adminMode && adminFactionId && worldFactions[adminFactionId]) return adminFactionId;
  if (me?.faction_id && worldFactions[me.faction_id]) return me.faction_id;
  if (adminFactionId && worldFactions[adminFactionId]) return adminFactionId;
  return Number(Object.keys(worldFactions)[0]) || 1;
}

function formatMoney(n) {
  const val = Math.round(Number(n) || 0);
  return val.toLocaleString();
}

function formatUsd(dollars) {
  const val = Number(dollars) || 0;
  return `$${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function getBountyDollars(b) {
  if (!b) return 0;
  if (b.amount != null && Number.isFinite(Number(b.amount))) return Number(b.amount);
  if (b.amountDollars != null && Number.isFinite(Number(b.amountDollars))) return Number(b.amountDollars);
  if (b.amountCents != null && Number.isFinite(Number(b.amountCents))) return Number(b.amountCents) / 100;
  if (b.amount_cents != null && Number.isFinite(Number(b.amount_cents))) return Number(b.amount_cents) / 100;
  return 0;
}

function getActiveBountiesSorted() {
  return (worldBounties || [])
    .filter((b) => b && (!b.status || b.status === 'active' || b.status === 'open'))
    .slice()
    .sort((a, b) => getBountyDollars(b) - getBountyDollars(a));
}

function readRevDollars(summary, centsKeys, dollarKeys) {
  if (!summary) return 0;
  for (const k of centsKeys) {
    if (summary[k] != null && Number.isFinite(Number(summary[k]))) return Number(summary[k]) / 100;
  }
  for (const k of dollarKeys) {
    if (summary[k] != null && Number.isFinite(Number(summary[k]))) return Number(summary[k]);
  }
  return 0;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

// --- Toast Notification ---
function showToast(payload) {
  const box = $('toast');
  if (!box) return;
  const isObj = payload && typeof payload === 'object';
  const msg = isObj ? payload.message : String(payload || '');
  const hasCoords = isObj && Number.isFinite(payload.x) && Number.isFinite(payload.y);

  if (isObj && payload.sfx) sfx.play(payload.sfx);

  toastTarget = hasCoords ? { x: payload.x, y: payload.y, zoom: payload.zoom || 6.2 } : null;
  box.classList.toggle('clickable', hasCoords);
  box.innerHTML = hasCoords
    ? `<span>${escapeHtml(msg)}</span><span class="toast-jump">📍 Jump</span>`
    : `<span>${escapeHtml(msg)}</span>`;

  box.classList.add('show');
  clearTimeout(box._t);
  box._t = setTimeout(() => {
    box.classList.remove('show', 'clickable');
    toastTarget = null;
  }, hasCoords ? 5500 : 3600);
}

$('toast').onclick = () => {
  if (!toastTarget) return;
  scene.flyToGrid(toastTarget.x, toastTarget.y, toastTarget.zoom);
};

// --- 3D MapLibre Tactical Scene ---
const scene = new NetwarMapScene('map', ({ x, y, lat, lng }) => {
  // Viewer Trooper marching by click!
  if (myTrooper && !me) {
    socket.emit('moveTrooper', { x, y, lat, lng });
    return;
  }

  if (!me) {
    showToast('Spectator Mode — click "🪖 Join Swarm" to WASD on the ground, or click any streamer for Ground POV!');
    return;
  }

  // 2-click Wall Segment Builder
  if (selectedTool === 'wall') {
    if (!wallStart) {
      wallStart = { x, y, lat, lng };
      scene.setWallPreview(wallStart);
      updateWallHint();
      showToast('🧱 Point A set — click point B to complete barrier wall!');
      return;
    }
    socket.emit('mapAction', {
      tool: 'wall',
      x: wallStart.x,
      y: wallStart.y,
      lat: wallStart.lat,
      lng: wallStart.lng,
      x2: x,
      y2: y,
      lat2: lat,
      lng2: lng,
      adminMode,
      adminFactionId: getEffectiveFactionId()
    });
    wallStart = null;
    scene.setWallPreview(null);
    updateWallHint();
    return;
  }

  socket.emit('mapAction', {
    tool: selectedTool,
    x,
    y,
    lat,
    lng,
    adminMode,
    adminFactionId: getEffectiveFactionId()
  });
});

// --- First-Person Ground View (Players) vs Bird's-Eye Map (Spectators) ---
const COMPASS_LABELS = [
  { deg: 0, text: 'N', cardinal: true },
  { deg: 45, text: 'NE', cardinal: false },
  { deg: 90, text: 'E', cardinal: true },
  { deg: 135, text: 'SE', cardinal: false },
  { deg: 180, text: 'S', cardinal: true },
  { deg: 225, text: 'SW', cardinal: false },
  { deg: 270, text: 'W', cardinal: true },
  { deg: 315, text: 'NW', cardinal: false }
];

function normDeg(d) {
  return ((d % 360) + 360) % 360;
}

function angleDiffDeg(targetDeg, bearingDeg) {
  return ((targetDeg - bearingDeg + 540) % 360) - 180;
}

function bearingToCardinal(deg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(normDeg(deg) / 45) % 8];
}

function getActivePovStreamer() {
  const tid = scene.getPovTargetId();
  if (tid == null) return null;
  const fromScene = (scene.lastRenderState?.streamers || []).find((p) => String(p.id) === String(tid));
  if (fromScene) return fromScene;
  const s = worldPlayers.find((p) => String(p.id) === String(tid));
  if (s) return s;
  return worldTroopers.find((t) => String(t.id) === String(tid)) || null;
}

function isStreamerGroundLocked() {
  return Boolean(me && me.role === 'streamer' && !adminMode);
}

function renderStreamPip(target) {
  const pip = $('fpv-stream-pip');
  const wrap = $('pip-frame-wrap');
  const titleEl = $('pip-title');
  const dropLink = $('pip-drop-link');
  if (!pip || !wrap) return;

  const isGround = scene.getCameraMode() === 'ground';
  const isOwn = Boolean(
    (me && target && String(me.id) === String(target.id)) ||
      (myTrooper && target && String(myTrooper.id) === String(target.id))
  );

  // Show embedded Kick/Twitch stream PiP when a Spectator/Mod Clicks In to a streamer with chat linked!
  if (!isGround || !target || isOwn || !target.chat_platform || !target.chat_channel) {
    pip.classList.add('hidden');
    wrap.innerHTML = '';
    wrap.dataset.src = '';
    return;
  }

  let embedUrl = '';
  const chan = String(target.chat_channel).trim();
  if (target.chat_platform === 'kick' && !/^\d+$/.test(chan)) {
    embedUrl = `https://player.kick.com/${encodeURIComponent(chan)}?muted=true`;
  } else if (target.chat_platform === 'twitch') {
    const parent = window.location.hostname || 'localhost';
    embedUrl = `https://player.twitch.tv/?channel=${encodeURIComponent(chan)}&parent=${encodeURIComponent(parent)}&muted=true`;
  }

  if (!embedUrl) {
    pip.classList.add('hidden');
    wrap.innerHTML = '';
    wrap.dataset.src = '';
    return;
  }

  titleEl.textContent = `● LIVE: ${target.handle} (${target.chat_platform.toUpperCase()})`;
  dropLink.href = `/shop?target=${encodeURIComponent(target.handle)}`;
  if (wrap.dataset.src !== embedUrl) {
    wrap.dataset.src = embedUrl;
    wrap.innerHTML = `<iframe src="${escapeHtml(embedUrl)}" allowfullscreen allow="autoplay; fullscreen"></iframe>`;
  }
  pip.classList.remove('hidden');
}

function updatePovButtonUI() {
  const isGround = scene.getCameraMode() === 'ground';
  const locked = scene.isGroundLocked();
  document.body.classList.toggle('pov-ground', isGround);
  const fpvHud = $('fpv-hud');
  fpvHud?.classList.toggle('hidden', !isGround);

  const btn = $('btn-pov');
  if (btn) {
    btn.textContent = locked ? '👁️ Ground Locked' : isGround ? '👁️ Ground POV' : '🛰️ Satellite';
    btn.classList.toggle('pov-ground-active', isGround);
    btn.disabled = locked;
  }

  // Hide Satellite escape controls when a Streamer is Hunger-Games locked on the ground!
  $('fpv-exit-btn')?.classList.toggle('hidden', locked);
  const radarCta = $('fpv-radar-cta');
  if (radarCta) {
    radarCta.textContent = locked ? '🔒 Local Radar' : '🛰️ Satellite [V]';
  }
  $('region-btns')?.classList.toggle('hidden', locked);
  $('btn-fly-frontier')?.classList.toggle('hidden', locked);
  $('btn-fly-hotzone')?.classList.toggle('hidden', locked);

  if (isGround) {
    const target = getActivePovStreamer();
    const isOwn = Boolean(
      (me && target && String(me.id) === String(target.id)) ||
        (myTrooper && target && String(myTrooper.id) === String(target.id))
    );
    const pill = $('fpv-compass-label');
    const hint = $('fpv-controls-hint');
    if (pill) {
      const trooperStar = target?.hasSwarmPass ? '⭐ ' : '';
      pill.textContent =
        myTrooper && target && String(myTrooper.id) === String(target.id)
          ? `🪖 SWARM TROOPER • ${trooperStar}${target.handle} (+1 Goo / 4s)`
          : isOwn
            ? `👁️ ON THE GROUND • ${target.handle}`
            : `👁️ CLICKED IN • ${target?.handle || 'Node'}`;
      pill.classList.toggle('ride-along', !isOwn);
    }
    if (hint) {
      hint.textContent = isOwn
        ? locked
          ? 'W/S Trudge • A/D Look • Click Ahead • Ask Chat & Faction Mods for Satellite Intel!'
          : 'W/S Trudge • A/D Look • Click Ahead • [V] Satellite View'
        : 'Following Movement Heading • Drag to Look Around • [V / ESC] Satellite View';
    }
    const hijackBanner = $('fpv-hijack-banner');
    const hijackSecs =
      target?.gooHijackedUntil && target.gooHijackedUntil > Date.now()
        ? Math.max(0, Math.ceil((target.gooHijackedUntil - Date.now()) / 1000))
        : 0;
    const isSurrounded = target?.encircledLabel === 'SURROUNDED' || target?.encircledLabel === 'PINCER';
    const isStealth = Boolean(target?.stealth);
    let showVisorAlert = false;

    if (hijackBanner) {
      if (hijackSecs > 0) {
        const facName = worldFactions[target.gooHijackedByFactionId]?.name || 'ENEMY';
        const mm = Math.floor(hijackSecs / 60);
        const ss = String(hijackSecs % 60).padStart(2, '0');
        hijackBanner.textContent = isOwn
          ? `☣️ INFECTED! BLEEDING ${facName.toUpperCase()} GOO (${mm}:${ss}) — STAY OUT OF YOUR BASE!`
          : `☣️ ${target.handle} IS INFECTED — BLEEDING ${facName.toUpperCase()} GOO (${mm}:${ss})!`;
        hijackBanner.classList.remove('hidden');
        showVisorAlert = true;
      } else if (target?.encircledLabel === 'SURROUNDED') {
        hijackBanner.textContent = isOwn
          ? '⚡ 360° SWARM ENCIRCLEMENT! SURROUNDED (1.75x ENEMY PUSH & PINNED!)'
          : `⚡ ${target.handle} IS SURROUNDED BY A 360° SWARM!`;
        hijackBanner.classList.remove('hidden');
        showVisorAlert = true;
      } else if (target?.encircledLabel === 'PINCER') {
        hijackBanner.textContent = isOwn
          ? '⚠️ PINCER FLANKED FROM 2 SIDES! (1.35x ENEMY CLASH PUSH)'
          : `⚠️ ${target.handle} IS PINCER FLANKED!`;
        hijackBanner.classList.remove('hidden');
        showVisorAlert = true;
      } else {
        hijackBanner.classList.add('hidden');
      }
    }
    document.body.classList.toggle('has-visor-alert', showVisorAlert);
    fpvHud?.classList.toggle('visor-infected', hijackSecs > 0);
    fpvHud?.classList.toggle('visor-surrounded', hijackSecs === 0 && isSurrounded);
    fpvHud?.classList.toggle('visor-stealth', hijackSecs === 0 && !isSurrounded && isStealth);
    renderStreamPip(target);
  } else {
    document.body.classList.remove('has-visor-alert');
    fpvHud?.classList.remove('visor-infected', 'visor-surrounded', 'visor-stealth');
    renderStreamPip(null);
  }
}

function renderGroundCompass(bearingDeg) {
  const track = $('fpv-compass-track');
  const blipsEl = $('fpv-compass-blips');
  const headingEl = $('fpv-radar-heading');
  if (!track || !blipsEl) return;

  const b = normDeg(bearingDeg);
  if (headingEl) {
    headingEl.textContent = `${String(Math.round(b)).padStart(3, '0')}° ${bearingToCardinal(b)}`;
  }

  // Map [-75°, +75°] around current bearing across 0%..100% of compass width
  const halfFov = 75;
  let tickHtml = '';
  for (const item of COMPASS_LABELS) {
    const diff = angleDiffDeg(item.deg, b);
    if (Math.abs(diff) > halfFov + 10) continue;
    const leftPct = 50 + (diff / halfFov) * 50;
    tickHtml += `<span class="compass-tick ${item.cardinal ? 'cardinal' : ''}" style="left:${leftPct.toFixed(1)}%;">${item.text}</span>`;
  }
  track.innerHTML = tickHtml;

  const pov = getActivePovStreamer();
  if (!pov || pov.x == null || pov.y == null) {
    blipsEl.innerHTML = '';
    return;
  }

  const blips = [];
  // Priority: 1 = Supply Crate, 2 = Nearest LIVE rival/decoy, 3 = Safezone/Showdown, 4 = Nearest City
  const cratesList = (worldCrates || [])
    .map((c) => ({ c, dist: Math.hypot(c.x - pov.x, c.y - pov.y) }))
    .sort((a, b2) => a.dist - b2.dist);
  if (cratesList.length) {
    const cr = cratesList[0].c;
    const deg = (Math.atan2(cr.x - pov.x, -(cr.y - pov.y)) * 180) / Math.PI;
    const cLabel = cr.status === 'contested' ? '📦 CONTESTED' : `📦 CRATE ${cr.controlPct || 0}%`;
    blips.push({ prio: 1, deg, label: cLabel, color: cr.status === 'contested' ? '#fb7185' : '#fbbf24' });
  }

  const activeStreamers = scene.lastRenderState?.streamers?.length ? scene.lastRenderState.streamers : worldPlayers;
  const rivals = activeStreamers
    .filter((p) => (p.role === 'streamer' || p.isDecoy) && p.x != null && p.faction_id !== pov.faction_id && (p.isLive || p.presence === 'live' || p.is_bot || p.isDecoy))
    .map((p) => ({ p, dist: Math.hypot(p.x - pov.x, p.y - pov.y) }))
    .sort((a, b2) => a.dist - b2.dist);
  if (rivals.length) {
    const r = rivals[0];
    const deg = (Math.atan2(r.p.x - pov.x, -(r.p.y - pov.y)) * 180) / Math.PI;
    const prefix = r.p.isDecoy ? '👻' : '⚔️';
    const shortH = r.p.handle.length > 12 ? `${r.p.handle.slice(0, 11)}…` : r.p.handle;
    blips.push({ prio: 2, deg, label: `${prefix} ${shortH}`, color: r.p.isDecoy ? '#c084fc' : '#ff2a6d' });
  }

  if (worldSafezone && worldSafezone.x != null) {
    const deg = (Math.atan2(worldSafezone.x - pov.x, -(worldSafezone.y - pov.y)) * 180) / Math.PI;
    const icon = worldSafezone.phase === 'SHOWDOWN' ? '🔥' : '🛡️';
    blips.push({ prio: 3, deg, label: `${icon} ${worldSafezone.hubName}`, color: worldSafezone.phase === 'SHOWDOWN' ? '#fb7185' : '#4ade80' });
  }

  const hubs = worldHubs
    .filter((h) => h.unlocked !== false && h.x != null && h.name !== worldSafezone?.hubName)
    .map((h) => ({ h, dist: Math.hypot(h.x - pov.x, h.y - pov.y) }))
    .sort((a, b2) => a.dist - b2.dist);
  if (hubs.length && hubs[0].dist > 2) {
    const h = hubs[0].h;
    const deg = (Math.atan2(h.x - pov.x, -(h.y - pov.y)) * 180) / Math.PI;
    blips.push({ prio: 4, deg, label: `🏙️ ${h.name}`, color: '#fde68a' });
  }

  blips.sort((a, b2) => a.prio - b2.prio);
  const placedPcts = [];
  let blipHtml = '';
  for (const bl of blips) {
    const diff = angleDiffDeg(bl.deg, b);
    if (Math.abs(diff) > halfFov) continue;
    const leftPct = 50 + (diff / halfFov) * 50;
    const collides = placedPcts.some((px) => Math.abs(px - leftPct) < 22);
    if (collides) continue;
    placedPcts.push(leftPct);
    blipHtml += `<span class="compass-blip" style="left:${leftPct.toFixed(1)}%; color:${bl.color};">${escapeHtml(bl.label)}</span>`;
  }
  blipsEl.innerHTML = blipHtml;
}

function renderGroundRadar(bearingDeg) {
  const cv = $('fpv-radar');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const S = cv.width;
  const half = S / 2;
  ctx.clearRect(0, 0, S, S);

  // Dark radar dish background + range rings
  ctx.fillStyle = '#040915';
  ctx.fillRect(0, 0, S, S);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.16)';
  ctx.lineWidth = 1;
  for (const r of [half * 0.35, half * 0.7]) {
    ctx.beginPath();
    ctx.arc(half, half, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  const pov = getActivePovStreamer();
  if (!pov || pov.x == null || pov.y == null) return;

  // Tighter local proximity radar when locked on the ground (true fog-of-war!), wider when riding along
  const radarRangeCells = scene.isGroundLocked() ? 18 : 28;
  const scale = half / radarRangeCells;
  const toRadar = (gx, gy) => [half + (gx - pov.x) * scale, half + (gy - pov.y) * scale];

  // Draw local goo sample from tick buffers
  if (tickOozeBuf && tickFacBuf && scene.W && scene.H) {
    const minX = Math.max(0, Math.floor(pov.x - radarRangeCells));
    const maxX = Math.min(scene.W - 1, Math.ceil(pov.x + radarRangeCells));
    const minY = Math.max(0, Math.floor(pov.y - radarRangeCells));
    const maxY = Math.min(scene.H - 1, Math.ceil(pov.y + radarRangeCells));
    const cellPx = Math.max(2, Math.ceil(scale));
    for (let y = minY; y <= maxY; y++) {
      const row = y * scene.W;
      for (let x = minX; x <= maxX; x++) {
        const idx = row + x;
        const b = tickOozeBuf[idx];
        const fId = tickFacBuf[idx];
        if (b > 6 && fId > 0) {
          const [rx, ry] = toRadar(x, y);
          ctx.fillStyle = safeColor(worldFactions[fId]?.color, '#38bdf8');
          ctx.globalAlpha = Math.min(0.62, 0.18 + (b / 255) * 0.45);
          ctx.fillRect(rx - cellPx * 0.5, ry - cellPx * 0.5, cellPx, cellPx);
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  // Draw Safezone / Hotzone ring if nearby
  if (worldSafezone && worldSafezone.x != null) {
    const [sx, sy] = toRadar(worldSafezone.x, worldSafezone.y);
    ctx.strokeStyle = worldSafezone.phase === 'SHOWDOWN' ? '#f43f5e' : '#22c55e';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(sx, sy, worldSafezone.radius * scale, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Draw Walls on radar
  for (const s of worldStructures || []) {
    if (s.type !== 'wall') continue;
    const [x1, y1] = toRadar(s.x, s.y);
    const [x2, y2] = toRadar(s.x2 ?? s.x, s.y2 ?? s.y);
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Draw Supply Crates on radar
  for (const c of worldCrates || []) {
    const [cx, cy] = toRadar(c.x, c.y);
    if (cx < -6 || cx > S + 6 || cy < -6 || cy > S + 6) continue;
    ctx.fillStyle = '#fbbf24';
    ctx.fillRect(cx - 3.5, cy - 3.5, 7, 7);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - 3.5, cy - 3.5, 7, 7);
  }

  // Draw unlocked City Hubs
  for (const h of worldHubs || []) {
    if (h.unlocked === false) continue;
    const [hx, hy] = toRadar(h.x, h.y);
    if (hx < -8 || hx > S + 8 || hy < -8 || hy > S + 8) continue;
    ctx.fillStyle = '#fde68a';
    ctx.fillRect(hx - 2.5, hy - 2.5, 5, 5);
  }

  // Draw Viewer Troopers on radar (so streamers & squads literally see viewer swarms closing in!)
  for (const t of worldTroopers || []) {
    if (t.x == null || String(t.id) === String(pov.id)) continue;
    const [tx, ty] = toRadar(t.x, t.y);
    if (tx < -4 || tx > S + 4 || ty < -4 || ty > S + 4) continue;
    ctx.fillStyle = safeColor(worldFactions[t.faction_id]?.color, '#38bdf8');
    ctx.fillRect(tx - 1.5, ty - 1.5, 3, 3);
  }

  // Draw other streamers (including EW Ghost Decoys from scene.lastRenderState.streamers)
  const radarStreamers = scene.lastRenderState?.streamers?.length ? scene.lastRenderState.streamers : worldPlayers;
  for (const p of radarStreamers) {
    if ((p.role !== 'streamer' && !p.isDecoy) || p.x == null || String(p.id) === String(pov.id)) continue;
    const [px, py] = toRadar(p.x, p.y);
    if (px < -6 || px > S + 6 || py < -6 || py > S + 6) continue;
    const isAlly = p.faction_id === pov.faction_id;
    ctx.fillStyle = p.isDecoy ? '#c084fc' : isAlly ? '#38bdf8' : '#ff2a6d';
    ctx.beginPath();
    ctx.arc(px, py, isAlly ? 3 : 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Draw forward FOV cone rotating with camera bearing
  const bRad = (normDeg(bearingDeg) * Math.PI) / 180;
  const coneSpread = (32 * Math.PI) / 180;
  ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
  ctx.beginPath();
  ctx.moveTo(half, half);
  ctx.arc(half, half, half * 0.62, bRad - Math.PI / 2 - coneSpread, bRad - Math.PI / 2 + coneSpread);
  ctx.closePath();
  ctx.fill();

  // Player center chevron
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(half, half, 3.6, 0, Math.PI * 2);
  ctx.fill();
}

function enterGroundPov(targetPlayer, { immediate = false, locked = false } = {}) {
  if (!targetPlayer || targetPlayer.x == null || targetPlayer.y == null) {
    showToast('Deploy a streamer node first to enter Ground POV.');
    return;
  }
  povMissingTicks = 0;
  scene.setCameraMode('ground', { targetId: targetPlayer.id, target: targetPlayer, immediate, locked });
  updatePovButtonUI();
  renderGroundCompass(scene.map.getBearing());
  renderGroundRadar(scene.map.getBearing());
}

function exitToBirdseye() {
  if (scene.isGroundLocked() && !adminMode) {
    showToast('🔒 On the ground! Ask your Chat or Faction Mods for Satellite Intel.');
    return false;
  }
  povMissingTicks = 0;
  scene.setCameraMode('birdseye');
  updatePovButtonUI();
  return true;
}

function toggleCameraPov() {
  if (scene.getCameraMode() === 'ground') {
    if (scene.isGroundLocked() && !adminMode) {
      showToast('🔒 Players stay on the ground — ask your Chat or Faction Mods to scout from Satellite View!');
      return;
    }
    exitToBirdseye();
    showToast('🛰️ Satellite Overview');
    return;
  }
  let target = myTrooper && !me ? myTrooper : me?.role === 'streamer' && me.x != null ? me : null;
  if (!target && me) {
    target = worldPlayers.find(
      (p) => p.role === 'streamer' && p.x != null && p.faction_id === me.faction_id && (p.isLive || p.presence === 'live' || p.is_bot)
    );
  }
  if (!target) {
    target = worldPlayers.find((p) => p.role === 'streamer' && p.x != null && (p.isLive || p.presence === 'live' || p.is_bot))
      || worldPlayers.find((p) => p.role === 'streamer' && p.x != null);
  }
  if (!target) {
    showToast('No streamers deployed on the map yet — click "▶ Join War"!');
    return;
  }
  enterGroundPov(target);
  const isOwn = Boolean(me && String(me.id) === String(target.id));
  showToast(isOwn ? '👁️ First-Person Ground POV (W/S Trudge • A/D Look • V Satellite)' : `👁️ Clicked in to ${target.handle}'s Ground POV`);
}

function updateGpsDockButton() {
  const btn = $('dock-gps-btn');
  if (!btn || !me) return;
  const active = localGpsWatchId != null || Boolean(me.irlLinked);
  btn.textContent = active ? '📡 GPS: ON' : '📡 GPS: OFF';
  btn.classList.toggle('gps-on', active);
}

function toggleLocalGps() {
  if (!me || me.role !== 'streamer') return;
  if (localGpsWatchId != null || me.irlLinked) {
    if (localGpsWatchId != null && navigator.geolocation) {
      navigator.geolocation.clearWatch(localGpsWatchId);
      localGpsWatchId = null;
    }
    socket.emit('disableIrl', { handle: me.handle });
    updateGpsDockButton();
    return;
  }
  if (!navigator.geolocation) {
    showToast('Geolocation not supported in this browser — open the mobile IRL GPS link in your Profile!');
    return;
  }
  showToast('📡 Requesting GPS lock — your node will march toward your real-world coordinates!');
  localGpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      socket.emit('irlLocation', {
        handle: me.handle,
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        hybridAvatar: false
      });
      updateGpsDockButton();
    },
    (err) => {
      if (localGpsWatchId != null) {
        navigator.geolocation.clearWatch(localGpsWatchId);
        localGpsWatchId = null;
      }
      updateGpsDockButton();
      showToast(`GPS error: ${err.message}`);
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
  updateGpsDockButton();
}

scene.onCameraUpdate = ({ mode, bearing }) => {
  updatePovButtonUI();
  if (mode === 'ground') {
    renderGroundCompass(bearing);
    renderGroundRadar(bearing);
  }
};

scene.onRideAlong = (streamer) => {
  if (isStreamerGroundLocked()) {
    showToast('🔒 Ground POV locked while active as a streamer');
    return;
  }
  enterGroundPov(streamer);
  const isOwn = Boolean(me && String(me.id) === String(streamer.id));
  showToast(isOwn ? '👁️ First-Person Ground POV' : `👁️ Riding Along on the ground with ${streamer.handle}!`);
};

// --- Confirm Modal (Zero window.confirm) ---
function openConfirmModal(title, body, okLabel, onConfirm) {
  pendingConfirmFn = onConfirm;
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-ok-btn').textContent = okLabel || 'Confirm';
  $('confirm-modal').classList.remove('hidden');
}

function closeConfirmModal() {
  pendingConfirmFn = null;
  $('confirm-modal').classList.add('hidden');
}

// --- 1. Top-Center Broadcast Bar ---
function renderBroadcastBar() {
  const day = worldCampaign?.day || 1;
  const totalDays = worldCampaign?.totalDays || 30;
  const mult = Number(worldCampaign?.weekMult || 1);
  const actName = worldCampaign?.actName || `Day ${day}`;

  $('bc-day-text').textContent = `DAY ${day} / ${totalDays}`;
  const multBadge = $('bc-mult-badge');
  if (multBadge) {
    if (Number.isFinite(mult) && mult > 0) {
      multBadge.textContent = `${mult.toFixed(1)}x PTS`;
      multBadge.classList.remove('hidden');
      multBadge.classList.toggle('hot', mult >= 2);
    } else {
      multBadge.classList.add('hidden');
    }
  }
  $('bc-day-seg').title = `${actName} — ${mult}x War Score Multiplier`;

  const unlockPct = Math.max(0, Math.min(100, Math.round(worldFrontier?.unlockPct ?? 25)));
  $('bc-frontier-text').textContent = `FRONTIER ${unlockPct}%`;
  $('bc-frontier-fill').style.width = `${unlockPct}%`;
  const nextTxt = worldFrontier?.nextUnlock
    ? ` • Next: ${worldFrontier.nextUnlock.name} (Day ${worldFrontier.nextUnlock.minDay} or ${worldFrontier.nextUnlock.minStreamers} streamers)`
    : ' • Full Theater Open';
  $('bc-frontier-seg').title = `${worldFrontier?.name || 'Frontier'} (${unlockPct}%)${nextTxt} — Click to fly`;

  const hz = $('bc-hotzone-seg');
  if (worldSafezone) {
    const secs = Math.max(0, Math.ceil((worldSafezone.phaseEndsAt - Date.now()) / 1000));
    const phase = worldSafezone.phase || 'SANCTUARY';
    hz.className = `bc-seg bc-hotzone tnum ${phase.toLowerCase()}`;
    const iconLabel =
      phase === 'SHOWDOWN'
        ? `🔥 SHOWDOWN: ${worldSafezone.hubName}`
        : phase === 'CLOSING'
          ? `⚠️ CLOSING: ${worldSafezone.hubName}`
          : `🛡️ SANCTUARY: ${worldSafezone.hubName}`;
    hz.textContent = `${iconLabel} ${secs}s`;
    hz.title = `Click to fly to ${worldSafezone.hubName} (${phase})`;
  } else {
    hz.textContent = '🛡️ SANCTUARY';
  }

  const troopersVal = $('bc-troopers-val');
  if (troopersVal) {
    troopersVal.textContent = String((worldTroopers || []).length);
  }

  const cratePill = $('bc-crate-pill');
  if (cratePill) {
    if (worldCrates && worldCrates.length > 0) {
      const top = worldCrates[0];
      cratePill.textContent =
        worldCrates.length > 1
          ? `📦 ${worldCrates.length} CRATES`
          : top.status === 'contested'
            ? '📦 CONTESTED'
            : `📦 CRATE ${top.controlPct || 0}%`;
      cratePill.classList.remove('hidden');
    } else {
      cratePill.classList.add('hidden');
    }
  }

  const bountyPill = $('bc-bounty-pill');
  if (bountyPill) {
    const activeBounties = getActiveBountiesSorted();
    if (activeBounties.length > 0) {
      const top = activeBounties[0];
      const totalAmt = activeBounties.reduce((acc, b) => acc + getBountyDollars(b), 0);
      const topHandle = top.targetHandle || top.target_handle || 'Rival';
      bountyPill.textContent = `💀 $${formatMoney(totalAmt)} BOUNTY`;
      bountyPill.title =
        activeBounties.length > 1
          ? `${activeBounties.length} Active Hit Contracts ($${formatMoney(totalAmt)} total — top target: ${topHandle}). Click to fly!`
          : `$${formatMoney(getBountyDollars(top))} Hit Contract on ${topHandle}. Click to fly!`;
      bountyPill.classList.remove('hidden');
    } else {
      bountyPill.classList.add('hidden');
    }
  }

  const prize = worldCampaign?.prizePool ?? worldPrizePool ?? 0;
  $('bc-prize-val').textContent = formatMoney(prize);
  const prizeLink = $('bc-prize-link');
  if (prizeLink) {
    const hidePrize = prize <= 0;
    prizeLink.classList.toggle('hidden', hidePrize);
    if (prizeLink.previousElementSibling?.classList.contains('bc-divider')) {
      prizeLink.previousElementSibling.classList.toggle('hidden', hidePrize);
    }
  }
}

// --- 2. Floating Live Clash Broadcast Bar ---
function renderClashBroadcast() {
  const bar = $('clash-broadcast');
  if (!bar) return;

  if (!worldClashes.length) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  if (activeClashIdx >= worldClashes.length) activeClashIdx = 0;
  if (activeClashIdx < 0) activeClashIdx = worldClashes.length - 1;

  const c = worldClashes[activeClashIdx];
  const colA = safeColor(worldFactions[c.aFactionId]?.color, '#38bdf8');
  const colB = safeColor(worldFactions[c.bFactionId]?.color, '#f43f5e');
  const secs = Math.max(0, Math.ceil((c.endsAt - Date.now()) / 1000));
  const pctA = Math.max(3, Math.min(97, Math.round(((c.momentum + 100) / 200) * 100)));
  const cap = c.paidCap || 35;

  const encBadgeHtml = (val) => {
    if (!val) return '';
    if (val === 'PINCER') return '<span class="clash-enc-badge pincer">⚠️ PINCER</span>';
    return '<span class="clash-enc-badge surrounded">⚡ SURROUNDED</span>';
  };

  $('cb-side-a').innerHTML = `<span class="swatch" style="background:${colA}; color:${colA};"></span><span style="color:${colA}; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(c.aHandle)}</span>${encBadgeHtml(c.encircledA)}`;
  $('cb-side-b').innerHTML = `${encBadgeHtml(c.encircledB)}<span style="color:${colB}; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(c.bHandle)}</span><span class="swatch" style="background:${colB}; color:${colB};"></span>`;
  $('cb-center-meta').textContent = `${c.isTrueIrl ? '🔥 IRL CLASH' : '⚔️ CLASH'} • ${secs}s`;

  const fillA = $('cb-fill-a');
  const fillB = $('cb-fill-b');
  const spark = $('cb-spark');
  fillA.style.width = `${pctA}%`;
  fillA.style.background = colA;
  fillB.style.width = `${100 - pctA}%`;
  fillB.style.background = colB;
  spark.style.left = `${pctA}%`;

  $('cb-paid-cap').innerHTML = `Cap <strong>${c.paidSwingA || 0}/${cap}</strong> · <strong>${c.paidSwingB || 0}/${cap}</strong>`;

  const shortLabel = (name) => {
    const s = String(name || '');
    return s.length > 10 ? `${s.slice(0, 9)}…` : s;
  };
  const swingA = $('cb-swing-a-link');
  const swingB = $('cb-swing-b-link');
  if (swingA) {
    swingA.href = `/shop?target=${encodeURIComponent(c.aHandle)}`;
    swingA.textContent = `⚡ Boost ${shortLabel(c.aHandle)}`;
  }
  if (swingB) {
    swingB.href = `/shop?target=${encodeURIComponent(c.bHandle)}`;
    swingB.textContent = `⚡ Boost ${shortLabel(c.bHandle)}`;
  }

  const switcher = $('cb-switcher');
  if (worldClashes.length > 1) {
    switcher.classList.remove('hidden');
    $('cb-index-label').textContent = `${activeClashIdx + 1}/${worldClashes.length}`;
  } else {
    switcher.classList.add('hidden');
  }
}

// --- 3. Top-Left Compact Live Scoreboard (Keyed DOM + Throttled) ---
function computeFallbackStandings() {
  const active = getActiveFactions();
  const denom = Math.max(1, worldFrontier?.playableLandCells || scene.totalLandCells || 1);
  return active
    .map((f) => {
      const members = worldPlayers.filter((p) => p.faction_id === f.id);
      const streamers = members.filter((p) => p.role === 'streamer');
      const liveCount = streamers.filter((p) => p.isLive || p.presence === 'live' || p.is_bot).length;
      const cells = worldCounts[f.id] || 0;
      return {
        id: f.id,
        name: f.name,
        color: f.color,
        warScore: Math.round(f.war_score || 0),
        warChest: Math.round(f.war_chest || 0),
        flagsCaptured: f.flags_captured || 0,
        turfPct: Number(((cells / denom) * 100).toFixed(1)),
        memberCount: members.length,
        streamerCount: streamers.length,
        liveCount,
        isCrown: worldCampaign?.crownFactionId === f.id
      };
    })
    .sort((a, b) => b.warScore - a.warScore || b.turfPct - a.turfPct);
}

function handleScoreboardRowClick(factionId) {
  if (adminMode) {
    adminFactionId = factionId;
    renderScoreboard(true);
    renderActionDock();
    renderAdminDrawer();
    showToast(`⚡ Admin acting as ${worldFactions[factionId]?.name || `Faction #${factionId}`}`);
    return;
  }

  // Fly to faction's LIVE streamer (or first deployed streamer, or owned hub)
  const facStreamers = worldPlayers.filter(
    (p) => p.faction_id === factionId && p.role === 'streamer' && p.x != null && p.y != null
  );
  const live = facStreamers.find((p) => p.isLive || p.presence === 'live' || p.is_bot) || facStreamers[0];
  if (live) {
    scene.flyToGrid(live.x, live.y, 6.0);
    return;
  }
  const hub = worldHubs.find((h) => h.ownerFactionId === factionId);
  if (hub) {
    scene.flyToGrid(hub.x, hub.y, 5.8);
    return;
  }
  showToast(`No deployed units for ${worldFactions[factionId]?.name || 'this faction'} yet.`);
}

function renderScoreboard(force = false) {
  const now = performance.now();
  if (!force && now - lastScoreboardRenderAt < 360) return;
  lastScoreboardRenderAt = now;

  const listEl = $('sb-list');
  if (!listEl) return;

  const standings = worldStandings.length ? worldStandings : computeFallbackStandings();
  const totalLive = worldPlayers.filter(
    (p) => p.role === 'streamer' && (p.isLive || p.presence === 'live' || p.is_bot)
  ).length;
  $('sb-live-count').innerHTML = `<span class="live-dot"></span>${totalLive} LIVE`;
  $('sb-admin-banner').classList.toggle('hidden', !adminMode);

  const seenIds = new Set();
  const effAdminFac = getEffectiveFactionId();

  standings.forEach((s, index) => {
    seenIds.add(s.id);
    let row = scoreboardRowMap.get(s.id);
    if (!row) {
      row = document.createElement('div');
      row.className = 'sb-row';
      row.dataset.fid = String(s.id);
      row.innerHTML = `
        <div class="sb-row-top">
          <div class="sb-name-wrap">
            <span class="swatch"></span>
            <span class="sb-crown hidden">👑</span>
            <span class="sb-name"></span>
          </div>
          <span class="sb-score tnum"><span class="sb-pts"></span> <small>PTS</small></span>
        </div>
        <div class="sb-row-sub tnum">
          <span class="sb-metrics"></span>
          <span class="sb-chest hidden"></span>
        </div>
        <div class="sb-bar-track"><div class="sb-bar-fill"></div></div>
      `;
      row.onclick = () => handleScoreboardRowClick(s.id);
      scoreboardRowMap.set(s.id, row);
    }

    const col = safeColor(s.color);
    const isMine = Boolean(me && me.faction_id === s.id);
    const isAdminSel = Boolean(adminMode && effAdminFac === s.id);
    const showChest = isAdmin || adminMode || isMine;

    row.classList.toggle('is-mine', isMine);
    row.classList.toggle('is-crown', Boolean(s.isCrown));
    row.classList.toggle('is-admin-selected', isAdminSel);

    const swatch = row.querySelector('.swatch');
    swatch.style.background = col;
    swatch.style.color = col;

    row.querySelector('.sb-crown').classList.toggle('hidden', !s.isCrown);
    row.querySelector('.sb-name').textContent = s.name;
    row.querySelector('.sb-pts').textContent = Number(s.warScore || 0).toLocaleString();
    const troopStr = s.trooperCount > 0 ? ` · 🪖${s.trooperCount}` : '';
    row.querySelector('.sb-metrics').textContent = `${s.turfPct}% · 🚩${s.flagsCaptured || 0} · ●${s.liveCount || 0}${troopStr}`;

    const chestEl = row.querySelector('.sb-chest');
    chestEl.classList.toggle('hidden', !showChest);
    if (showChest) chestEl.textContent = `$${formatMoney(s.warChest)}`;

    const barFill = row.querySelector('.sb-bar-fill');
    barFill.style.width = `${Math.max(2, Math.min(100, Number(s.turfPct) || 0))}%`;
    barFill.style.background = col;

    // Keep DOM order synced with standings without destroying nodes
    const currentAtIdx = listEl.children[index];
    if (currentAtIdx !== row) {
      listEl.insertBefore(row, currentAtIdx || null);
    }
  });

  // Remove stale faction rows
  for (const [fid, node] of scoreboardRowMap.entries()) {
    if (!seenIds.has(fid)) {
      node.remove();
      scoreboardRowMap.delete(fid);
    }
  }
}

// --- 4. Top-Right CTAs & Profile Popover ---
function renderTopActions() {
  const joinBtn = $('cta-join');
  const swarmBtn = $('cta-swarm');
  const idBtn = $('cta-identity');
  const adminBtn = $('cta-admin');

  adminBtn.classList.toggle('hidden', !isAdmin);
  adminBtn.classList.toggle('btn-admin-on', adminMode);
  adminBtn.textContent = adminMode ? '⚡ Admin: ON' : '⚡ Admin';

  if (myTrooper && !me) {
    joinBtn.classList.add('hidden');
    swarmBtn?.classList.add('hidden');
    idBtn.classList.remove('hidden');
    const fac = worldFactions[myTrooper.faction_id];
    const col = safeColor(fac?.color, '#4ade80');
    const starPrefix = myTrooper.hasSwarmPass ? '⭐ ' : '';
    idBtn.innerHTML = `
      <span class="swatch" style="background:${col}; color:${col};"></span>
      <span>🪖 ${starPrefix}${escapeHtml(myTrooper.handle)}</span>
      <span class="role-chip" style="color:${myTrooper.hasSwarmPass ? '#fde68a' : '#4ade80'};">${myTrooper.hasSwarmPass ? 'VETERAN' : 'SWARM'}</span>
    `;
    return;
  }

  if (!me) {
    joinBtn.classList.remove('hidden');
    swarmBtn?.classList.remove('hidden');
    idBtn.classList.add('hidden');
    $('profile-popover').classList.add('hidden');
    return;
  }

  joinBtn.classList.add('hidden');
  swarmBtn?.classList.add('hidden');
  idBtn.classList.remove('hidden');

  const fac = worldFactions[me.faction_id];
  const chest = formatMoney(fac?.war_chest || 0);
  const dot = me.role === 'mod' ? '🛠️' : me.isLive || me.presence === 'live' ? '●' : '💤';
  const dotColor = me.role === 'mod' ? '#38bdf8' : me.isLive || me.presence === 'live' ? '#22c55e' : '#94a3b8';

  idBtn.innerHTML = `
    <span style="color:${dotColor};">${dot}</span>
    <span>${escapeHtml(me.handle)}</span>
    <span class="role-chip">${escapeHtml(me.role)}</span>
    <span class="chest-chip tnum">$${chest}</span>
  `;

  renderProfilePopover();
}

function renderProfilePopover() {
  if (!me) return;
  const fac = worldFactions[me.faction_id];
  const col = safeColor(fac?.color, '#38bdf8');
  const isLive = Boolean(me.isLive || me.presence === 'live');

  $('pop-handle').textContent = me.handle;
  $('pop-role').textContent = me.role;
  const facEl = $('pop-faction');
  facEl.textContent = `${fac?.name || 'No Faction'} • Chest $${formatMoney(fac?.war_chest || 0)}`;
  facEl.style.color = col;

  const presBtn = $('pop-presence-btn');
  if (me.role === 'streamer') {
    presBtn.classList.remove('hidden');
    presBtn.textContent = isLive ? '🌙 Go Resting (Fortify Camp)' : '🔴 Go LIVE on Battlefield';
    presBtn.className = isLive ? 'btn-ghost' : 'btn-primary';
  } else {
    presBtn.classList.add('hidden');
  }

  const flagTxt = me.hasFlag
    ? '🚩 Flag Active'
    : `⏳ Regen ${Math.max(0, Math.ceil(((me.flagRegenAt || 0) - Date.now()) / 1000))}s`;
  const stolenTxt = me.stolenFlags?.length ? ` (+${me.stolenFlags.length} 🏆)` : '';
  $('pop-flag-status').textContent = `${flagTxt}${stolenTxt}`;
  $('pop-hype-status').textContent = `${me.gangMult || 1}x Squad • ${me.chatHype || 0}/s Chat`;
  const earningsEl = $('pop-earnings');
  if (earningsEl) {
    earningsEl.textContent = `$${((me.earningsCents || 0) / 100).toFixed(2)}`;
  }

  const invWrap = $('pop-invite-wrap');
  if (myModInviteCode) {
    invWrap.classList.remove('hidden');
    $('pop-invite-code').textContent = myModInviteCode;
  } else {
    invWrap.classList.add('hidden');
  }

  const enc = encodeURIComponent(me.handle);
  $('pop-overlay-link').href = `/overlay/${enc}`;
  $('pop-shop-link').href = `/shop?target=${enc}`;
  $('pop-irl-link').href = `/irl/${enc}`;
}

// --- 5. Contextual Bottom Action Dock ---
function updateWallHint() {
  const hint = $('wall-hint');
  if (!hint) return;
  const show = selectedTool === 'wall' && (me?.role === 'mod' || adminMode);
  hint.classList.toggle('hidden', !show);
  if (show) {
    hint.textContent = wallStart
      ? '🧱 Point A locked — click point B on the map to build wall (Esc to cancel)'
      : '🧱 Wall Tool: Click point A on the map, then point B (Esc to cancel)';
  }
}

function selectTool(tool) {
  selectedTool = tool;
  if (tool !== 'wall' && wallStart) {
    wallStart = null;
    scene.setWallPreview(null);
  }
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('btn-active', b.dataset.tool === tool);
  });
  updateWallHint();
}

function renderActionDock() {
  const dock = $('action-dock');
  if (!dock) return;

  const showTrooper = Boolean(myTrooper && !me);
  const showDock = Boolean(showTrooper || me || adminMode);
  dock.classList.toggle('hidden', !showDock);
  document.body.classList.toggle('has-action-dock', showDock);
  if (!showDock) {
    $('chat-popover').classList.add('hidden');
    document.body.classList.remove('has-chat-popover');
    return;
  }

  $('dock-trooper-group')?.classList.toggle('hidden', !showTrooper);
  if (showTrooper && $('dock-trooper-badge')) {
    const fac = worldFactions[myTrooper.faction_id];
    $('dock-trooper-badge').textContent = myTrooper.stealth
      ? `👻 ${fac?.name || 'Squad'} • DARK (0 Goo)`
      : `🪖 ${fac?.name || 'Squad'} • +1 Goo / 4s`;
  }
  if (showTrooper && $('dock-trooper-stealth-btn')) {
    const sb = $('dock-trooper-stealth-btn');
    sb.textContent = myTrooper.stealth ? '🔥 GO HOT! [G]' : '👻 Go Dark [G]';
    sb.classList.toggle('btn-active', Boolean(myTrooper.stealth));
  }
  if (showTrooper && $('dock-trooper-pov-btn')) {
    $('dock-trooper-pov-btn').textContent =
      scene.getCameraMode() === 'ground' ? '🛰️ Satellite [V]' : '👁️ Ground POV [V]';
  }

  const showStreamer = Boolean(me?.role === 'streamer' || adminMode);
  const showMod = Boolean(me?.role === 'mod' || adminMode);
  const showAdminTools = Boolean(adminMode);

  $('dock-streamer-group').classList.toggle('hidden', !showStreamer);
  $('dock-mod-group').classList.toggle('hidden', !showMod);
  $('dock-admin-group').classList.toggle('hidden', !showAdminTools);
  $('dock-sep-1').classList.toggle('hidden', !(showStreamer && showMod));
  $('dock-sep-2').classList.toggle('hidden', !showAdminTools);

  // Presence button state
  const presBtn = $('dock-presence-btn');
  if (me?.role === 'streamer') {
    presBtn.classList.remove('hidden');
    const isLive = Boolean(me.isLive || me.presence === 'live');
    presBtn.textContent = isLive ? '🌙 Go Resting' : '🔴 Go LIVE';
    presBtn.classList.toggle('btn-primary', !isLive);
  } else {
    presBtn.classList.add('hidden');
  }

  // Dynamic structure costs & War Chest affordability
  const facId = getEffectiveFactionId();
  const fac = worldFactions[facId];
  const chest = Math.round(fac?.war_chest || 0);
  $('dock-chest-badge').textContent = `Chest: $${formatMoney(chest)}`;

  const costs = {
    wall: worldTowerCosts?.wall ?? 30,
    turret: worldTowerCosts?.turret ?? 60,
    beacon: worldTowerCosts?.beacon ?? 80,
    jammer: worldTowerCosts?.jammer ?? 45,
    decoy: worldTowerCosts?.decoy ?? 25
  };
  $('cost-wall').textContent = `($${costs.wall})`;
  $('cost-turret').textContent = `($${costs.turret})`;
  $('cost-beacon').textContent = `($${costs.beacon})`;
  if ($('cost-jammer')) $('cost-jammer').textContent = `($${costs.jammer})`;
  if ($('cost-decoy')) $('cost-decoy').textContent = `($${costs.decoy})`;

  const activeStreamersForDecoy = scene.lastRenderState?.streamers || worldPlayers;
  for (const [tool, cost] of Object.entries(costs)) {
    const btn = document.querySelector(`.tool-btn[data-tool="${tool}"]`);
    if (!btn) continue;
    let count;
    let cap;
    if (tool === 'jammer') {
      count = (worldJammers || []).filter((j) => j.factionId === facId).length;
      cap = worldStructureCaps?.jammer ?? 1;
    } else if (tool === 'decoy') {
      count = activeStreamersForDecoy.filter((p) => p.isDecoy && p.faction_id === facId).length;
      cap = worldStructureCaps?.decoy ?? 2;
    } else {
      count = worldStructures.filter((s) => s.factionId === facId && s.type === tool).length;
      cap = worldStructureCaps?.[tool] ?? 10;
    }
    const unaffordable = !adminMode && chest < cost;
    btn.classList.toggle('unaffordable', unaffordable);
    btn.title = `${tool.toUpperCase()} — $${cost} (${count}/${cap} active)`;
  }

  updateWallHint();
}

// --- 6. Right Slide-Over Intel Drawer & 8. Mini War Ticker ---
function isIntelOpen() {
  return $('intel-drawer')?.classList.contains('open');
}

function renderWarTicker() {
  const ticker = $('war-ticker');
  if (!ticker) return;
  if (isIntelOpen()) {
    ticker.classList.add('hidden');
    return;
  }

  const headlines = [];
  for (const g of worldGenealogy.slice(0, 2)) {
    const text = g.summary || g.message || '';
    if (text) headlines.push(text);
  }
  if (headlines.length < 2) {
    for (const d of worldRecentDrops.slice(0, 2 - headlines.length)) {
      headlines.push(`💣 ${d.buyerName} dropped ${d.itemName} on ${d.targetHandle}`);
    }
  }

  if (!headlines.length) {
    ticker.classList.add('hidden');
    return;
  }

  ticker.classList.remove('hidden');
  ticker.innerHTML = headlines
    .slice(0, 2)
    .map((h) => `<div class="ticker-line">${escapeHtml(h)}</div>`)
    .join('');
}

function renderIntelRoster() {
  const el = $('intel-tab-roster');
  if (!el) return;

  const streamers = worldPlayers
    .filter((p) => p.role === 'streamer')
    .sort((a, b) => {
      const aLive = a.isLive || a.presence === 'live' || a.is_bot ? 1 : 0;
      const bLive = b.isLive || b.presence === 'live' || b.is_bot ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      return (b.chatHype || 0) - (a.chatHype || 0);
    });

  const mods = worldPlayers.filter((p) => p.role === 'mod');

  if (!streamers.length && !mods.length) {
    el.innerHTML = '<div class="hint">No commanders deployed yet. Click "▶ Join War" to enter the theater!</div>';
    return;
  }

  const renderStreamerRow = (p) => {
    const fac = worldFactions[p.faction_id];
    const col = safeColor(fac?.color, '#38bdf8');
    const isLive = Boolean(p.isLive || p.presence === 'live' || p.is_bot);
    const statusBadge = isLive
      ? '<span style="color:#22c55e; font-weight:800;">● LIVE</span>'
      : '<span style="color:#94a3b8;">💤 REST</span>';
    const flagTxt = p.hasFlag ? '🚩' : '⏳';
    const trophyTxt = p.stolenFlags?.length ? ` 🏆${p.stolenFlags.length}` : '';
    const rebelBadge = p.rebelActive ? '<span class="badge-mini rebel">☄️ REBEL</span>' : '';
    const shieldBadge = p.rebelShielded ? '<span class="badge-mini rebel">🛡️ SHIELD</span>' : '';
    const hypeBadge = (p.chatHype || 0) > 0 ? `<span class="badge-mini hype tnum">🔥 ${p.chatHype}/s</span>` : '';

    return `
      <div class="roster-row ${isLive ? '' : 'resting'}" data-px="${p.x ?? ''}" data-py="${p.y ?? ''}">
        <div class="roster-left">
          <div class="roster-handle">
            <span class="swatch" style="background:${col}; color:${col};"></span>
            <span>${escapeHtml(p.handle)}</span>
            ${p.is_bot ? '<span class="badge-mini">BOT</span>' : ''}
            ${rebelBadge}
            ${shieldBadge}
          </div>
          <div class="roster-meta">
            <span>${escapeHtml(fac?.name || 'Neutral')}</span>
            <span>${flagTxt}${trophyTxt}</span>
            ${hypeBadge}
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
          <span style="font-size:10.5px;">${statusBadge}</span>
          ${p.x != null ? `<button type="button" class="roster-pov-btn" data-pov-id="${escapeHtml(String(p.id))}" title="Click into ${escapeHtml(p.handle)}'s Ground POV">👁️</button>` : ''}
        </div>
      </div>
    `;
  };

  let html = '';
  if (streamers.length) {
    html += `<div class="micro-label">Streamers (${streamers.length}) — Click to Fly • 👁️ Ground POV</div>`;
    html += streamers.map(renderStreamerRow).join('');
  }
  if (mods.length) {
    html += `<div class="micro-label" style="margin-top:8px;">Engineers / Mods (${mods.length})</div>`;
    html += mods
      .map((m) => {
        const fac = worldFactions[m.faction_id];
        const col = safeColor(fac?.color, '#94a3b8');
        return `
          <div class="roster-row resting" style="cursor:default;">
            <div class="roster-handle">
              <span class="swatch" style="background:${col}; color:${col};"></span>
              <span>${escapeHtml(m.handle)}</span>
              <span class="role-chip">MOD</span>
            </div>
            <span class="hint">${escapeHtml(fac?.name || '')}</span>
          </div>
        `;
      })
      .join('');
  }

  el.innerHTML = html;
  el.querySelectorAll('.roster-pov-btn').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      if (isStreamerGroundLocked()) {
        showToast('🔒 Ground POV locked while active as a streamer');
        return;
      }
      const target = worldPlayers.find((p) => String(p.id) === String(btn.dataset.povId));
      if (target) {
        toggleIntelDrawer(false);
        enterGroundPov(target);
        showToast(`👁️ Clicked in to ${target.handle}'s Ground POV`);
      }
    };
  });
  el.querySelectorAll('.roster-row[data-px]').forEach((row) => {
    row.onclick = () => {
      const px = Number(row.dataset.px);
      const py = Number(row.dataset.py);
      if (Number.isFinite(px) && Number.isFinite(py) && row.dataset.px !== '') {
        scene.flyToGrid(px, py, 6.2);
      }
    };
  });
}

function renderIntelLog() {
  const el = $('intel-tab-log');
  if (!el) return;

  const items = [];
  for (const g of worldGenealogy.slice(0, 25)) {
    items.push({
      ts: Date.parse(g.timestamp || '') || 0,
      kind: g.type === 'WIN' ? 'win' : 'event',
      text: g.summary || g.message || '',
      time: formatRelativeTime(g.timestamp)
    });
  }
  for (const d of worldRecentDrops.slice(0, 12)) {
    items.push({
      ts: Number(d.createdAt) || 0,
      kind: 'drop',
      text: `💣 ${d.buyerName} dropped ${d.itemName} ($${d.price}) on ${d.targetHandle}`,
      time: formatRelativeTime(d.createdAt)
    });
  }

  items.sort((a, b) => b.ts - a.ts);

  if (!items.length) {
    el.innerHTML = '<div class="hint">No war events or viewer drops recorded yet.</div>';
    return;
  }

  el.innerHTML = items
    .slice(0, 30)
    .map(
      (it) => `
      <div class="log-entry ${it.kind}">
        <div>${escapeHtml(it.text)}</div>
        ${it.time ? `<span class="log-time">${escapeHtml(it.time)}</span>` : ''}
      </div>
    `
    )
    .join('');
}

function renderIntelCities() {
  const el = $('intel-tab-cities');
  if (!el) return;

  const unlocked = worldHubs.filter((h) => h.unlocked !== false);
  const locked = worldHubs.filter((h) => h.unlocked === false);

  const renderHubRow = (h, isLocked) => {
    const owner = h.ownerFactionId ? worldFactions[h.ownerFactionId] : null;
    const ownerCol = owner ? safeColor(owner.color) : '#64748b';
    return `
      <div class="city-row ${isLocked ? 'locked' : ''}" data-hx="${h.x}" data-hy="${h.y}" data-locked="${isLocked ? '1' : '0'}">
        <div>
          <div style="font-weight:700; font-size:12px;">${isLocked ? '🔒 ' : '🏙️ '}${escapeHtml(h.name)}</div>
          <div class="hint" style="font-size:10.5px;">${escapeHtml(h.desc || '')}</div>
        </div>
        <span style="color:${ownerCol}; font-weight:700; font-size:11px; text-align:right;">
          ${isLocked ? 'Stormwall' : escapeHtml(owner ? owner.name : 'Neutral')}
        </span>
      </div>
    `;
  };

  let html = '';
  if (unlocked.length) {
    html += `<div class="micro-label">Unlocked City Hubs (${unlocked.length}) — Click to Fly</div>`;
    html += unlocked.map((h) => renderHubRow(h, false)).join('');
  }
  if (locked.length) {
    html += `<div class="micro-label" style="margin-top:8px;">Locked Behind Stormwall (${locked.length})</div>`;
    html += locked.map((h) => renderHubRow(h, true)).join('');
  }
  if (!html) html = '<div class="hint">No City Hubs on this theater.</div>';

  el.innerHTML = html;
  el.querySelectorAll('.city-row').forEach((row) => {
    row.onclick = () => {
      if (row.dataset.locked === '1') return;
      scene.flyToGrid(Number(row.dataset.hx), Number(row.dataset.hy), 6.2);
    };
  });
}

function renderIntelDrawer() {
  renderWarTicker();
  if (!isIntelOpen()) return;
  if (activeIntelTab === 'roster') renderIntelRoster();
  else if (activeIntelTab === 'log') renderIntelLog();
  else if (activeIntelTab === 'cities') renderIntelCities();
}

function setIntelTab(tab) {
  activeIntelTab = tab;
  document.querySelectorAll('.drawer-tab[data-intel-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.intelTab === tab);
  });
  $('intel-tab-roster').classList.toggle('hidden', tab !== 'roster');
  $('intel-tab-log').classList.toggle('hidden', tab !== 'log');
  $('intel-tab-cities').classList.toggle('hidden', tab !== 'cities');
  renderIntelDrawer();
}

function toggleIntelDrawer(forceState = null, openToTab = null) {
  const drawer = $('intel-drawer');
  const next = forceState != null ? forceState : !drawer.classList.contains('open');
  drawer.classList.toggle('open', next);
  $('cta-intel').classList.toggle('btn-active', next);
  if (next) {
    $('admin-drawer').classList.remove('open');
    $('profile-popover').classList.add('hidden');
    if (openToTab) setIntelTab(openToTab);
    else renderIntelDrawer();
  }
  renderWarTicker();
}

// --- 7. Admin Slide-Over Drawer ---
function renderAdminDrawer() {
  if (!isAdmin) return;
  const toggleBtn = $('admin-god-toggle');
  toggleBtn.textContent = `⚡ Admin God Mode: ${adminMode ? 'ON' : 'OFF'}`;
  toggleBtn.classList.toggle('btn-admin-on', adminMode);

  const effFac = worldFactions[getEffectiveFactionId()];
  $('admin-acting-label').textContent = adminMode
    ? `Acting as: ${effFac?.name || '—'} (Click any faction on scoreboard to switch)`
    : 'Enable God Mode to place walls, turrets, bots, or surges for any faction.';

  $('admin-pause-btn').textContent = isPaused ? '▶ Resume Sim' : '⏸ Pause Sim';
  $('admin-resolve-btn').classList.toggle('hidden', !currentProposal);

  const override = worldCampaign?.frontierOverride;
  const activeStage = override == null ? 'auto' : String(override);
  $('frontier-stage-btns').querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('btn-active', btn.dataset.stage === activeStage);
  });

  const dayInput = $('admin-day-input');
  if (dayInput && document.activeElement !== dayInput) {
    dayInput.value = String(worldCampaign?.day || 1);
  }

  const stripeBadge = $('admin-stripe-mode');
  if (stripeBadge) {
    stripeBadge.textContent = worldStripeEnabled ? 'Stripe LIVE' : 'Beta Credits';
    stripeBadge.className = `rev-mode-badge ${worldStripeEnabled ? 'live' : 'beta'}`;
  }

  const gross = readRevDollars(worldRevenueSummary, ['grossCents', 'totalGrossCents', 'gross_cents'], ['gross', 'grossDollars']);
  const streamersOwed = readRevDollars(
    worldRevenueSummary,
    ['streamerPayoutsCents', 'streamersOwedCents', 'streamerOwedCents', 'streamerPayoutCents', 'streamerCents', 'streamers_owed_cents'],
    ['streamersOwed', 'streamerOwed', 'streamers']
  );
  const poolCut = readRevDollars(
    worldRevenueSummary,
    ['prizePoolCents', 'poolCents', 'prize_pool_cents'],
    ['prizePool', 'pool']
  );
  const platformCut = readRevDollars(
    worldRevenueSummary,
    ['platformCents', 'platformCutCents', 'hostCents', 'platform_cents'],
    ['platformCut', 'platform', 'host']
  );
  if ($('admin-rev-gross')) $('admin-rev-gross').textContent = formatUsd(gross);
  if ($('admin-rev-streamers')) $('admin-rev-streamers').textContent = formatUsd(streamersOwed);
  if ($('admin-rev-pool')) $('admin-rev-pool').textContent = formatUsd(poolCut);
  if ($('admin-rev-platform')) $('admin-rev-platform').textContent = formatUsd(platformCut);
}

function toggleAdminDrawer(forceState = null) {
  if (!isAdmin) return;
  const drawer = $('admin-drawer');
  const next = forceState != null ? forceState : !drawer.classList.contains('open');
  drawer.classList.toggle('open', next);
  if (next) {
    toggleIntelDrawer(false);
    $('profile-popover').classList.add('hidden');
    renderAdminDrawer();
  }
}

// --- 9. Slim Bottom Map Navigation Bar (Dynamic Regions) ---
function renderRegionButtons() {
  const wrap = $('region-btns');
  if (!wrap) return;
  const regions = worldMap?.regions || [];
  wrap.innerHTML = regions
    .map(
      (r, idx) =>
        `<button type="button" data-region-idx="${idx}">${escapeHtml(r.label || r.id)}</button>`
    )
    .join('');

  wrap.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      const reg = regions[Number(btn.dataset.regionIdx)];
      if (!reg) return;
      if (typeof scene.flyToCenter === 'function') {
        scene.flyToCenter(reg.center, reg.zoom);
      } else if (typeof scene.flyToRegion === 'function') {
        scene.flyToRegion(reg.id);
      }
    };
  });
}

// --- Login, Chat, Diplomacy & Vote Modal Renderers ---
function renderLoginFactions() {
  const sel = $('faction-select');
  if (!sel) return;
  const prev = sel.value || 'auto';
  const opts = Object.values(worldFactions)
    .map((f) => {
      const count = worldPlayers.filter((p) => p.faction_id === f.id).length;
      return `<option value="${f.id}">${escapeHtml(f.name)} (${count} members)</option>`;
    })
    .join('');
  sel.innerHTML = '<option value="auto">Auto-Assign (Balanced)</option>' + opts;
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

function renderChatTargetSelect() {
  const sel = $('chat-target-select');
  if (!sel) return;
  const prev = sel.value;
  const streamers = worldPlayers.filter((p) => p.role === 'streamer');
  sel.innerHTML = streamers.length
    ? streamers
        .map(
          (p) =>
            `<option value="${escapeHtml(p.handle)}">${escapeHtml(p.handle)}${
              p.swarmActive ? ' [SWARM ON]' : ''
            }</option>`
        )
        .join('')
    : '<option value="">No streamer nodes deployed</option>';

  if (prev && streamers.some((p) => p.handle === prev)) sel.value = prev;
  else if (me && me.role === 'streamer') sel.value = me.handle;
}

function renderMergeTargets() {
  const sel = $('merge-target-select');
  if (!sel) return;
  const sourceId = getEffectiveFactionId();
  const candidates = getActiveFactions().filter((f) => f.id !== sourceId);
  sel.innerHTML = candidates.length
    ? candidates.map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('')
    : '<option value="">No other active factions</option>';
}

function renderProposal() {
  const modal = $('vote-modal');
  const miniPill = $('vote-mini-pill');
  const adminResolveBtn = $('vote-admin-resolve-btn');

  if ($('admin-resolve-btn')) {
    $('admin-resolve-btn').classList.toggle('hidden', !currentProposal);
  }

  if (!currentProposal) {
    modal.classList.add('hidden');
    miniPill.classList.add('hidden');
    voteMinimized = false;
    return;
  }

  const p = currentProposal;
  const secs = Math.max(0, Math.ceil((p.endsAt - Date.now()) / 1000));
  const facNames = p.affectedFactions.map((id) => worldFactions[id]?.name || `#${id}`).join(' + ');

  miniPill.textContent = `🗳️ ${p.type} Vote (${secs}s) — Click to Open`;
  miniPill.classList.toggle('hidden', !voteMinimized);
  modal.classList.toggle('hidden', voteMinimized);

  $('vote-title').textContent = p.type === 'SPLIT' ? `⚡ Schism Vote: ${facNames}` : `🤝 Merge Vote: ${facNames}`;
  $('vote-desc').textContent = `Proposed by ${p.initiatorHandle}`;
  $('vote-timer').textContent = `${secs}s remaining`;

  const canVote = Boolean(me && p.affectedFactions.includes(me.faction_id));
  const myVote = me ? p.votes?.[me.id] : null;
  const optsEl = $('vote-options');

  if (canVote) {
    const choices =
      p.type === 'MERGE'
        ? [
            { label: `YES — Unite as "${p.options[0]}"`, val: p.options[0] },
            { label: 'NO — Reject Merge', val: '__NO__' }
          ]
        : [
            ...p.options.map((opt) => ({ label: `Splinter into "${opt}"`, val: opt })),
            { label: 'STAY LOYAL (Reject Split)', val: '__STAY__' }
          ];

    optsEl.innerHTML = choices
      .map(
        (c) =>
          `<button type="button" class="vote-btn ${myVote === c.val ? 'btn-active' : ''}" data-val="${escapeHtml(c.val)}">${escapeHtml(c.label)}</button>`
      )
      .join('');

    optsEl.querySelectorAll('.vote-btn').forEach((btn) => {
      btn.onclick = () => socket.emit('castVote', { choice: btn.dataset.val });
    });
  } else {
    optsEl.innerHTML = '<div class="hint">Spectating vote (your faction is not part of this vote).</div>';
  }

  const castCount = Object.keys(p.votes || {}).length;
  const eligible = p.eligibleTotal || 0;
  $('vote-status').textContent = `${castCount} / ${eligible} eligible member(s) voted. Majority / quorum required.`;
  adminResolveBtn.classList.toggle('hidden', !isAdmin);
}

// --- Frontier Sync Helper ---
function syncFrontier(nextFrontier) {
  if (!nextFrontier) return;
  worldFrontier = nextFrontier;
  const key = `${nextFrontier.stage}:${nextFrontier.unlockPct}:${nextFrontier.fullMap}`;
  if (key !== lastFrontierKey) {
    lastFrontierKey = key;
    if (typeof scene.updateFrontier === 'function') {
      scene.updateFrontier(worldFrontier);
    }
  }
}

// --- Apply World Metadata ---
function applyMeta(payload) {
  if (payload.map) {
    const prevMapId = worldMap?.id;
    const prevRegionsLen = worldMap?.regions?.length || 0;
    worldMap = { ...worldMap, ...payload.map };
    document.title = `Netwar Ground War // ${worldMap.name}`;
    if (prevMapId !== worldMap.id || prevRegionsLen !== (worldMap.regions?.length || 0)) {
      renderRegionButtons();
    }
  }

  if (payload.mapPresets && $('map-preset-select')) {
    $('map-preset-select').innerHTML = payload.mapPresets
      .map(
        (m) =>
          `<option value="${escapeHtml(m.id)}" ${m.id === worldMap.id ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
      )
      .join('');
  }

  if (payload.pacing) worldPacing = payload.pacing;
  if (payload.pacingPresets && $('pacing-preset-select')) {
    $('pacing-preset-select').innerHTML = payload.pacingPresets
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${p.id === worldPacing ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
      )
      .join('');
  }

  if (payload.campaign) worldCampaign = payload.campaign;
  if (payload.frontier || payload.campaign?.frontier) {
    syncFrontier(payload.frontier || payload.campaign.frontier);
  }
  if (payload.prizePool != null) worldPrizePool = Number(payload.prizePool) || 0;
  if (payload.towerCosts) worldTowerCosts = payload.towerCosts;
  if (payload.structureCaps) worldStructureCaps = payload.structureCaps;
  if (payload.standings) worldStandings = payload.standings;

  if (payload.factions) {
    worldFactions = payload.factions;
    scene.syncColors(worldFactions);
  }

  if (payload.players) {
    worldPlayers = payload.players;
    if (me) {
      const updated = worldPlayers.find((p) => p.id === me.id);
      if (updated) me = updated;
    }
  }

  if (payload.structures) {
    worldStructures = payload.structures;
  }

  if (payload.hubs) {
    worldHubs = payload.hubs;
    scene.renderHubs(worldHubs, worldFactions);
  }

  if (payload.genealogy) worldGenealogy = payload.genealogy;
  if (payload.recentDrops) worldRecentDrops = payload.recentDrops;
  if (payload.pacts) worldPacts = payload.pacts;
  if (Array.isArray(payload.bounties)) worldBounties = payload.bounties;
  if ('stripeEnabled' in payload) worldStripeEnabled = Boolean(payload.stripeEnabled);
  if (payload.revenueSummary) worldRevenueSummary = payload.revenueSummary;
  currentProposal = payload.proposal || null;

  renderBroadcastBar();
  renderScoreboard(true);
  renderTopActions();
  renderActionDock();
  renderIntelDrawer();
  renderAdminDrawer();
  renderLoginFactions();
  renderChatTargetSelect();
  renderMergeTargets();
  renderProposal();
}

// --- 1-Second Live Countdown Ticker ---
setInterval(() => {
  if (worldSafezone) renderBroadcastBar();
  if (worldClashes.length) renderClashBroadcast();
  if (currentProposal) renderProposal();
  if (me && !me.hasFlag) renderProfilePopover();
  if (scene.getCameraMode() === 'ground') updatePovButtonUI();
}, 1000);

// --- Socket.IO Event Listeners ---
socket.on('init', (payload) => {
  isAdmin = Boolean(payload.isAdmin);
  isPaused = Boolean(payload.paused);
  if (payload.factions) {
    worldFactions = payload.factions;
    scene.syncColors(worldFactions);
  }
  if (payload.frontier || payload.campaign?.frontier) {
    worldFrontier = payload.frontier || payload.campaign.frontier;
    lastFrontierKey = `${worldFrontier.stage}:${worldFrontier.unlockPct}:${worldFrontier.fullMap}`;
  }

  scene.buildWorld({
    W: payload.W,
    H: payload.H,
    bounds: payload.map?.bounds,
    defaultView: payload.map?.defaultView,
    totalLandCells: payload.map?.totalLandCells || payload.totalLandCells || 1,
    playableLandCells: payload.map?.playableLandCells || payload.totalLandCells || 1,
    hubs: payload.hubs,
    factions: worldFactions,
    frontier: worldFrontier
  });

  if (!payload.kickConfigured && $('kick-login-link')) {
    $('kick-login-link').classList.add('hidden');
  }

  if (payload.kickUser) {
    $('kick-login-link')?.classList.add('hidden');
    const ks = $('kick-status');
    if (ks) {
      ks.classList.remove('hidden');
      ks.textContent = `Kick.com connected: ${payload.kickUser.username}`;
    }
    if ($('handle-input') && !$('handle-input').value) {
      $('handle-input').value = payload.kickUser.username;
    }
  }

  worldSafezone = payload.safezone || null;
  worldClashes = payload.clashes || [];
  worldCrates = payload.crates || [];
  worldJammers = payload.jammers || [];
  worldTroopers = payload.troopers || [];
  if (payload.pacts) worldPacts = payload.pacts;
  if (payload.structures) {
    worldStructures = payload.structures;
    scene.renderStructures(worldStructures, worldFactions);
  }

  applyMeta(payload);
  renderRegionButtons();
  scene.updateSafezone(worldSafezone);
  scene.renderCrates(worldCrates);
  scene.renderJammers(worldJammers);
  scene.renderTroopers(worldTroopers, worldFactions);
  renderBroadcastBar();
  renderClashBroadcast();

  // Handle Kick OAuth redirect params (?deploy=1 or ?auth_err=...)
  const params = new URLSearchParams(window.location.search);
  if (params.get('auth_err')) {
    showToast(`Auth notice: ${params.get('auth_err').replace(/_/g, ' ')}`);
  } else if (params.get('deploy') === '1' && !me) {
    $('login-modal').classList.remove('hidden');
  }
});

socket.on('metaUpdate', (payload) => applyMeta(payload));

socket.on('tick', (data) => {
  const total = scene.W * scene.H;
  if (!tickOozeBuf || tickOozeBuf.length !== total) {
    tickOozeBuf = new Uint8Array(total);
    tickFacBuf = new Uint16Array(total);
  }
  tickOozeBuf.fill(0);
  tickFacBuf.fill(0);

  if (data.sparse) {
    const bytes =
      data.sparse instanceof ArrayBuffer
        ? new Uint8Array(data.sparse)
        : new Uint8Array(data.sparse.buffer, data.sparse.byteOffset, data.sparse.byteLength);
    const view = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));

    for (let i = 0; i < view.length; i += 3) {
      const idx = view[i];
      const facId = view[i + 1];
      const amt = view[i + 2];
      if (idx < total) {
        tickFacBuf[idx] = facId;
        tickOozeBuf[idx] = amt;
      }
    }
  }

  worldCounts = scene.updateOoze(tickOozeBuf, tickFacBuf);

  if (data.structures) {
    worldStructures = data.structures;
    scene.renderStructures(worldStructures, worldFactions);
  }

  if (data.streamers) {
    scene.renderStreamers(data.streamers, worldFactions);
    for (const s of data.streamers) {
      const idx = worldPlayers.findIndex((p) => p.id === s.id);
      if (idx >= 0) worldPlayers[idx] = s;
    }
    if (me) {
      const mine = data.streamers.find((s) => s.id === me.id);
      if (mine) me = mine;
    }
  }

  if (data.links) scene.renderLinks(data.links, worldFactions);

  if (data.clashes) {
    worldClashes = data.clashes;
    scene.renderClashes(worldClashes, data.streamers || []);
    renderClashBroadcast();
  }

  if (data.safezone) {
    worldSafezone = data.safezone;
    scene.updateSafezone(worldSafezone);
  }

  if (data.crates) {
    worldCrates = data.crates;
    scene.renderCrates(worldCrates);
  }

  if (data.jammers) {
    worldJammers = data.jammers;
    scene.renderJammers(worldJammers);
  }

  if (data.troopers) {
    worldTroopers = data.troopers;
    if (myTrooper) {
      const updated = worldTroopers.find((t) => t.id === myTrooper.id);
      if (updated) myTrooper = updated;
    }
    scene.renderTroopers(worldTroopers, worldFactions);
  }

  if (data.hubs) {
    worldHubs = data.hubs;
    scene.renderHubs(worldHubs, worldFactions);
    if (isIntelOpen() && activeIntelTab === 'cities') renderIntelCities();
  }

  if (data.standings) {
    worldStandings = data.standings;
    // Keep war_chest synced on worldFactions from standings for smooth dock/identity badges
    for (const s of data.standings) {
      if (worldFactions[s.id]) {
        worldFactions[s.id].war_chest = s.warChest;
        worldFactions[s.id].war_score = s.warScore;
        worldFactions[s.id].flags_captured = s.flagsCaptured;
      }
    }
  }

  if (data.campaign) {
    worldCampaign = data.campaign;
    if (data.campaign.frontier) syncFrontier(data.campaign.frontier);
  }
  if (Array.isArray(data.bounties)) {
    worldBounties = data.bounties;
  }
  if (data.revenueSummary) {
    worldRevenueSummary = data.revenueSummary;
    if (isAdmin && $('admin-drawer')?.classList.contains('open')) renderAdminDrawer();
  }

  renderBroadcastBar();
  renderScoreboard(false);
  if (me || myTrooper) {
    renderTopActions();
    renderActionDock();
  }
  if (me) {
    updateGpsDockButton();
  }

  // Auto-exit Ground POV cleanly if followed target despawns / disappears for >3 ticks
  if (scene.getCameraMode() === 'ground' && !isStreamerGroundLocked()) {
    const tid = scene.getPovTargetId();
    const sList = data.streamers || scene.lastRenderState?.streamers || worldPlayers;
    const tList = data.troopers || worldTroopers;
    const found =
      tid != null &&
      (sList.some((s) => String(s.id) === String(tid)) || tList.some((t) => String(t.id) === String(tid)));
    if (!found) {
      povMissingTicks++;
      if (povMissingTicks > 3) {
        povMissingTicks = 0;
        if (exitToBirdseye()) {
          showToast('🛰️ Target left the field — returned to Satellite View');
        }
      }
    } else {
      povMissingTicks = 0;
    }
  } else {
    povMissingTicks = 0;
  }

  if (scene.getCameraMode() === 'ground') {
    updatePovButtonUI();
    renderGroundCompass(scene.map.getBearing());
    renderGroundRadar(scene.map.getBearing());
  }
});

socket.on('irlAck', (ack) => {
  if (!ack?.ok) {
    if (ack?.reason) showToast(ack.reason);
    return;
  }
  if (ack.marchingDistanceCells > 8) {
    const miles = Math.round(ack.marchingDistanceCells * 13.7);
    showToast(`📡 GPS locked! Your character is slow-marching ~${miles} mi across the map to reach you.`);
  } else if (!ack.inFrontier) {
    showToast(`📡 GPS locked outside Stormwall — Hybrid Boost (${ack.irlBoost}x) active!`);
  }
  updateGpsDockButton();
});

socket.on('chatPulse', (pulse) => {
  const p = worldPlayers.find((pl) => pl.id === pulse.playerId);
  const col = safeColor(worldFactions[pulse.factionId]?.color, '#38bdf8');
  if (p && p.x != null && p.y != null) {
    scene.spawnChatPulse(p.x, p.y, col);
  }
});

socket.on('mapEffect', (ev) => {
  if (ev && typeof scene.spawnEffect === 'function') {
    scene.spawnEffect(ev);
  }
});

socket.on('toast', (msg) => showToast(msg));

socket.on('pauseState', (paused) => {
  isPaused = Boolean(paused);
  renderAdminDrawer();
  showToast(isPaused ? '⏸ Simulation Paused' : '▶ Simulation Resumed');
});

socket.on('factionSecret', ({ modInviteCode }) => {
  myModInviteCode = modInviteCode || null;
  renderProfilePopover();
});

socket.on('trooperJoined', (trooper) => {
  myTrooper = trooper;
  const idx = worldTroopers.findIndex((t) => t.id === trooper.id);
  if (idx >= 0) worldTroopers[idx] = trooper;
  else worldTroopers.push(trooper);
  $('login-modal').classList.add('hidden');
  $('swarm-modal')?.classList.add('hidden');
  renderTopActions();
  renderActionDock();
  enterGroundPov(trooper, { locked: false });
  const withText = trooper.joinedStreamer ? ` with ${trooper.joinedStreamer}` : '';
  showToast(`🪖 Enlisted as ${trooper.handle}${withText}! WASD / click to raid (+${trooper.gooPerEmit || 1} goo / ${trooper.emitIntervalSec || 4}s)`);
});

socket.on('trooperStealthState', ({ stealth } = {}) => {
  if (myTrooper) {
    myTrooper.stealth = Boolean(stealth);
    renderActionDock();
    updatePovButtonUI();
  }
});

socket.on('trooperLeft', ({ reason } = {}) => {
  myTrooper = null;
  if (scene.getCameraMode() === 'ground' && !me) {
    exitToBirdseye();
  }
  renderTopActions();
  renderActionDock();
  if (reason) showToast(reason);
});

socket.on('loggedIn', (player) => {
  myTrooper = null;
  me = player;
  const existingIdx = worldPlayers.findIndex((p) => p.id === player.id);
  if (existingIdx >= 0) worldPlayers[existingIdx] = player;
  else worldPlayers.push(player);
  if (!adminFactionId) adminFactionId = player.faction_id;
  $('login-modal').classList.add('hidden');

  if (me.role === 'mod') selectTool('wall');
  else selectTool('moveStreamer');

  renderTopActions();
  renderActionDock();
  renderScoreboard(true);
  renderChatTargetSelect();
  renderMergeTargets();
  renderProposal();

  if (me.role === 'streamer' && me.x != null && me.y != null) {
    // Players lock onto the ground in First-Person POV (SafeZone / Hunger Games asymmetry!)
    if (!povAutoEntered) {
      povAutoEntered = true;
      enterGroundPov(me, { locked: isStreamerGroundLocked() });
      showToast(`👁️ Boots on the ground as ${player.handle}! Ask Chat & Faction Mods for Satellite Intel.`);
    } else {
      showToast(`Deployed as ${player.handle} (STREAMER)`);
    }
  } else {
    showToast(`Deployed as ${player.handle} (MOD) — Satellite Mission Control View`);
  }
});

socket.on('roundWon', ({ winner, summary, pct, mapName, resetInSec }) => {
  const modal = $('victory-modal');
  if (!modal) return;
  const col = safeColor(winner?.color, '#fbbf24');
  $('victory-title').textContent = `${winner?.name || 'FACTION'} WON ${(mapName || worldMap.name).toUpperCase()}!`;
  $('victory-title').style.color = col;
  $('victory-sub').textContent = summary || `Controlled ${pct ?? ''}% of the theater.`;
  $('victory-timer').textContent = `Next season starts automatically in ${resetInSec ?? 15}s...`;
  modal.classList.remove('hidden');
});

socket.on('roundReset', () => {
  $('victory-modal').classList.add('hidden');
  showToast('🔄 New season started!');
});

// --- Helper for Binding Clicks ---
const onClick = (id, fn) => {
  const el = $(id);
  if (el) el.onclick = fn;
};

// --- Broadcast Bar & Clash Bar Interactions ---
const flyFrontier = () => {
  if (typeof scene.flyToFrontier === 'function') {
    scene.flyToFrontier();
  } else if (worldMap?.defaultView && typeof scene.flyToCenter === 'function') {
    scene.flyToCenter(worldMap.defaultView.center, worldMap.defaultView.zoom);
  }
};

const flyHotzone = () => {
  if (worldSafezone && worldSafezone.x != null) {
    scene.flyToGrid(worldSafezone.x, worldSafezone.y, 5.4);
  } else {
    showToast('No active Hotzone right now.');
  }
};

onClick('bc-frontier-seg', flyFrontier);
onClick('bc-hotzone-seg', flyHotzone);
onClick('bc-crate-pill', () => {
  if (!worldCrates || !worldCrates.length) return;
  if (isStreamerGroundLocked()) {
    showToast('📦 Supply Crate active — follow the golden sky beacon on your compass & horizon!');
    return;
  }
  const c = worldCrates[0];
  scene.flyToGrid(c.x, c.y, 6.8);
});

onClick('bc-bounty-pill', () => {
  const activeBounties = getActiveBountiesSorted();
  if (!activeBounties.length) {
    window.open('/shop?tab=bounty', '_blank', 'noopener');
    return;
  }
  const top = activeBounties[0];
  const topHandle = String(top.targetHandle || top.target_handle || '');
  const target = worldPlayers.find(
    (p) => p && p.role === 'streamer' && !p.isDecoy && String(p.handle || '').toLowerCase() === topHandle.toLowerCase()
  );
  if (target && target.x != null && target.y != null && !isStreamerGroundLocked()) {
    scene.flyToGrid(target.x, target.y, 6.4);
    showToast(`💀 $${formatMoney(getBountyDollars(top))} Hit Contract on ${target.handle}! Capture their flag to claim 70%.`);
    return;
  }
  const qs = topHandle ? `?tab=bounty&target=${encodeURIComponent(topHandle)}` : '?tab=bounty';
  window.open(`/shop${qs}`, '_blank', 'noopener');
});

onClick('cb-prev-btn', () => {
  activeClashIdx = (activeClashIdx - 1 + worldClashes.length) % Math.max(1, worldClashes.length);
  renderClashBroadcast();
});
onClick('cb-next-btn', () => {
  activeClashIdx = (activeClashIdx + 1) % Math.max(1, worldClashes.length);
  renderClashBroadcast();
});
onClick('cb-fly-btn', () => {
  const c = worldClashes[activeClashIdx];
  if (!c) return;
  const a = worldPlayers.find((p) => p.id === c.aId);
  const b = worldPlayers.find((p) => p.id === c.bId);
  if (a?.x != null && b?.x != null) {
    scene.flyToGrid((a.x + b.x) / 2, (a.y + b.y) / 2, 6.8);
  } else if (a?.x != null) {
    scene.flyToGrid(a.x, a.y, 6.8);
  }
});

// --- Scoreboard Collapse (auto-collapse on mobile) ---
function setScoreboardCollapsed(collapsed) {
  const sb = $('scoreboard');
  sb.classList.toggle('collapsed', collapsed);
  $('sb-collapse-btn').textContent = collapsed ? '▸' : '▾';
}
onClick('sb-collapse-btn', () => {
  setScoreboardCollapsed(!$('scoreboard').classList.contains('collapsed'));
});
if (window.innerWidth <= 960) {
  setScoreboardCollapsed(true);
}

// --- Dedicated Viewer Trooper Streamer-Search Modal ---
let swarmSelectedStreamerId = null;
let swarmSelectedFactionId = null;

function renderSwarmStreamerList() {
  const listEl = $('swarm-streamer-list');
  const submitBtn = $('swarm-submit-btn');
  if (!listEl) return;

  const q = ($('swarm-search-input')?.value || '').trim().toLowerCase();
  const streamers = worldPlayers
    .filter((p) => p && p.role === 'streamer' && !p.isDecoy)
    .sort((a, b) => {
      const aLive = a.presence === 'live' || a.is_bot ? 1 : 0;
      const bLive = b.presence === 'live' || b.is_bot ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      return String(a.handle || '').localeCompare(String(b.handle || ''));
    });

  const troopCountByFac = {};
  for (const t of worldTroopers || []) {
    troopCountByFac[t.faction_id] = (troopCountByFac[t.faction_id] || 0) + 1;
  }

  const filtered = q
    ? streamers.filter((s) => {
        const facName = (worldFactions[s.faction_id]?.name || '').toLowerCase();
        return String(s.handle || '').toLowerCase().includes(q) || facName.includes(q);
      })
    : streamers;

  if (filtered.length > 0) {
    swarmSelectedFactionId = null;
    if (!filtered.some((s) => s.id === swarmSelectedStreamerId)) {
      swarmSelectedStreamerId = filtered[0].id;
    }

    listEl.innerHTML = filtered
      .map((s) => {
        const fac = worldFactions[s.faction_id];
        const col = safeColor(fac?.color, '#4ade80');
        const isLive = s.presence === 'live' || s.is_bot;
        const tCount = troopCountByFac[s.faction_id] || 0;
        const selected = s.id === swarmSelectedStreamerId ? 'selected' : '';
        return `
          <button type="button" class="swarm-card ${selected}" data-streamer-id="${s.id}" role="option" aria-selected="${Boolean(selected)}">
            <div class="swarm-card-left">
              <span class="swatch" style="background:${col}; color:${col};"></span>
              <div style="min-width:0;">
                <div class="swarm-card-name">${escapeHtml(s.handle)}</div>
                <div class="swarm-card-sub">${escapeHtml(fac?.name || 'Faction')} · 🪖 ${tCount} in swarm</div>
              </div>
            </div>
            <div class="swarm-card-right">
              <span class="swarm-live-pill ${isLive ? '' : 'resting'}">${isLive ? '● LIVE' : '💤 REST'}</span>
            </div>
          </button>
        `;
      })
      .join('');

    listEl.querySelectorAll('.swarm-card[data-streamer-id]').forEach((btn) => {
      btn.onclick = () => {
        swarmSelectedStreamerId = Number(btn.dataset.streamerId);
        renderSwarmStreamerList();
      };
      btn.ondblclick = () => {
        swarmSelectedStreamerId = Number(btn.dataset.streamerId);
        submitSwarmJoin();
      };
    });

    const chosen = filtered.find((s) => s.id === swarmSelectedStreamerId);
    if (submitBtn && chosen) {
      submitBtn.textContent = `🪖 Drop In with ${chosen.handle}`;
    }
    return;
  }

  // Fallback if no streamers match (or zero streamers deployed yet)
  swarmSelectedStreamerId = null;
  if (streamers.length > 0 && q) {
    listEl.innerHTML = `<div class="swarm-empty">No streamer matching "${escapeHtml(q)}". Try another name.</div>`;
    if (submitBtn) submitBtn.textContent = '🪖 Drop Onto Ground';
    return;
  }

  // No streamers deployed yet — let viewer pick any starter faction cleanly
  const facs = Object.values(worldFactions || {});
  if (!facs.some((f) => f.id === swarmSelectedFactionId)) {
    swarmSelectedFactionId = facs[0]?.id ?? 'auto';
  }
  listEl.innerHTML =
    `<div class="hint" style="margin-bottom:2px;">No streamers deployed yet — pick a faction to start raiding:</div>` +
    facs
      .map((f) => {
        const col = safeColor(f.color, '#4ade80');
        const selected = f.id === swarmSelectedFactionId ? 'selected' : '';
        return `
          <button type="button" class="swarm-card ${selected}" data-fac-id="${f.id}">
            <div class="swarm-card-left">
              <span class="swatch" style="background:${col}; color:${col};"></span>
              <div class="swarm-card-name">${escapeHtml(f.name)}</div>
            </div>
            <span class="swarm-live-pill">🪖 ${troopCountByFac[f.id] || 0}</span>
          </button>
        `;
      })
      .join('');

  listEl.querySelectorAll('.swarm-card[data-fac-id]').forEach((btn) => {
    btn.onclick = () => {
      swarmSelectedFactionId = Number(btn.dataset.facId);
      renderSwarmStreamerList();
    };
  });
  if (submitBtn) {
    const f = worldFactions[swarmSelectedFactionId];
    submitBtn.textContent = f ? `🪖 Drop In for ${f.name}` : '🪖 Drop Onto Ground';
  }
}

function submitSwarmJoin() {
  const handle = ($('swarm-handle-input')?.value || '').trim();
  if (swarmSelectedStreamerId != null) {
    socket.emit('joinTrooper', {
      handle: handle || undefined,
      targetStreamerId: swarmSelectedStreamerId
    });
  } else {
    socket.emit('joinTrooper', {
      handle: handle || undefined,
      factionId: swarmSelectedFactionId ?? 'auto'
    });
  }
}

function openSwarmModal() {
  const search = $('swarm-search-input');
  if (search) search.value = '';
  try {
    const savedRef = (localStorage.getItem('netwar_ref') || '').replace(/^@/, '').trim().toLowerCase();
    if (savedRef) {
      const refStreamer = worldPlayers.find(
        (p) => p && p.role === 'streamer' && !p.isDecoy && String(p.handle || '').toLowerCase() === savedRef
      );
      if (refStreamer) swarmSelectedStreamerId = refStreamer.id;
    }
  } catch {
    // ignore storage errors
  }
  renderSwarmStreamerList();
  $('swarm-modal')?.classList.remove('hidden');
  setTimeout(() => search?.focus(), 30);
}

// --- Top-Right CTA & Profile Popover Interactions ---
onClick('cta-swarm', openSwarmModal);
onClick('close-swarm-btn', () => $('swarm-modal')?.classList.add('hidden'));
onClick('swarm-spectate-btn', () => $('swarm-modal')?.classList.add('hidden'));
onClick('swarm-submit-btn', submitSwarmJoin);
if ($('swarm-search-input')) {
  $('swarm-search-input').oninput = renderSwarmStreamerList;
  $('swarm-search-input').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitSwarmJoin();
    }
  };
}
if ($('swarm-handle-input')) {
  $('swarm-handle-input').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitSwarmJoin();
    }
  };
}
onClick('cta-join', () => {
  if ($('role-select')) $('role-select').value = 'streamer';
  syncModCodeVisibility();
  $('login-modal').classList.remove('hidden');
});
onClick('dock-trooper-stealth-btn', () => {
  if (!myTrooper) return;
  socket.emit('toggleTrooperStealth', { stealth: !myTrooper.stealth });
});
onClick('dock-trooper-pov-btn', toggleCameraPov);
onClick('dock-trooper-leave-btn', () => socket.emit('leaveTrooper'));
onClick('cta-identity', () => {
  if (myTrooper && !me) {
    toggleCameraPov();
    return;
  }
  const pop = $('profile-popover');
  const open = pop.classList.contains('hidden');
  pop.classList.toggle('hidden', !open);
  if (open) {
    $('chat-popover').classList.add('hidden');
    document.body.classList.remove('has-chat-popover');
    renderProfilePopover();
  }
});
onClick('pop-close-btn', () => $('profile-popover').classList.add('hidden'));

const togglePresence = () => {
  if (!me || me.role !== 'streamer') return;
  const isLive = Boolean(me.isLive || me.presence === 'live');
  socket.emit('setPresence', { mode: isLive ? 'resting' : 'live' });
};
onClick('pop-presence-btn', togglePresence);
onClick('dock-presence-btn', togglePresence);
onClick('dock-gps-btn', toggleLocalGps);
onClick('fpv-exit-btn', () => {
  exitToBirdseye();
});
onClick('pip-close-btn', () => {
  $('fpv-stream-pip')?.classList.add('hidden');
  if ($('pip-frame-wrap')) {
    $('pip-frame-wrap').innerHTML = '';
    $('pip-frame-wrap').dataset.src = '';
  }
});

onClick('pop-copy-code-btn', async () => {
  if (!myModInviteCode) return;
  try {
    await navigator.clipboard.writeText(myModInviteCode);
    showToast(`Copied Mod Invite Code: ${myModInviteCode}`);
  } catch {
    showToast(`Mod Invite Code: ${myModInviteCode}`);
  }
});

onClick('pop-copy-ref-btn', async () => {
  if (!me?.handle) return;
  const refUrl = `${window.location.origin}/?ref=${encodeURIComponent(me.handle)}`;
  try {
    await navigator.clipboard.writeText(refUrl);
  } catch {
    // clipboard may be blocked in non-HTTPS contexts
  }
  showToast('🔗 Referral link copied! Share in chat to grow your Swarm & earn 20% on Swarm Passes!');
});

onClick('cta-intel', () => toggleIntelDrawer());
onClick('intel-close-btn', () => toggleIntelDrawer(false));
onClick('war-ticker', () => toggleIntelDrawer(true, 'log'));
onClick('cta-help', () => $('help-modal')?.classList.remove('hidden'));
onClick('help-close-btn', () => $('help-modal')?.classList.add('hidden'));
if ($('help-modal')) {
  $('help-modal').onclick = (e) => {
    if (e.target === $('help-modal')) $('help-modal').classList.add('hidden');
  };
}

document.querySelectorAll('.drawer-tab[data-intel-tab]').forEach((btn) => {
  btn.onclick = () => setIntelTab(btn.dataset.intelTab);
});

onClick('cta-admin', () => toggleAdminDrawer());
onClick('admin-close-btn', () => toggleAdminDrawer(false));

// --- Action Dock & Popover Interactions ---
document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.onclick = () => {
    if (btn.disabled) return;
    selectTool(btn.dataset.tool);
  };
});

onClick('dock-chat-btn', () => {
  const pop = $('chat-popover');
  const next = pop.classList.contains('hidden');
  pop.classList.toggle('hidden', !next);
  document.body.classList.toggle('has-chat-popover', next);
  if (next) {
    $('profile-popover').classList.add('hidden');
    renderChatTargetSelect();
  }
});
onClick('chat-close-btn', () => {
  $('chat-popover').classList.add('hidden');
  document.body.classList.remove('has-chat-popover');
});

onClick('chat-connect-btn', () => {
  const platform = $('chat-platform-select').value;
  const channel = $('chat-channel-input').value.trim();
  const targetHandle = $('chat-target-select').value;
  if (!channel) return showToast('Enter a Kick slug/chatroom ID or Twitch channel.');
  socket.emit('connectChat', { platform, channel, targetHandle });
});

onClick('chat-swarm-btn', () => {
  const targetHandle = $('chat-target-select').value;
  if (!targetHandle) return showToast('Deploy a streamer node first.');
  const target = worldPlayers.find((p) => p.handle === targetHandle);
  socket.emit('toggleChatSwarm', { targetHandle, enable: !target?.swarmActive, rate: 5 });
});

onClick('chat-test-btn', () => {
  const targetHandle = $('chat-target-select').value;
  if (!targetHandle) return showToast('Deploy a streamer node first.');
  socket.emit('sendTestChat', { targetHandle, username: me?.handle || 'Viewer', text: 'GOO BOOST!!' });
});

// --- Diplomacy Modal ---
function renderPactPane() {
  const facId = getEffectiveFactionId();
  const statusEl = $('pact-status-box');
  const sel = $('pact-target-select');
  const breakBtn = $('pact-break-btn');
  if (!statusEl || !sel || !breakBtn) return;

  const active = (worldPacts?.active || []).find((p) => p.facA === facId || p.facB === facId);
  const incoming = (worldPacts?.pending || []).filter((p) => p.toFacId === facId);

  if (active) {
    const partnerId = active.facA === facId ? active.facB : active.facA;
    const partnerName = worldFactions[partnerId]?.name || `Faction #${partnerId}`;
    const hrs = Math.max(1, Math.ceil((active.expiresAt - Date.now()) / 3_600_000));
    statusEl.innerHTML = `<strong style="color:#4ade80;">🤝 Active Pact with ${escapeHtml(partnerName)}</strong> (${hrs}h remaining)`;
    breakBtn.classList.remove('hidden');
  } else if (incoming.length) {
    const fromNames = incoming.map((o) => worldFactions[o.fromFacId]?.name || `#${o.fromFacId}`).join(', ');
    statusEl.innerHTML = `<strong style="color:#fbbf24;">📨 Incoming Pact Offer from: ${escapeHtml(fromNames)}</strong> — select them below to accept!`;
    breakBtn.classList.add('hidden');
  } else {
    statusEl.textContent = 'No active Coalition Pact.';
    breakBtn.classList.add('hidden');
  }

  const candidates = getActiveFactions().filter((f) => f.id !== facId);
  sel.innerHTML = candidates.length
    ? candidates.map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('')
    : '<option value="">No other active factions</option>';
}

function setDiploTab(tab) {
  activeDiploTab = tab;
  document.querySelectorAll('[data-diplo-tab]').forEach((btn) => {
    btn.classList.toggle('btn-active', btn.dataset.diploTab === tab);
  });
  $('diplo-pane-betray').classList.toggle('hidden', tab !== 'betray');
  $('diplo-pane-pact')?.classList.toggle('hidden', tab !== 'pact');
  $('diplo-pane-split').classList.toggle('hidden', tab !== 'split');
  $('diplo-pane-merge').classList.toggle('hidden', tab !== 'merge');
  if (tab === 'pact') renderPactPane();
}

onClick('dock-diplo-btn', () => {
  if (!me) return showToast('Deploy a node first.');
  $('chat-popover').classList.add('hidden');
  document.body.classList.remove('has-chat-popover');
  renderMergeTargets();
  renderPactPane();
  setDiploTab(activeDiploTab);
  $('diplomacy-modal').classList.remove('hidden');
});
onClick('diplo-close-btn', () => $('diplomacy-modal').classList.add('hidden'));

document.querySelectorAll('[data-diplo-tab]').forEach((btn) => {
  btn.onclick = () => setDiploTab(btn.dataset.diploTab);
});

if ($('pact-form')) {
  $('pact-form').onsubmit = (e) => {
    e.preventDefault();
    const targetFactionId = Number($('pact-target-select').value);
    if (!targetFactionId) return showToast('Select a faction for a Coalition Pact.');
    socket.emit('proposePact', {
      targetFactionId,
      adminMode,
      adminFactionId: getEffectiveFactionId()
    });
    $('diplomacy-modal').classList.add('hidden');
  };
}
onClick('pact-break-btn', () => {
  socket.emit('breakPact', { adminMode, adminFactionId: getEffectiveFactionId() });
  $('diplomacy-modal').classList.add('hidden');
});

$('diplo-pane-betray').onsubmit = (e) => {
  e.preventDefault();
  const newFactionName = $('betray-name-input').value.trim();
  if (!newFactionName) return showToast('Enter a rebel faction name.');
  socket.emit('executeBetrayal', { newFactionName, adminMode });
  $('betray-name-input').value = '';
  $('diplomacy-modal').classList.add('hidden');
};

$('diplo-pane-split').onsubmit = (e) => {
  e.preventDefault();
  const raw = $('split-names-input').value.trim();
  const splinterNames = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (splinterNames.length < 2) return showToast('Enter at least 2 comma-separated splinter names.');
  socket.emit('proposeSplit', { splinterNames, adminMode, adminFactionId: getEffectiveFactionId() });
  $('split-names-input').value = '';
  $('diplomacy-modal').classList.add('hidden');
};

$('diplo-pane-merge').onsubmit = (e) => {
  e.preventDefault();
  const targetFactionId = Number($('merge-target-select').value);
  const mergedName = $('merge-name-input').value.trim();
  if (!targetFactionId) return showToast('Select a target faction to merge with.');
  if (!mergedName) return showToast('Enter a united faction name.');
  socket.emit('proposeMerge', {
    targetFactionId,
    mergedName,
    adminMode,
    adminFactionId: getEffectiveFactionId()
  });
  $('merge-name-input').value = '';
  $('diplomacy-modal').classList.add('hidden');
};

// --- Admin Drawer Controls ---
onClick('admin-god-toggle', () => {
  adminMode = !adminMode;
  if (adminMode && !adminFactionId) adminFactionId = getEffectiveFactionId();
  socket.emit('setAdminGodMode', { enabled: adminMode });
  if (scene.getCameraMode() === 'ground' && me?.role === 'streamer') {
    enterGroundPov(me, { immediate: true, locked: isStreamerGroundLocked() });
  }
  renderTopActions();
  renderScoreboard(true);
  renderActionDock();
  renderAdminDrawer();
  showToast(adminMode ? '⚡ Admin God Mode ON (Satellite View & Unfiltered Intel unlocked)' : 'Admin God Mode OFF');
});

onClick('map-switch-btn', () => {
  const presetId = $('map-preset-select').value;
  openConfirmModal(
    'Switch Active Theater?',
    `Switch the live map to "${presetId}"? Current goo, walls, and structures will be cleared.`,
    'Switch Map',
    () => socket.emit('switchMap', { presetId })
  );
});

onClick('pacing-switch-btn', () => {
  const pacingId = $('pacing-preset-select').value;
  socket.emit('switchPacing', { pacingId });
});

$('frontier-stage-btns').querySelectorAll('button').forEach((btn) => {
  btn.onclick = () => {
    const raw = btn.dataset.stage;
    const stage = raw === 'auto' ? 'auto' : Number(raw);
    socket.emit('setFrontierOverride', { stage });
  };
});

onClick('admin-day-btn', () => {
  const day = Math.max(1, Math.min(30, Number($('admin-day-input').value) || 1));
  socket.emit('setCampaignDay', { day });
});

onClick('admin-demo-btn', () => socket.emit('spawnDemoBattle'));
onClick('admin-crate-btn', () => socket.emit('spawnCrate'));
onClick('admin-clear-bots-btn', () => socket.emit('clearBots'));
onClick('admin-donate-btn', () => {
  socket.emit('donateWarChest', { adminMode: true, adminFactionId: getEffectiveFactionId() });
  showToast('+$100 added to Faction War Chest!');
});
onClick('admin-pause-btn', () => socket.emit('togglePause'));
onClick('admin-resolve-btn', () => socket.emit('forceResolveProposal'));
onClick('vote-admin-resolve-btn', () => socket.emit('forceResolveProposal'));

onClick('admin-reset-btn', () => {
  openConfirmModal(
    'Reset Entire Season?',
    'This clears all bots, goo, walls, turrets, beacons, active clashes, and resets the 30-day campaign clock.',
    'Reset Season',
    () => socket.emit('resetMap')
  );
});

// --- Confirm Modal Buttons ---
onClick('confirm-cancel-btn', closeConfirmModal);
onClick('confirm-ok-btn', () => {
  const fn = pendingConfirmFn;
  closeConfirmModal();
  if (fn) fn();
});

// --- Vote Modal Minimize / Reopen ---
onClick('vote-minimize-btn', () => {
  voteMinimized = true;
  renderProposal();
});
onClick('vote-mini-pill', () => {
  voteMinimized = false;
  renderProposal();
});

// --- Slim Bottom Map Navigation Bar ---
onClick('btn-pov', toggleCameraPov);
onClick('fpv-radar-wrap', () => {
  if (exitToBirdseye()) {
    showToast('🛰️ Satellite Overview');
  }
});

onClick('btn-3d', () => {
  if (scene.getCameraMode() === 'ground') {
    showToast("3D is always ON in Ground POV — press V for Bird's-Eye.");
    return;
  }
  const on = scene.toggle3D();
  $('btn-3d').classList.toggle('btn-active', on);
  $('btn-3d').textContent = on ? '3D' : '2D';
});

onClick('btn-sat', () => {
  const on = scene.toggleSatellite();
  $('btn-sat').classList.toggle('btn-active', on);
});

onClick('btn-sfx', () => {
  const on = sfx.toggle();
  $('btn-sfx').classList.toggle('btn-active', on);
  $('btn-sfx').textContent = on ? '🔊' : '🔇';
});

onClick('btn-fly-frontier', flyFrontier);
onClick('btn-fly-hotzone', flyHotzone);
onClick('btn-fly-me', () => {
  if (myTrooper && !me && myTrooper.x != null && myTrooper.y != null) {
    enterGroundPov(myTrooper, { locked: false });
  } else if (me && me.x != null && me.y != null) {
    if (me.role === 'streamer') {
      enterGroundPov(me, { locked: isStreamerGroundLocked() });
    } else {
      scene.flyToGrid(me.x, me.y, 6.2);
    }
  } else {
    showToast('Deploy as a streamer node or Swarm Trooper first.');
  }
});

// --- Login / Deploy Modal ---
function syncModCodeVisibility() {
  const wrap = $('mod-code-wrap');
  if (!wrap) return;
  const isMod = $('role-select')?.value === 'mod';
  const foundingNew = Boolean($('new-faction-input')?.value.trim());
  wrap.classList.toggle('hidden', !(isMod && !foundingNew));
}
if ($('role-select')) $('role-select').onchange = syncModCodeVisibility;
if ($('new-faction-input')) $('new-faction-input').oninput = syncModCodeVisibility;

onClick('login-submit', () => {
  const handle = $('handle-input').value.trim();
  const role = $('role-select').value;
  const rawFac = $('faction-select').value;
  const factionId = rawFac === 'auto' ? 'auto' : Number(rawFac);
  const newFactionName = $('new-faction-input').value.trim();
  const modInviteCode = $('mod-invite-input')?.value.trim() || '';
  if (role === 'trooper') {
    socket.emit('joinTrooper', { handle: handle || undefined, factionId });
    return;
  }
  if (!handle) return showToast('Enter a handle first.');
  socket.emit('login', { handle, role, factionId, newFactionName, modInviteCode });
});

onClick('close-login-btn', () => $('login-modal').classList.add('hidden'));
onClick('spectate-btn', () => {
  $('login-modal').classList.add('hidden');
  showToast('Spectator Mode — click any faction, clash, or city hub to explore!');
});

// --- Keyboard Hotkeys (Ground POV WASD/Arrows, V toggle, Mod 1-4, Esc) ---
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  if (e.key === 'Escape') {
    if (wallStart) {
      wallStart = null;
      scene.setWallPreview(null);
      updateWallHint();
      showToast('Wall placement cancelled.');
      return;
    }
    if (!$('confirm-modal').classList.contains('hidden')) return closeConfirmModal();
    if ($('help-modal') && !$('help-modal').classList.contains('hidden')) return $('help-modal').classList.add('hidden');
    if (!$('diplomacy-modal').classList.contains('hidden')) return $('diplomacy-modal').classList.add('hidden');
    if ($('swarm-modal') && !$('swarm-modal').classList.contains('hidden')) return $('swarm-modal').classList.add('hidden');
    if (!$('login-modal').classList.contains('hidden')) return $('login-modal').classList.add('hidden');
    if (!$('chat-popover').classList.contains('hidden')) {
      $('chat-popover').classList.add('hidden');
      document.body.classList.remove('has-chat-popover');
      return;
    }
    if (!$('profile-popover').classList.contains('hidden')) return $('profile-popover').classList.add('hidden');
    if ($('admin-drawer')?.classList.contains('open')) return $('admin-drawer').classList.remove('open');
    if ($('intel-drawer')?.classList.contains('open')) return $('intel-drawer').classList.remove('open');
    if (scene.getCameraMode() === 'ground') {
      if (exitToBirdseye()) {
        showToast("🦅 Bird's-Eye Command Map");
      }
    }
    return;
  }

  if (typing) return;

  const lower = e.key.toLowerCase();
  if (lower === 'v') {
    e.preventDefault();
    toggleCameraPov();
    return;
  }

  // First-Person Ground View piloting (W/S March forward/back, A/D or Arrows to look left/right)
  if (scene.getCameraMode() === 'ground') {
    const isOwnStreamer = Boolean(me && me.role === 'streamer' && String(scene.getPovTargetId()) === String(me.id));
    const isOwnTrooper = Boolean(myTrooper && !me && String(scene.getPovTargetId()) === String(myTrooper.id));
    if (lower === 'a' || e.key === 'ArrowLeft') {
      e.preventDefault();
      scene.rotateGroundView(-14);
      return;
    }
    if (lower === 'd' || e.key === 'ArrowRight') {
      e.preventDefault();
      scene.rotateGroundView(14);
      return;
    }
    if ((isOwnStreamer || isOwnTrooper) && (lower === 'w' || e.key === 'ArrowUp' || lower === 's' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const now = performance.now();
      if (now - lastWasdMoveAt < 280) return;
      lastWasdMoveAt = now;
      const step = lower === 'w' || e.key === 'ArrowUp' ? 2.5 : -1.8;
      const dest = scene.getForwardGridTarget(step);
      if (dest) {
        if (isOwnTrooper) {
          socket.emit('moveTrooper', { x: dest.x, y: dest.y, lat: dest.lat, lng: dest.lng });
        } else {
          socket.emit('mapAction', {
            tool: 'moveStreamer',
            x: dest.x,
            y: dest.y,
            lat: dest.lat,
            lng: dest.lng,
            adminMode: false,
            adminFactionId: me.faction_id
          });
        }
      }
      return;
    }
  }

  if (lower === 'g' && myTrooper && !me) {
    e.preventDefault();
    socket.emit('toggleTrooperStealth', { stealth: !myTrooper.stealth });
    return;
  }

  const canUseModTools = Boolean(me?.role === 'mod' || adminMode);
  if (!canUseModTools) return;

  if (e.key === '1') selectTool('wall');
  else if (e.key === '2') selectTool('turret');
  else if (e.key === '3') selectTool('beacon');
  else if (e.key === '4') selectTool('jammer');
  else if (e.key === '5') selectTool('decoy');
  else if (e.key === '6') selectTool('erase');
});

// Close popovers when clicking outside on the map
document.addEventListener('pointerdown', (e) => {
  const profilePop = $('profile-popover');
  if (!profilePop.classList.contains('hidden')) {
    if (!profilePop.contains(e.target) && !$('cta-identity').contains(e.target)) {
      profilePop.classList.add('hidden');
    }
  }
  const chatPop = $('chat-popover');
  if (!chatPop.classList.contains('hidden')) {
    if (!chatPop.contains(e.target) && !$('dock-chat-btn').contains(e.target)) {
      chatPop.classList.add('hidden');
      document.body.classList.remove('has-chat-popover');
    }
  }
});
