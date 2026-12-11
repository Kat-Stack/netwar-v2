import { NetwarScene } from './scene.js';

const socket = io();
const $ = (id) => document.getElementById(id);

let worldFactions = {};
let worldPlayers = [];
let worldHubs = [];
let worldClips = [];
let worldGenealogy = [];
let worldNoosphere = { shares: {}, multipliers: {} };
let worldCounts = {};
let currentProposal = null;
let me = null;

let selectedTool = 'moveStreamer';
let adminMode = false;
let adminFactionId = null;
let skyVisible = true;
let tickOozeBuf = null;
let tickFacBuf = null;

// --- Helpers ---
function getActiveFactions() {
  const withMembers = Object.values(worldFactions).filter((f) =>
    worldPlayers.some((p) => p.faction_id === f.id)
  );
  return withMembers.length ? withMembers : Object.values(worldFactions);
}

function getEffectiveFactionId() {
  if (adminMode && adminFactionId && worldFactions[adminFactionId]) return adminFactionId;
  return me?.faction_id || Number(Object.keys(worldFactions)[0]) || 1;
}

function showToast(msg) {
  const box = $('toast');
  if (!box) return;
  box.textContent = msg;
  box.classList.add('show');
  clearTimeout(box._t);
  box._t = setTimeout(() => box.classList.remove('show'), 3500);
}

// --- 3D Scene ---
const scene = new NetwarScene((x, y) => {
  if (!me) return showToast('Deploy to the map first.');
  socket.emit('mapAction', {
    tool: selectedTool,
    x,
    y,
    adminMode,
    adminFactionId: getEffectiveFactionId()
  });
});

// --- Tool Access ---
function updateToolAccess() {
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    const tool = btn.dataset.tool;
    if (adminMode) {
      btn.disabled = false;
    } else if (tool === 'spawnBotStreamer' || tool === 'surge') {
      btn.disabled = true;
    } else if (tool === 'moveStreamer') {
      btn.disabled = !me || me.role !== 'streamer';
    } else if (tool === 'nullifier' || tool === 'shield' || tool === 'sprayer' || tool === 'erase') {
      btn.disabled = !me || me.role !== 'mod';
    } else {
      btn.disabled = !me;
    }
  });
}

function selectTool(tool) {
  selectedTool = tool;
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
}

// --- Renderers ---
function renderLoginFactions() {
  const sel = $('faction-select');
  if (!sel) return;
  const prev = sel.value || 'auto';
  const opts = Object.values(worldFactions)
    .map((f) => {
      const count = worldPlayers.filter((p) => p.faction_id === f.id).length;
      return `<option value="${f.id}">${f.name} (${count} members)</option>`;
    })
    .join('');
  sel.innerHTML = `<option value="auto">Auto-Assign (Balanced)</option>` + opts;
  sel.value = prev;
}

function renderFactionList() {
  const el = $('faction-list');
  if (!el) return;
  const active = getActiveFactions().sort(
    (a, b) => (worldCounts[b.id] || 0) - (worldCounts[a.id] || 0)
  );

  el.innerHTML = active
    .map((f) => {
      const cells = worldCounts[f.id] || 0;
      const groundPct = ((cells / Math.max(1, scene.totalLandCells)) * 100).toFixed(1);
      const skyPct = ((worldNoosphere.shares?.[f.id] || 0) * 100).toFixed(0);
      const mult = worldNoosphere.multipliers?.[f.id] || 1.0;
      const members = worldPlayers.filter((p) => p.faction_id === f.id).length;
      const isMine = me && me.faction_id === f.id;
      const isAdminSel = adminMode && getEffectiveFactionId() === f.id;

      return `
        <div class="faction-item ${isMine ? 'mine' : ''} ${isAdminSel ? 'admin-selected' : ''}" data-fid="${f.id}">
          <div class="f-top">
            <span><span class="swatch" style="background:${f.color};"></span>${f.name} (${members})</span>
            <span>$${f.war_chest || 0}</span>
          </div>
          <div class="f-sub">
            <span>US: ${groundPct}%</span>
            <span>Sky: ${skyPct}% (${mult}x)</span>
          </div>
        </div>
      `;
    })
    .join('');

  el.querySelectorAll('.faction-item').forEach((row) => {
    row.onclick = () => {
      if (!adminMode) return;
      adminFactionId = Number(row.dataset.fid);
      renderFactionList();
      showToast(`Admin acting as ${worldFactions[adminFactionId]?.name}`);
    };
  });
}

function renderPlayerCard() {
  const card = $('player-card');
  if (!card) return;
  if (!me) {
    card.textContent = 'Not logged in';
    return;
  }
  const fac = worldFactions[me.faction_id];
  const overlayUrl = `/overlay/${encodeURIComponent(me.handle)}`;
  card.innerHTML = `
    <div>
      <strong>${me.handle}</strong>
      <span class="role-badge">${me.role}</span>
    </div>
    <div style="color:${fac?.color || '#94a3b8'}; font-weight:600; margin-top:2px;">
      ${fac?.name || 'No Faction'} &bull; War Chest: $${fac?.war_chest || 0}
    </div>
    <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:6px; font-size:11px;">
      <a href="/shop" target="_blank" style="color:#4ade80;">Shop &#8599;</a>
      <a href="/clips" target="_blank" style="color:#38bdf8;">Clips &#8599;</a>
      <a href="/timelapse" target="_blank" style="color:#fbbf24;">Timelapse &#8599;</a>
      <a href="${overlayUrl}" target="_blank" style="color:#c084fc;">OBS Overlay &#8599;</a>
    </div>
  `;
}

function renderHubs() {
  const el = $('hub-list');
  if (!el) return;
  el.innerHTML = worldHubs
    .map((h) => {
      const owner = h.ownerFactionId ? worldFactions[h.ownerFactionId] : null;
      return `
        <div class="hub-pill">
          <span><strong>${h.name}</strong> <span style="color:#64748b;">(${h.desc})</span></span>
          <span style="color:${owner ? owner.color : '#64748b'}; font-weight:600;">
            ${owner ? owner.name : 'Neutral'}
          </span>
        </div>
      `;
    })
    .join('');
}

function renderClipsLog() {
  const el = $('clip-log');
  if (!el) return;
  if (!worldClips.length) {
    el.innerHTML = '<div class="hint">No clips launched yet.</div>';
    return;
  }
  el.innerHTML = [...worldClips]
    .slice(-6)
    .reverse()
    .map((c) => {
      const fac = worldFactions[c.factionId];
      return `
        <div class="log-item">
          <span style="color:${fac?.color || '#38bdf8'}; font-weight:600;">[${c.cluster}]</span>
          ${c.title} <span style="color:#64748b;">— ${c.author}</span>
        </div>
      `;
    })
    .join('');
}

function renderGenealogy() {
  const el = $('genealogy-log');
  if (!el) return;
  if (!worldGenealogy.length) {
    el.innerHTML = '<div class="hint">No diplomacy events yet.</div>';
    return;
  }
  el.innerHTML = worldGenealogy
    .slice(0, 12)
    .map((g) => `<div class="log-item">${g.message || g}</div>`)
    .join('');
}

function renderProposal() {
  const modal = $('vote-modal');
  const resolveBtn = $('admin-resolve-btn');
  if (resolveBtn) {
    resolveBtn.style.display = adminMode && currentProposal ? 'block' : 'none';
  }
  if (!modal) return;

  if (!currentProposal) {
    modal.classList.add('hidden');
    return;
  }

  modal.classList.remove('hidden');
  const p = currentProposal;
  const secs = Math.max(0, Math.ceil((p.endsAt - Date.now()) / 1000));
  const facNames = p.affectedFactions.map((id) => worldFactions[id]?.name || `#${id}`).join(' + ');

  $('vote-title').textContent = p.type === 'SPLIT' ? `Schism Vote: ${facNames}` : `Merge Vote: ${facNames}`;
  $('vote-desc').textContent = `Proposed by ${p.initiatorHandle}`;
  $('vote-timer').textContent = `${secs}s remaining`;

  const canVote = me && p.affectedFactions.includes(me.faction_id);
  const myVote = me ? p.votes[me.id] : null;
  const optsEl = $('vote-options');

  if (canVote) {
    const choices = p.type === 'MERGE'
      ? [{ label: `YES — Unite as "${p.options[0]}"`, val: p.options[0] }, { label: 'NO — Reject Merge', val: '__NO__' }]
      : p.options.map((opt) => ({ label: `Join "${opt}"`, val: opt }));

    optsEl.innerHTML = choices
      .map((c) => `<button class="vote-btn ${myVote === c.val ? 'active' : ''}" data-val="${c.val}">${c.label}</button>`)
      .join('');

    optsEl.querySelectorAll('.vote-btn').forEach((btn) => {
      btn.onclick = () => socket.emit('castVote', { choice: btn.dataset.val });
    });
  } else {
    optsEl.innerHTML = '<div class="hint">Spectating vote (your faction is not part of this vote).</div>';
  }

  const totalVotes = Object.keys(p.votes || {}).length;
  $('vote-status').textContent = `${totalVotes} vote(s) cast so far.`;
}

setInterval(() => {
  if (currentProposal) renderProposal();
}, 1000);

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
  if (payload.hubs) worldHubs = payload.hubs;
  if (payload.clips) {
    worldClips = payload.clips;
    scene.renderClips(worldClips, worldFactions);
  }
  if (payload.genealogy) worldGenealogy = payload.genealogy;
  if (payload.noosphere) worldNoosphere = payload.noosphere;
  currentProposal = payload.proposal || null;

  renderLoginFactions();
  renderFactionList();
  renderPlayerCard();
  renderHubs();
  renderClipsLog();
  renderGenealogy();
  renderProposal();
  updateToolAccess();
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

  const adminOnlyIds = ['admin-toggle', 'admin-panel', 'pause-btn', 'reset-btn', 'donate-btn'];
  if (!payload.isAdmin) {
    adminOnlyIds.forEach((id) => { if ($(id)) $(id).style.display = 'none'; });
  }

  if (payload.discordUser) {
    if ($('discord-login-btn')) $('discord-login-btn').style.display = 'none';
    if ($('discord-status')) {
      $('discord-status').style.display = 'block';
      $('discord-status').textContent = `Discord connected: ${payload.discordUser.username}`;
    }
    if ($('handle-input') && !$('handle-input').value) {
      $('handle-input').value = payload.discordUser.username;
    }
  }

  if (payload.paused && $('pause-btn')) $('pause-btn').textContent = 'Resume';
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
  if (data.hubs) {
    worldHubs = data.hubs;
    scene.updateHubColors(worldHubs, worldFactions);
    renderHubs();
  }
  renderFactionList();
});

socket.on('clipBeam', (clip) => scene.spawnBeam(clip, worldFactions));
socket.on('toast', (msg) => showToast(msg));
socket.on('pauseState', (isPaused) => {
  if ($('pause-btn')) $('pause-btn').textContent = isPaused ? 'Resume' : 'Pause';
});

socket.on('loggedIn', (player) => {
  me = player;
  if (!adminFactionId) adminFactionId = player.faction_id;
  if ($('login-modal')) $('login-modal').classList.add('hidden');
  if (me.role === 'mod' && selectedTool === 'moveStreamer') selectTool('nullifier');
  updateToolAccess();
  renderPlayerCard();
  renderFactionList();
  renderProposal();
  showToast(`Deployed as ${player.handle} (${player.role})`);
});

socket.on('roundWon', ({ winner, pct, resetInSec }) => {
  const modal = $('victory-modal');
  if (!modal) return;
  $('victory-title').textContent = `${winner.name} CONQUERED THE US!`;
  $('victory-title').style.color = winner.color;
  $('victory-sub').textContent = `Controlled ${pct}% of the map.`;
  $('victory-timer').textContent = `Next round starts automatically in ${resetInSec}s...`;
  modal.classList.remove('hidden');
});

socket.on('roundReset', () => {
  if ($('victory-modal')) $('victory-modal').classList.add('hidden');
  showToast('New round started!');
});

// --- UI Event Bindings ---
$('login-submit').onclick = () => {
  const handle = $('handle-input').value.trim();
  const role = $('role-select').value;
  const rawFac = $('faction-select').value;
  const factionId = rawFac === 'auto' ? 'auto' : Number(rawFac);
  const newFactionName = $('new-faction-input').value.trim();
  if (!handle) return showToast('Enter a handle first.');
  socket.emit('login', { handle, role, factionId, newFactionName });
};

$('admin-toggle').onclick = () => {
  adminMode = !adminMode;
  if (adminMode && !adminFactionId) adminFactionId = getEffectiveFactionId();
  $('admin-toggle').textContent = `⚡ Admin God Mode: ${adminMode ? 'ON' : 'OFF'}`;
  $('admin-toggle').classList.toggle('admin-on', adminMode);
  $('admin-panel').classList.toggle('hidden', !adminMode);
  updateToolAccess();
  renderFactionList();
  renderProposal();
};

$('admin-resolve-btn').onclick = () => socket.emit('forceResolveProposal');

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.onclick = () => {
    if (btn.disabled) return;
    selectTool(btn.dataset.tool);
  };
});

$('sky-btn').onclick = () => {
  skyVisible = !skyVisible;
  scene.setSkyVisible(skyVisible);
  $('sky-btn').textContent = `3D Sky: ${skyVisible ? 'ON' : 'OFF'}`;
  $('sky-btn').classList.toggle('active', skyVisible);
};

$('pause-btn').onclick = () => socket.emit('togglePause');
$('reset-btn').onclick = () => {
  if (confirm('Clear all ooze, towers, and clips?')) socket.emit('resetMap');
};

$('clip-btn').onclick = () => {
  const title = $('clip-input').value.trim();
  if (!title) return showToast('Enter a clip headline first.');
  socket.emit('submitClip', {
    title,
    adminMode,
    adminFactionId: getEffectiveFactionId()
  });
  $('clip-input').value = '';
};

$('donate-btn').onclick = () => {
  if (!me) return showToast('Log in first.');
  socket.emit('donateWarChest', { adminMode, adminFactionId: getEffectiveFactionId() });
  showToast('+$100 added to War Chest!');
};

$('split-btn').onclick = () => {
  if (!me) return showToast('Log in first.');
  const raw = prompt('Enter 2–4 splinter faction names (comma-separated):', 'Splinter A, Splinter B');
  if (!raw) return;
  const splinterNames = raw.split(',').map((s) => s.trim()).filter(Boolean);
  socket.emit('proposeSplit', {
    splinterNames,
    adminMode,
    adminFactionId: getEffectiveFactionId()
  });
};

$('merge-btn').onclick = () => {
  if (!me) return showToast('Log in first.');
  const sourceId = getEffectiveFactionId();
  const candidates = getActiveFactions().filter((f) => f.id !== sourceId);
  if (!candidates.length) return showToast('No other active factions to merge with.');

  const menu = candidates.map((f, i) => `${i + 1}. ${f.name}`).join('\n');
  const pickStr = prompt(`Pick a faction number to merge with:\n${menu}`, '1');
  if (!pickStr) return;
  const target = candidates[Number(pickStr) - 1];
  if (!target) return showToast('Invalid faction selection.');

  const mergedName = prompt(
    `Enter name for the united faction (${worldFactions[sourceId]?.name} + ${target.name}):`,
    `${worldFactions[sourceId]?.name}-${target.name}`.slice(0, 24)
  );
  if (!mergedName) return;

  socket.emit('proposeMerge', {
    targetFactionId: target.id,
    mergedName,
    adminMode,
    adminFactionId: sourceId
  });
};

// Mobile HUD toggles
if ($('mob-left-btn')) {
  $('mob-left-btn').onclick = () => {
    $('hud-left').classList.toggle('mobile-open');
    $('hud-right').classList.remove('mobile-open');
  };
}
if ($('mob-right-btn')) {
  $('mob-right-btn').onclick = () => {
    $('hud-right').classList.toggle('mobile-open');
    $('hud-left').classList.remove('mobile-open');
  };
}

// Show Discord OAuth errors if redirected back with ?auth_err=
const authErr = new URLSearchParams(window.location.search).get('auth_err');
if (authErr) {
  showToast(`Discord login failed: ${authErr}`);
  history.replaceState({}, '', '/');
}
