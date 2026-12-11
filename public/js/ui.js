import { NetwarScene } from './scene.js';

const socket = io();
const $ = (id) => document.getElementById(id);

let worldFactions = {};
let worldPlayers = [];
let worldCounts = {};
let me = null;
let selectedTool = 'moveStreamer';
let adminMode = false;
let tickOozeBuf = null;
let tickFacBuf = null;

// --- Helpers ---
function getActiveFactions(factions, players) {
  return Object.values(factions).filter((f) =>
    players.some((p) => p.faction_id === f.id)
  );
}

function getAdminFactionId() {
  return Number($('admin-faction')?.value) || me?.faction_id || Number(Object.keys(worldFactions)[0]);
}

function showToast(msg, isError = false) {
  const box = $('toast');
  if (!box) return console.log(isError ? '[ERR]' : '[INFO]', msg);
  box.textContent = msg;
  box.style.background = isError ? '#991b1b' : '#0f172a';
  box.style.borderColor = isError ? '#ef4444' : '#38bdf8';
  box.style.display = 'block';
  clearTimeout(box._t);
  box._t = setTimeout(() => { box.style.display = 'none'; }, 3500);
}

// --- 3D Scene ---
const scene = new NetwarScene((x, y) => {
  if (!me) return;
  socket.emit('mapAction', {
    tool: selectedTool,
    x,
    y,
    adminMode,
    adminFactionId: getAdminFactionId()
  });
});

// --- Renderers ---
function renderLoginFactions() {
  const sel = $('login-faction');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '';
  for (const f of Object.values(worldFactions)) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.name;
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function renderAdminFactions() {
  const sel = $('admin-faction');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '';
  for (const f of Object.values(worldFactions)) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.name;
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function renderMergeTargets() {
  const sel = $('merge-target');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '';
  const myFacId = adminMode ? getAdminFactionId() : me?.faction_id;
  const active = getActiveFactions(worldFactions, worldPlayers).filter(
    (f) => f.id !== myFacId
  );
  for (const f of active) {
    const opt = document.createElement('option');
    opt.value = f.id;
    opt.textContent = f.name;
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function renderLeaderboard() {
  const list = $('leaderboard');
  if (!list) return;
  const active = getActiveFactions(worldFactions, worldPlayers);
  active.sort((a, b) => (worldCounts[b.id] || 0) - (worldCounts[a.id] || 0));

  list.innerHTML = active
    .map((f) => {
      const cells = worldCounts[f.id] || 0;
      const pct = ((cells / Math.max(1, scene.totalLandCells)) * 100).toFixed(1);
      const count = worldPlayers.filter((p) => p.faction_id === f.id).length;
      return `
        <div class="lb-row" style="border-left: 3px solid ${f.color}; padding-left: 8px; margin-bottom: 6px;">
          <div style="display:flex; justify-content:space-between; font-weight:600;">
            <span>${f.name} (${count})</span>
            <span>${pct}%</span>
          </div>
          <div style="font-size:11px; color:#94a3b8;">War Chest: $${f.war_chest || 0}</div>
        </div>
      `;
    })
    .join('');
}

function renderProposal(proposal) {
  const box = $('proposal-box');
  if (!box) return;
  if (!proposal) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  const secs = Math.max(0, Math.ceil((proposal.endsAt - Date.now()) / 1000));
  const canVote = me && proposal.affectedFactions.includes(me.faction_id);
  const myVote = me ? proposal.votes[me.id] : null;

  const buttons = canVote
    ? proposal.options
        .map(
          (opt) =>
            `<button class="vote-btn" data-choice="${opt}" style="margin:4px 4px 0 0; ${
              myVote === opt ? 'outline:2px solid #38bdf8;' : ''
            }">${proposal.type === 'MERGE' ? `YES: ${opt}` : opt}</button>`
        )
        .join('')
    : '<div style="font-size:11px; color:#94a3b8;">Spectating vote...</div>';

  box.style.display = 'block';
  box.innerHTML = `
    <div style="font-weight:700; color:#fbbf24;">${proposal.type} VOTE (${secs}s)</div>
    <div style="font-size:12px; margin:4px 0;">Proposed by ${proposal.initiatorHandle}</div>
    <div>${buttons}</div>
  `;

  box.querySelectorAll('.vote-btn').forEach((btn) => {
    btn.onclick = () => socket.emit('castVote', { choice: btn.dataset.choice });
  });
}

function renderGenealogy(genealogy) {
  const feed = $('event-feed') || $('genealogy-feed');
  if (!feed || !genealogy) return;
  feed.innerHTML = genealogy
    .slice(0, 15)
    .map((e) => `<div style="font-size:11px; margin-bottom:4px; color:#cbd5e1;">${e.message || e}</div>`)
    .join('');
}

function applyMeta(payload) {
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
  if (payload.clips) scene.renderClips(payload.clips, worldFactions);
  if (payload.genealogy) renderGenealogy(payload.genealogy);
  if (payload.prizePool != null && $('prize-pool')) {
    $('prize-pool').textContent = `$${payload.prizePool}`;
  }

  renderLoginFactions();
  renderAdminFactions();
  renderMergeTargets();
  renderLeaderboard();
  renderProposal(payload.proposal || null);
}

// --- Socket Listeners ---
socket.on('init', (payload) => {
  scene.buildWorld({
    W: payload.W,
    H: payload.H,
    terrain: payload.terrain,
    land: payload.land,
    clusters: payload.clusters,
    hubs: payload.hubs
  });

  if (payload.discordUser && $('login-handle') && !$('login-handle').value) {
    $('login-handle').value = payload.discordUser.username;
  }

  applyMeta(payload);
});

socket.on('metaUpdate', (payload) => applyMeta(payload));

socket.on('tick', (data) => {
  const total = scene.W * scene.H;
  if (!tickOozeBuf || tickOozeBuf.length !== total) {
    tickOozeBuf = new Uint8Array(total);
    tickFacBuf = new Uint8Array(total);
  }
  tickOozeBuf.fill(0);
  tickFacBuf.fill(0);

  if (data.sparse) {
    const bytes = data.sparse instanceof ArrayBuffer
      ? new Uint8Array(data.sparse)
      : new Uint8Array(data.sparse.buffer, data.sparse.byteOffset, data.sparse.byteLength);
    const view = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));

    for (let i = 0; i < view.length; i += 2) {
      const idx = view[i];
      const packed = view[i + 1];
      tickFacBuf[idx] = packed >> 8;
      tickOozeBuf[idx] = packed & 0xff;
    }
  }

  worldCounts = scene.updateOoze(tickOozeBuf, tickFacBuf);
  if (data.structures) scene.renderStructures(data.structures, worldFactions);
  if (data.streamers) scene.renderStreamers(data.streamers, worldFactions);
  if (data.hubs) scene.updateHubColors(data.hubs, worldFactions);
  renderLeaderboard();
});

socket.on('clipBeam', (clip) => scene.spawnBeam(clip, worldFactions));
socket.on('toast', (msg) => showToast(msg, false));
socket.on('errorMsg', (msg) => showToast(msg, true));

socket.on('pauseState', (isPaused) => {
  if ($('pause-btn')) $('pause-btn').textContent = isPaused ? 'Resume' : 'Pause';
});

socket.on('loggedIn', (player) => {
  me = player;
  if ($('login-modal')) $('login-modal').style.display = 'none';
  if ($('player-badge')) $('player-badge').textContent = `${player.handle} (${player.role})`;
  renderMergeTargets();
  showToast(`Deployed as ${player.handle}`);
});

// --- UI Controls ---
if ($('login-btn')) {
  $('login-btn').onclick = () => {
    const handle = $('login-handle')?.value.trim();
    const role = $('login-role')?.value || 'streamer';
    const factionId = Number($('login-faction')?.value);
    const newFactionName = $('login-new-faction')?.value.trim() || '';
    if (!handle) return showToast('Enter a handle first.', true);
    socket.emit('login', { handle, role, factionId, newFactionName });
  };
}

document.querySelectorAll('[data-tool]').forEach((btn) => {
  btn.onclick = () => {
    selectedTool = btn.dataset.tool === 'move' ? 'moveStreamer' : btn.dataset.tool;
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  };
});

if ($('split-btn')) {
  $('split-btn').onclick = () => {
    const raw = $('split-names')?.value || '';
    const splinterNames = raw.split(',').map((s) => s.trim()).filter(Boolean);
    socket.emit('proposeSplit', {
      splinterNames,
      adminMode,
      adminFactionId: getAdminFactionId()
    });
  };
}

if ($('merge-btn')) {
  $('merge-btn').onclick = () => {
    const targetFactionId = Number($('merge-target')?.value);
    const mergedName = $('merge-name')?.value.trim();
    socket.emit('proposeMerge', {
      targetFactionId,
      mergedName,
      adminMode,
      adminFactionId: getAdminFactionId()
    });
  };
}

if ($('donate-btn')) {
  $('donate-btn').onclick = () => {
    socket.emit('donateWarChest', { adminMode, adminFactionId: getAdminFactionId() });
  };
}

if ($('toggle-sky')) {
  $('toggle-sky').onchange = (e) => scene.setSkyVisible(e.target.checked);
}

if ($('pause-btn')) {
  $('pause-btn').onclick = () => socket.emit('togglePause');
}

if ($('reset-btn')) {
  $('reset-btn').onclick = () => socket.emit('resetMap');
}

if ($('admin-toggle')) {
  $('admin-toggle').onchange = (e) => {
    adminMode = e.target.checked;
    renderMergeTargets();
  };
}
