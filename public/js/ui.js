import { NetwarScene } from './scene.js';

const socket = io();

// Client State
let factions = {}, players = [], genealogy = [], clips = [], hubs = [];
let noosphereStats = { shares: {}, multipliers: {} };
let myPlayerId = null;
let activeTool = 'moveStreamer';
let currentProposal = null;
let lastCounts = {};
let adminMode = false;
let adminFactionId = 1;
let toastTimer = null;

const world = new NetwarScene((gx, gy) => {
  if (!myPlayerId) return;
  socket.emit('mapAction', { tool: activeTool, x: gx, y: gy, adminMode, adminFactionId });
});

function getMe() {
  return players.find(p => p.id === myPlayerId) || null;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

// Preserves user selection so new factions can always be picked cleanly
function renderLoginDropdown() {
  const sel = document.getElementById('faction-select');
  const prev = sel.value;
  sel.innerHTML = '';
  for (const id of Object.keys(factions)) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = factions[id].name;
    sel.appendChild(opt);
  }
  if (prev && factions[prev]) sel.value = prev;
}

function updateToolPermissions() {
  const me = getMe();
  const isStreamer = me?.role === 'streamer';
  const isMod = me?.role === 'mod';

  document.querySelector('[data-tool="moveStreamer"]').disabled = !isStreamer && !adminMode;
  document.getElementById('bot-streamer-btn').disabled = !adminMode;
  document.querySelector('[data-tool="nullifier"]').disabled = !isMod && !adminMode;
  document.querySelector('[data-tool="shield"]').disabled = !isMod && !adminMode;
  document.querySelector('[data-tool="sprayer"]').disabled = !isMod && !adminMode;
  document.querySelector('[data-tool="erase"]').disabled = !isMod && !adminMode;
}

// Called ONLY on discrete state changes (init / metaUpdate / login / admin toggle)
function renderMetaUI() {
  const me = getMe();
  updateToolPermissions();
  renderLoginDropdown();

  // Keep adminFactionId valid if a faction changed
  if (!factions[adminFactionId] && me) adminFactionId = me.faction_id;

  const list = document.getElementById('faction-list');
  list.innerHTML = '';
  for (const id of Object.keys(factions)) {
    const f = factions[id];
    const isMine = me && me.faction_id === Number(id);
    const isAdminSel = adminMode && adminFactionId === Number(id);

    const div = document.createElement('div');
    div.className = `faction-item ${isAdminSel ? 'admin-selected' : (isMine ? 'mine' : '')}`;
    div.dataset.factionId = id;
    div.innerHTML = `
      <div class="f-top">
        <span><span class="swatch" style="background:${f.color}"></span>${f.name}</span>
        <span class="f-score">Score: 0.0</span>
      </div>
      <div class="f-sub">
        <span class="f-pct">US: 0.0% &bull; Sky: 0%</span>
        <span class="f-meta">1.0x &bull; $${f.war_chest}</span>
      </div>
    `;
    div.onclick = () => {
      if (adminMode) {
        adminFactionId = Number(id);
        renderMetaUI();
      }
    };
    list.appendChild(div);
  }
  updateTickStats(lastCounts);

  const card = document.getElementById('player-card');
  if (me && factions[me.faction_id]) {
    const f = factions[me.faction_id];
    card.innerHTML = `
      <strong>${me.handle}</strong><span class="role-badge">${me.role}</span><br>
      Faction: <span class="swatch" style="background:${f.color}"></span><strong>${f.name}</strong>
    `;
  }

  const clipLog = document.getElementById('clip-log');
  clipLog.innerHTML = clips.length
    ? clips.slice(0, 5).map(c => `<div class="log-item"><strong>${c.author}</strong> [${c.cluster}]: "${c.title}"${c.weight > 1 ? ' (2x Media!)' : ''}</div>`).join('')
    : '<div class="hint">No clips in the 3D cloud yet.</div>';

  const logDiv = document.getElementById('genealogy-log');
  logDiv.innerHTML = genealogy.length
    ? genealogy.slice(0, 6).map(g => `<div class="log-item">${g.summary}</div>`).join('')
    : '<div class="hint">No splits or merges yet.</div>';

  document.getElementById('admin-resolve-btn').style.display = (adminMode && currentProposal) ? 'block' : 'none';
  renderHubList();
  renderVoteModal();
}

// Lightweight 5Hz numeric update — never rebuilds inputs or dropdowns
function updateTickStats(counts) {
  for (const id of Object.keys(factions)) {
    const row = document.querySelector(`.faction-item[data-faction-id="${id}"]`);
    if (!row) continue;
    const f = factions[id];
    const groundPct = ((counts[id] || 0) / world.totalLandCells) * 100;
    const nooPct = (noosphereStats.shares?.[id] || 0) * 100;
    const mult = noosphereStats.multipliers?.[id] || 1.0;
    const score = ((groundPct * nooPct) / 10).toFixed(1);

    row.querySelector('.f-score').textContent = `Score: ${score}`;
    row.querySelector('.f-pct').textContent = `US: ${groundPct.toFixed(1)}% • Sky: ${nooPct.toFixed(0)}%`;
    row.querySelector('.f-meta').textContent = `${mult}x • $${f.war_chest}`;
  }
}

function renderHubList() {
  const el = document.getElementById('hub-list');
  el.innerHTML = hubs.map(h => {
    const owner = h.ownerFactionId && factions[h.ownerFactionId];
    const badge = owner
      ? `<span style="color:${owner.color}; font-weight:700;">${owner.name}</span>`
      : '<span style="color:#64748b;">Neutral</span>';
    return `<div class="hub-pill"><span><strong>${h.name}</strong> (${h.desc})</span>${badge}</div>`;
  }).join('');
}

function renderVoteModal() {
  const modal = document.getElementById('vote-modal');
  const me = getMe();

  if (!currentProposal || !me || !currentProposal.affectedFactions.includes(me.faction_id)) {
    modal.classList.add('hidden');
    return;
  }

  modal.classList.remove('hidden');
  const myVote = currentProposal.votes[me.id];
  const myFactionName = factions[me.faction_id]?.name || 'Original';

  document.getElementById('vote-title').textContent =
    currentProposal.type === 'SPLIT' ? '⚡ Faction Schism Proposed!' : '🤝 Faction Merge Proposed!';

  document.getElementById('vote-desc').textContent =
    currentProposal.type === 'SPLIT'
      ? `${currentProposal.initiatorHandle} triggered a split in ${myFactionName}. Pick a splinter to flip your nodes, or refuse to stay.`
      : `${currentProposal.initiatorHandle} proposed merging into "${currentProposal.options[0]}". Agree to unify, or refuse to stay behind.`;

  const optContainer = document.getElementById('vote-options');
  optContainer.innerHTML = '';

  for (const opt of currentProposal.options) {
    const btn = document.createElement('button');
    btn.className = `vote-btn ${myVote === opt ? 'active' : ''}`;
    btn.textContent = currentProposal.type === 'SPLIT' ? `Join Splinter: ${opt}` : `Agree & Merge into: ${opt}`;
    btn.onclick = () => socket.emit('castVote', { choice: opt });
    optContainer.appendChild(btn);
  }

  const stayBtn = document.createElement('button');
  stayBtn.className = `vote-btn danger ${myVote === 'STAY' ? 'active' : ''}`;
  stayBtn.textContent = `Refuse & Stay in ${myFactionName} (Rump State)`;
  stayBtn.onclick = () => socket.emit('castVote', { choice: 'STAY' });
  optContainer.appendChild(stayBtn);

  document.getElementById('vote-status').textContent = myVote
    ? `Your vote locked: ${myVote === 'STAY' ? 'Stay in ' + myFactionName : myVote}. Waiting on others...`
    : 'No vote yet (defaults to Stay if timer expires).';
}

setInterval(() => {
  if (!currentProposal) return;
  const secs = Math.max(0, Math.ceil((currentProposal.endsAt - Date.now()) / 1000));
  document.getElementById('vote-timer').textContent = `Decision closes in ${secs}s`;
}, 500);

// --- Socket Listeners ---
socket.on('init', (data) => {
  factions = data.factions;
  players = data.players;
  genealogy = data.genealogy;
  clips = data.clips || [];
  hubs = data.hubs || [];
  noosphereStats = data.noosphere || { shares: {}, multipliers: {} };
  currentProposal = data.proposal;

  world.syncColors(factions);
  world.buildWorld(data);
  world.renderStructures(data.structures, factions);
  world.renderClips(clips, factions);
  renderMetaUI();

  const savedHandle = sessionStorage.getItem('netwar_handle');
  if (savedHandle) socket.emit('login', { handle: savedHandle });
});

socket.on('loggedIn', (player) => {
  myPlayerId = player.id;
  adminFactionId = player.faction_id;
  sessionStorage.setItem('netwar_handle', player.handle);
  document.getElementById('login-modal').classList.add('hidden');

  activeTool = player.role === 'mod' ? 'nullifier' : 'moveStreamer';
  document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === activeTool));
  renderMetaUI();
});

socket.on('metaUpdate', (data) => {
  const prevMe = getMe();
  const prevFacId = prevMe?.faction_id;

  factions = data.factions;
  players = data.players;
  genealogy = data.genealogy;
  clips = data.clips || [];
  noosphereStats = data.noosphere || { shares: {}, multipliers: {} };
  currentProposal = data.proposal;

  // If my faction changed (e.g. after a Merge or Split), sync Admin focus cleanly
  const newMe = getMe();
  if (newMe && prevFacId && newMe.faction_id !== prevFacId && adminFactionId === prevFacId) {
    adminFactionId = newMe.faction_id;
  }

  world.syncColors(factions);
  world.renderClips(clips, factions);
  renderMetaUI();
});

socket.on('clipBeam', (clip) => world.spawnBeam(clip, factions));
socket.on('toast', (msg) => showToast(msg));
socket.on('pauseState', (isPaused) => {
  document.getElementById('pause-btn').textContent = isPaused ? 'Resume' : 'Pause';
});

let lastStructHash = '';
let lastStreamerHash = '';
let lastHubHash = '';

socket.on('tick', (data) => {
  const packed = new Uint8Array(data.ooze);
  const facArr = new Uint8Array(data.faction);
  lastCounts = world.updateOoze(packed, facArr);
  updateTickStats(lastCounts);

  const structHash = JSON.stringify(data.structures);
  if (structHash !== lastStructHash) {
    lastStructHash = structHash;
    world.renderStructures(data.structures, factions);
  }

  const streamerHash = JSON.stringify(data.streamers);
  if (streamerHash !== lastStreamerHash) {
    lastStreamerHash = streamerHash;
    world.renderStreamers(data.streamers, factions);
  }

  const hubHash = JSON.stringify(data.hubs);
  if (hubHash !== lastHubHash) {
    lastHubHash = hubHash;
    hubs = data.hubs;
    world.updateHubColors(hubs, factions);
    renderHubList();
  }
});

// --- Button Wiring ---
document.getElementById('login-submit').onclick = () => {
  const handle = document.getElementById('handle-input').value.trim();
  const role = document.getElementById('role-select').value;
  const factionId = document.getElementById('faction-select').value;
  const newFactionName = document.getElementById('new-faction-input').value.trim();
  if (!handle) return alert('Enter a handle!');
  socket.emit('login', { handle, role, factionId, newFactionName });
};

document.getElementById('admin-toggle').onclick = (e) => {
  adminMode = !adminMode;
  e.target.textContent = adminMode ? '⚡ Admin God Mode: ON' : '⚡ Admin God Mode: OFF';
  e.target.classList.toggle('admin-on', adminMode);
  document.getElementById('admin-panel').classList.toggle('hidden', !adminMode);
  renderMetaUI();
};

document.getElementById('admin-resolve-btn').onclick = () => socket.emit('forceResolveProposal');

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.onclick = () => {
    if (btn.disabled) return;
    document.querySelectorAll('.tool-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeTool = btn.dataset.tool;
  };
});

document.getElementById('clip-btn').onclick = () => {
  const input = document.getElementById('clip-input');
  const title = input.value.trim();
  if (!title) return;
  socket.emit('submitClip', { title, adminMode, adminFactionId });
  input.value = '';
};

document.getElementById('sky-btn').onclick = (e) => {
  const next = !e.target.classList.contains('active');
  world.setSkyVisible(next);
  e.target.textContent = next ? '3D Sky: ON' : '3D Sky: OFF';
  e.target.classList.toggle('active', next);
};

document.getElementById('donate-btn').onclick = () => socket.emit('donateWarChest', { adminMode, adminFactionId });

document.getElementById('split-btn').onclick = () => {
  const raw = prompt('Name 1 or more splinter factions (comma-separated):');
  if (!raw) return;
  socket.emit('proposeSplit', { splinterNames: raw.split(','), adminMode, adminFactionId });
};

document.getElementById('merge-btn').onclick = () => {
  const me = getMe();
  if (!me) return;
  const sourceId = adminMode ? adminFactionId : me.faction_id;
  const others = Object.values(factions).filter(f => f.id !== sourceId);
  if (others.length === 0) return alert('No other factions to merge with.');
  const listStr = others.map(f => `${f.id}: ${f.name}`).join('\n');
  const targetId = prompt(`Enter target faction ID to merge with:\n${listStr}`);
  if (!targetId || !factions[targetId]) return;
  const mergedName = prompt('Name for the new unified faction:');
  if (!mergedName) return;
  socket.emit('proposeMerge', { targetFactionId: Number(targetId), mergedName, adminMode, adminFactionId });
};

document.getElementById('pause-btn').onclick = () => socket.emit('togglePause');
document.getElementById('reset-btn').onclick = () => socket.emit('resetMap');