import { NetwarMapScene } from './mapScene.js';
import { escapeHtml, safeColor } from './escape.js';
import { sfx } from './sfx.js';

const socket = io();
const $ = (id) => document.getElementById(id);

let worldFactions = {};
let worldPlayers = [];
let worldHubs = [];
let worldGenealogy = [];
let worldClashes = [];
let worldSafezone = null;
let worldCounts = {};
let worldMap = { id: 'americas', name: 'North & South America' };
let worldPacing = 'blitz';
let currentProposal = null;
let me = null;
let myModInviteCode = null;
let toastTarget = null;
let wallStart = null;

let selectedTool = 'moveStreamer';
let adminMode = false;
let adminFactionId = null;
let tickOozeBuf = null;
let tickFacBuf = null;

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

// --- 3D MapLibre Tactical Map ---
const scene = new NetwarMapScene('map', ({ x, y, lat, lng }) => {
  if (!me) return showToast('Spectator Mode — click "Deploy Node" to join the war!');

  // 2-click Wall Segment builder!
  if (selectedTool === 'wall') {
    if (!wallStart) {
      wallStart = { x, y, lat, lng };
      scene.setWallPreview(wallStart);
      showToast('🧱 Wall start set — click 2nd point to build barrier!');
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

function updateToolAccess() {
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    const tool = btn.dataset.tool;
    if (adminMode) {
      btn.disabled = false;
    } else if (tool === 'spawnBotStreamer' || tool === 'surge') {
      btn.disabled = true;
    } else if (tool === 'moveStreamer') {
      btn.disabled = !me || me.role !== 'streamer';
    } else if (['wall', 'nullifier', 'shield', 'sprayer', 'relay', 'erase'].includes(tool)) {
      btn.disabled = !me || me.role !== 'mod';
    } else {
      btn.disabled = !me;
    }
  });
}

function selectTool(tool) {
  selectedTool = tool;
  if (tool !== 'wall' && wallStart) {
    wallStart = null;
    scene.setWallPreview(null);
  }
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
}

// --- Renderers (all user strings escaped via escapeHtml) ---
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
      const members = worldPlayers.filter((p) => p.faction_id === f.id).length;
      const isMine = me && me.faction_id === f.id;
      const isAdminSel = adminMode && getEffectiveFactionId() === f.id;
      const col = safeColor(f.color);

      return `
        <div class="faction-item ${isMine ? 'mine' : ''} ${isAdminSel ? 'admin-selected' : ''}" data-fid="${f.id}">
          <div class="f-top">
            <span><span class="swatch" style="background:${col};"></span>${escapeHtml(f.name)} (${members})</span>
            <span>$${f.war_chest || 0}</span>
          </div>
          <div class="f-sub">
            <span>Turf: ${groundPct}%</span>
            <span>🚩 ${f.flags_captured || 0} | Dom: ${Math.round(f.domination_score || 0)}</span>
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
    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <span style="color:#94a3b8;">Spectator Mode (Explore Map)</span>
        <button id="open-deploy-btn" class="active" style="padding:4px 8px; font-size:11px;">Deploy Node</button>
      </div>
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:6px; font-size:11px;">
        <a href="/shop" target="_blank" style="color:#4ade80;">Viewer Shop &#8599;</a>
        <a href="/timelapse" target="_blank" style="color:#38bdf8;">Timelapse &#8599;</a>
      </div>
    `;
    const btn = $('open-deploy-btn');
    if (btn) btn.onclick = () => $('login-modal').classList.remove('hidden');
    return;
  }
  const fac = worldFactions[me.faction_id];
  const col = safeColor(fac?.color, '#94a3b8');
  const overlayUrl = `/overlay/${encodeURIComponent(me.handle)}`;
  const irlUrl = `/irl/${encodeURIComponent(me.handle)}`;
  const flagTxt = me.hasFlag
    ? '🚩 Flag Active'
    : `⏳ Regen ${Math.max(0, Math.ceil(((me.flagRegenAt || 0) - Date.now()) / 1000))}s`;
  const stolenTxt = me.stolenFlags?.length ? ` • 🏆 +${me.stolenFlags.length} Stolen` : '';

  card.innerHTML = `
    <div>
      <strong>${escapeHtml(me.handle)}</strong>
      <span class="role-badge">${escapeHtml(me.role)}</span>
      ${me.irlLinked ? '<span class="role-badge" style="color:#fbbf24;">IRL ' + me.irlBoost + 'x</span>' : ''}
    </div>
    <div style="color:${col}; font-weight:600; margin-top:2px;">
      ${escapeHtml(fac?.name || 'No Faction')} &bull; Chest: $${fac?.war_chest || 0}
    </div>
    <div class="hint" style="margin-top:3px;">
      ${flagTxt}${stolenTxt} &bull; Gang: ${me.gangMult || 1}x &bull; Chat: ${me.chatHype || 0}/s
    </div>
    ${
      myModInviteCode
        ? `<div class="hint" style="margin-top:3px; color:#fbbf24;">Mod Invite Code: <strong>${escapeHtml(myModInviteCode)}</strong></div>`
        : ''
    }
    <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:6px; font-size:11px;">
      <a href="/shop" target="_blank" style="color:#4ade80;">Shop &#8599;</a>
      <a href="${overlayUrl}" target="_blank" style="color:#c084fc;">OBS Overlay &#8599;</a>
      <a href="${irlUrl}" target="_blank" style="color:#fbbf24;">IRL GPS &#8599;</a>
      <a href="/timelapse" target="_blank" style="color:#38bdf8;">Timelapse &#8599;</a>
    </div>
  `;
}

function renderSafezoneBanner() {
  const el = $('safezone-banner');
  if (!el || !worldSafezone) return;
  const secs = Math.max(0, Math.ceil((worldSafezone.phaseEndsAt - Date.now()) / 1000));
  const phaseClass = worldSafezone.phase.toLowerCase();
  el.className = `sz-pill ${phaseClass}`;
  const label =
    worldSafezone.phase === 'SANCTUARY'
      ? `🛡️ SANCTUARY: ${worldSafezone.hubName} (Bank Stolen Flags)`
      : worldSafezone.phase === 'CLOSING'
        ? `⚠️ SAFEZONE CLOSING: ${worldSafezone.hubName}`
        : `🔥 SHOWDOWN: ${worldSafezone.hubName} (1.5x Goo & Bonus Chest Inside!)`;
  el.textContent = `${label} — ${secs}s`;
}

function renderClashes() {
  const el = $('clash-list');
  if (!el) return;
  if (!worldClashes.length) {
    el.innerHTML = '<div class="hint">No live proximity clashes. Move near rivals to clash & steal flags!</div>';
    return;
  }
  el.innerHTML = worldClashes
    .map((c) => {
      const pctA = Math.round(((c.momentum + 100) / 200) * 100);
      const colA = safeColor(worldFactions[c.aFactionId]?.color, '#38bdf8');
      const colB = safeColor(worldFactions[c.bFactionId]?.color, '#f43f5e');
      const secs = Math.max(0, Math.ceil((c.endsAt - Date.now()) / 1000));
      return `
        <div class="clash-card" data-cid="${c.id}">
          <div class="f-top" style="font-size:11px;">
            <span style="color:${colA};">${escapeHtml(c.aHandle)}</span>
            <span>${c.isTrueIrl ? '🔥 IRL' : '⚔️'} ${secs}s</span>
            <span style="color:${colB};">${escapeHtml(c.bHandle)}</span>
          </div>
          <div class="clash-bar">
            <div style="width:${pctA}%; background:${colA}; height:100%;"></div>
            <div style="width:${100 - pctA}%; background:${colB}; height:100%;"></div>
          </div>
        </div>
      `;
    })
    .join('');

  el.querySelectorAll('.clash-card').forEach((card) => {
    card.onclick = () => {
      const clash = worldClashes.find((c) => c.id === Number(card.dataset.cid));
      if (!clash) return;
      const a = worldPlayers.find((p) => p.id === clash.aId);
      if (a && a.x != null) scene.flyToGrid(a.x, a.y, 6.8);
    };
  });
}

function renderHubs() {
  const el = $('hub-list');
  if (!el) return;
  el.innerHTML = worldHubs
    .map((h) => {
      const owner = h.ownerFactionId ? worldFactions[h.ownerFactionId] : null;
      return `
        <div class="hub-pill" data-hx="${h.x}" data-hy="${h.y}">
          <span><strong>${escapeHtml(h.name)}</strong> <span style="color:#64748b;">(${escapeHtml(h.desc)})</span></span>
          <span style="color:${owner ? safeColor(owner.color) : '#64748b'}; font-weight:600;">
            ${escapeHtml(owner ? owner.name : 'Neutral')}
          </span>
        </div>
      `;
    })
    .join('');

  el.querySelectorAll('.hub-pill').forEach((row) => {
    row.onclick = () => {
      scene.flyToGrid(Number(row.dataset.hx), Number(row.dataset.hy), 6.2);
    };
  });
}

function renderGenealogy() {
  const el = $('genealogy-log');
  if (!el) return;
  if (!worldGenealogy.length) {
    el.innerHTML = '<div class="hint">No war events yet.</div>';
    return;
  }
  el.innerHTML = worldGenealogy
    .slice(0, 12)
    .map((g) => `<div class="log-item">${escapeHtml(g.summary || g.message || '')}</div>`)
    .join('');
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
              p.swarmActive ? ' [SWARM]' : ''
            }</option>`
        )
        .join('')
    : '<option value="">No streamer nodes yet</option>';
  if (prev && streamers.some((p) => p.handle === prev)) sel.value = prev;
  else if (me && me.role === 'streamer') sel.value = me.handle;
}

function renderProposal() {
  const modal = $('vote-modal');
  const resolveBtn = $('admin-resolve-btn');
  if (resolveBtn) resolveBtn.style.display = adminMode && currentProposal ? 'block' : 'none';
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
          `<button class="vote-btn ${myVote === c.val ? 'active' : ''}" data-val="${escapeHtml(c.val)}">${escapeHtml(c.label)}</button>`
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
}

setInterval(() => {
  if (currentProposal) renderProposal();
  if (worldSafezone) renderSafezoneBanner();
  if (worldClashes.length) renderClashes();
  if (me && !me.hasFlag) renderPlayerCard();
}, 1000);

function applyMeta(payload) {
  if (payload.map) {
    worldMap = payload.map;
    if ($('map-title')) $('map-title').textContent = `Netwar // ${worldMap.name}`;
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
  if (payload.hubs) {
    worldHubs = payload.hubs;
    scene.renderHubs(worldHubs, worldFactions);
  }
  if (payload.genealogy) worldGenealogy = payload.genealogy;
  currentProposal = payload.proposal || null;

  renderLoginFactions();
  renderFactionList();
  renderPlayerCard();
  renderHubs();
  renderGenealogy();
  renderChatTargetSelect();
  renderProposal();
  updateToolAccess();
}

// --- Socket Listeners ---
socket.on('init', (payload) => {
  if (payload.factions) {
    worldFactions = payload.factions;
    scene.syncColors(worldFactions);
  }

  scene.buildWorld({
    W: payload.W,
    H: payload.H,
    bounds: payload.map?.bounds,
    defaultView: payload.map?.defaultView,
    totalLandCells: payload.totalLandCells || payload.map?.totalLandCells || 1,
    hubs: payload.hubs,
    factions: worldFactions
  });

  if (!payload.kickConfigured && $('kick-login-btn')) {
    $('kick-login-btn').style.display = 'none';
  }

  const adminOnlyIds = ['admin-toggle', 'admin-panel', 'pause-btn', 'reset-btn', 'donate-btn', 'demo-btn'];
  if (!payload.isAdmin) {
    adminOnlyIds.forEach((id) => {
      if ($(id)) $(id).style.display = 'none';
    });
  }

  if (payload.kickUser) {
    if ($('kick-login-btn')) $('kick-login-btn').style.display = 'none';
    if ($('kick-status')) {
      $('kick-status').style.display = 'block';
      $('kick-status').textContent = `Kick.com connected: ${payload.kickUser.username}`;
    }
    if ($('handle-input') && !$('handle-input').value) {
      $('handle-input').value = payload.kickUser.username;
    }
  }

  if (payload.paused && $('pause-btn')) $('pause-btn').textContent = 'Resume';
  worldSafezone = payload.safezone || null;
  worldClashes = payload.clashes || [];
  applyMeta(payload);
  scene.updateSafezone(worldSafezone);
  renderSafezoneBanner();
  renderClashes();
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
  if (data.structures) scene.renderStructures(data.structures, worldFactions);
  if (data.streamers) {
    scene.renderStreamers(data.streamers, worldFactions);
    // Keep local worldPlayers positions fresh for click-to-fly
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
    renderClashes();
  }
  if (data.safezone) {
    worldSafezone = data.safezone;
    scene.updateSafezone(worldSafezone);
    renderSafezoneBanner();
  }
  if (data.hubs) {
    worldHubs = data.hubs;
    scene.renderHubs(worldHubs, worldFactions);
    renderHubs();
  }
  renderFactionList();
  renderPlayerCard();
});

socket.on('chatPulse', (pulse) => {
  const p = worldPlayers.find((pl) => pl.id === pulse.playerId);
  const col = worldFactions[pulse.factionId]?.color || '#38bdf8';
  if (p) scene.spawnChatPulse(p.x, p.y, col);
});

socket.on('toast', (msg) => showToast(msg));
socket.on('pauseState', (isPaused) => {
  if ($('pause-btn')) $('pause-btn').textContent = isPaused ? 'Resume' : 'Pause';
});

socket.on('factionSecret', ({ modInviteCode }) => {
  myModInviteCode = modInviteCode || null;
  renderPlayerCard();
});

socket.on('loggedIn', (player) => {
  me = player;
  if (!adminFactionId) adminFactionId = player.faction_id;
  if ($('login-modal')) $('login-modal').classList.add('hidden');
  if (me.role === 'mod' && selectedTool === 'moveStreamer') selectTool('nullifier');
  updateToolAccess();
  renderPlayerCard();
  renderFactionList();
  renderChatTargetSelect();
  renderProposal();
  showToast(`Deployed as ${player.handle} (${player.role})`);
  if (me.x != null && me.y != null) {
    scene.flyToGrid(me.x, me.y, 5.2);
  }
});

socket.on('roundWon', ({ winner, pct, mapName, resetInSec }) => {
  const modal = $('victory-modal');
  if (!modal) return;
  $('victory-title').textContent = `${winner.name} CONQUERED ${mapName.toUpperCase()}!`;
  $('victory-title').style.color = safeColor(winner.color);
  $('victory-sub').textContent = `Controlled ${pct}% of the theater.`;
  $('victory-timer').textContent = `Next round starts automatically in ${resetInSec}s...`;
  modal.classList.remove('hidden');
});

socket.on('roundReset', () => {
  if ($('victory-modal')) $('victory-modal').classList.add('hidden');
  showToast('New round started!');
});

const onClick = (id, fn) => {
  const el = $(id);
  if (el) el.onclick = fn;
};

// --- 3D Map Navigation Bar Bindings ---
onClick('btn-3d', () => {
  const on = scene.toggle3D();
  if ($('btn-3d')) {
    $('btn-3d').textContent = `3D Terrain: ${on ? 'ON' : 'OFF'}`;
    $('btn-3d').classList.toggle('active', on);
  }
});

onClick('btn-sat', () => {
  const on = scene.toggleSatellite();
  if ($('btn-sat')) {
    $('btn-sat').textContent = `Satellite: ${on ? 'ON' : 'OFF'}`;
    $('btn-sat').classList.toggle('active', on);
  }
});

onClick('btn-sfx', () => {
  const on = sfx.toggle();
  if ($('btn-sfx')) {
    $('btn-sfx').textContent = `🔊 SFX: ${on ? 'ON' : 'OFF'}`;
    $('btn-sfx').classList.toggle('active', on);
  }
});

onClick('btn-fly-americas', () => scene.flyToRegion('americas'));
onClick('btn-fly-na', () => scene.flyToRegion('na'));
onClick('btn-fly-sa', () => scene.flyToRegion('sa'));

onClick('btn-fly-me', () => {
  if (me && me.x != null) scene.flyToGrid(me.x, me.y, 6.2);
  else showToast('Deploy as a streamer node first.');
});

const flySafezone = () => {
  if (worldSafezone) scene.flyToGrid(worldSafezone.x, worldSafezone.y, 5.2);
};
onClick('btn-fly-sz', flySafezone);
onClick('safezone-banner', flySafezone);

// Toggle Mod Invite Code input when role === 'mod' and joining existing faction
function syncModCodeVisibility() {
  const wrap = $('mod-code-wrap');
  if (!wrap) return;
  const isMod = $('role-select')?.value === 'mod';
  const foundingNew = Boolean($('new-faction-input')?.value.trim());
  wrap.style.display = isMod && !foundingNew ? 'flex' : 'none';
}
if ($('role-select')) $('role-select').onchange = syncModCodeVisibility;
if ($('new-faction-input')) $('new-faction-input').oninput = syncModCodeVisibility;

// --- UI Bindings ---
onClick('login-submit', () => {
  const handle = $('handle-input').value.trim();
  const role = $('role-select').value;
  const rawFac = $('faction-select').value;
  const factionId = rawFac === 'auto' ? 'auto' : Number(rawFac);
  const newFactionName = $('new-faction-input').value.trim();
  const modInviteCode = $('mod-invite-input')?.value.trim() || '';
  if (!handle) return showToast('Enter a handle first.');
  socket.emit('login', { handle, role, factionId, newFactionName, modInviteCode });
});

onClick('close-login-btn', () => $('login-modal')?.classList.add('hidden'));

onClick('spectate-btn', () => {
  $('login-modal').classList.add('hidden');
  renderPlayerCard();
  showToast('Spectator Mode — click any streamer, clash, or hub to explore!');
});

onClick('pacing-switch-btn', () => {
  const pacingId = $('pacing-preset-select').value;
  socket.emit('switchPacing', { pacingId });
});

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

onClick('admin-resolve-btn', () => socket.emit('forceResolveProposal'));
onClick('demo-btn', () => socket.emit('spawnDemoBattle'));
onClick('clear-bots-btn', () => socket.emit('clearBots'));

$('map-switch-btn').onclick = () => {
  const presetId = $('map-preset-select').value;
  if (confirm(`Switch active theater to "${presetId}"? (Resets current goo)`)) {
    socket.emit('switchMap', { presetId });
  }
};

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.onclick = () => {
    if (btn.disabled) return;
    selectTool(btn.dataset.tool);
  };
});

$('pause-btn').onclick = () => socket.emit('togglePause');
$('reset-btn').onclick = () => {
  if (confirm('Clear all goo, towers, and active clashes?')) socket.emit('resetMap');
};

$('donate-btn').onclick = () => {
  if (!me) return showToast('Log in first.');
  socket.emit('donateWarChest', { adminMode, adminFactionId: getEffectiveFactionId() });
  showToast('+$100 added to War Chest!');
};

$('chat-connect-btn').onclick = () => {
  const platform = $('chat-platform-select').value;
  const channel = $('chat-channel-input').value.trim();
  const targetHandle = $('chat-target-select').value;
  if (!channel) return showToast('Enter a Kick slug/chatroom ID or Twitch channel.');
  socket.emit('connectChat', { platform, channel, targetHandle });
};

$('chat-swarm-btn').onclick = () => {
  const targetHandle = $('chat-target-select').value;
  if (!targetHandle) return showToast('Deploy a streamer node first.');
  const target = worldPlayers.find((p) => p.handle === targetHandle);
  socket.emit('toggleChatSwarm', { targetHandle, enable: !target?.swarmActive, rate: 5 });
};

$('chat-test-btn').onclick = () => {
  const targetHandle = $('chat-target-select').value;
  if (!targetHandle) return showToast('Deploy a streamer node first.');
  socket.emit('sendTestChat', { targetHandle, username: me?.handle || 'Viewer', text: 'GOO BOOST!!' });
};

$('split-btn').onclick = () => {
  if (!me) return showToast('Log in first.');
  const raw = prompt('Enter 2–4 splinter faction names (comma-separated):', 'Splinter North, Splinter South');
  if (!raw) return;
  const splinterNames = raw.split(',').map((s) => s.trim()).filter(Boolean);
  socket.emit('proposeSplit', { splinterNames, adminMode, adminFactionId: getEffectiveFactionId() });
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

const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('deploy') === '1' && $('login-modal')) {
  $('login-modal').classList.remove('hidden');
  history.replaceState({}, '', '/');
}
const authErr = urlParams.get('auth_err');
if (authErr) {
  showToast(`Kick login failed: ${authErr}`);
  history.replaceState({}, '', '/');
}
