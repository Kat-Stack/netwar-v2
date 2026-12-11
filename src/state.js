require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const state = {
  factions: {},
  players: [],
  structures: [],
  genealogy: [],
  clips: []
};

async function initDB() {
  const [facRes, plRes, stRes, clRes, genRes] = await Promise.all([
    pool.query('SELECT * FROM factions ORDER BY id ASC'),
    pool.query('SELECT * FROM players ORDER BY id ASC'),
    pool.query('SELECT * FROM structures ORDER BY id ASC'),
    pool.query('SELECT * FROM clips ORDER BY id DESC LIMIT 90'),
    pool.query('SELECT * FROM genealogy_events ORDER BY id DESC LIMIT 25')
  ]);

  state.factions = {};
  for (const r of facRes.rows) state.factions[r.id] = r;

  state.players = plRes.rows;

  state.structures = stRes.rows.map(s => ({
    id: s.id,
    type: s.type,
    x: s.x,
    y: s.y,
    factionId: s.faction_id,
    ownerPlayerId: s.owner_player_id
  }));

  state.clips = clRes.rows.map(c => ({
    id: c.id,
    title: c.title,
    url: c.url,
    author: c.author,
    factionId: c.faction_id,
    x: c.x,
    y: c.y,
    z: c.z,
    clusterId: c.cluster_id,
    cluster: c.cluster,
    originX: c.origin_x,
    originY: c.origin_y,
    originZ: c.origin_z,
    weight: c.weight,
    upvotes: c.upvotes || 0,
    timestamp: new Date(c.created_at).getTime()
  }));

  state.genealogy = genRes.rows.map(g => ({
    id: g.id,
    type: g.type,
    summary: g.summary,
    timestamp: g.created_at
  }));

  console.log(`Hydrated from Neon DB: ${Object.keys(state.factions).length} factions, ${state.players.length} players.`);
}

async function createFaction(name, color, parentId = null, warChest = 250) {
  const res = await pool.query(
    'INSERT INTO factions (name, color, parent_id, war_chest) VALUES ($1, $2, $3, $4) RETURNING *',
    [name, color, parentId, warChest]
  );
  const f = res.rows[0];
  state.factions[f.id] = f;
  return f;
}

async function updateWarChest(factionId, newAmount) {
  if (state.factions[factionId]) state.factions[factionId].war_chest = newAmount;
  await pool.query('UPDATE factions SET war_chest = $1 WHERE id = $2', [newAmount, factionId]);
}

async function createPlayer({ handle, role, factionId, x = null, y = null, discordId = null }) {
  const res = await pool.query(
    'INSERT INTO players (handle, role, faction_id, x, y, discord_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [handle, role, factionId, x, y, discordId]
  );
  const p = res.rows[0];
  state.players.push(p);
  return p;
}

async function updatePlayerPos(playerId, x, y) {
  const p = state.players.find(pl => pl.id === playerId);
  if (p) { p.x = x; p.y = y; }
  await pool.query('UPDATE players SET x = $1, y = $2 WHERE id = $3', [x, y, playerId]);
}

async function updatePlayerFaction(playerId, newFactionId) {
  const p = state.players.find(pl => pl.id === playerId);
  if (p) p.faction_id = newFactionId;
  for (const s of state.structures) {
    if (s.ownerPlayerId === playerId) s.factionId = newFactionId;
  }
  await pool.query('UPDATE players SET faction_id = $1 WHERE id = $2', [newFactionId, playerId]);
  await pool.query('UPDATE structures SET faction_id = $1 WHERE owner_player_id = $2', [newFactionId, playerId]);
}

async function addStructure({ type, x, y, factionId, ownerPlayerId }) {
  const res = await pool.query(
    'INSERT INTO structures (type, x, y, faction_id, owner_player_id) VALUES ($1, $2, $3, $4, $5) RETURNING *',
    [type, x, y, factionId, ownerPlayerId]
  );
  const s = res.rows[0];
  const obj = { id: s.id, type: s.type, x: s.x, y: s.y, factionId: s.faction_id, ownerPlayerId: s.owner_player_id };
  state.structures.push(obj);
  return obj;
}

async function removeStructuresNear(x, y, radius = 4) {
  const toDelete = state.structures.filter(s => Math.hypot(s.x - x, s.y - y) <= radius).map(s => s.id);
  if (toDelete.length === 0) return;
  state.structures = state.structures.filter(s => !toDelete.includes(s.id));
  await pool.query('DELETE FROM structures WHERE id = ANY($1::int[])', [toDelete]);
}

async function addClip(clipData) {
  const res = await pool.query(
    `INSERT INTO clips (title, url, author, faction_id, x, y, z, cluster_id, cluster, origin_x, origin_y, origin_z, weight)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [
      clipData.title, clipData.url || null, clipData.author, clipData.factionId,
      clipData.x, clipData.y, clipData.z, clipData.clusterId, clipData.cluster,
      clipData.originX, clipData.originY, clipData.originZ, clipData.weight
    ]
  );
  const c = res.rows[0];
  const obj = { ...clipData, id: c.id, upvotes: 0, timestamp: new Date(c.created_at).getTime() };
  state.clips.unshift(obj);
  state.clips = state.clips.slice(0, 90);
  return obj;
}

async function upvoteClip(clipId) {
  const clip = state.clips.find(c => c.id === Number(clipId));
  if (!clip) return null;
  clip.upvotes = (clip.upvotes || 0) + 1;
  await pool.query('UPDATE clips SET upvotes = upvotes + 1 WHERE id = $1', [clip.id]);
  return clip;
}

async function logEvent(type, summary) {
  const res = await pool.query(
    'INSERT INTO genealogy_events (type, summary) VALUES ($1, $2) RETURNING *',
    [type, summary]
  );
  const g = res.rows[0];
  state.genealogy.unshift({ id: g.id, type: g.type, summary: g.summary, timestamp: g.created_at });
  state.genealogy = state.genealogy.slice(0, 25);
}

async function clearMapDB() {
  state.structures = [];
  state.clips = [];
  for (const p of state.players) { p.x = null; p.y = null; }
  await Promise.all([
    pool.query('DELETE FROM structures'),
    pool.query('DELETE FROM clips'),
    pool.query('UPDATE players SET x = NULL, y = NULL')
  ]);
}

function randomBrightColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 90%, 58%)`;
}

module.exports = {
  pool, state, initDB, randomBrightColor,
  createFaction, updateWarChest, createPlayer, updatePlayerPos,
  updatePlayerFaction, addStructure, removeStructuresNear,
  addClip, upvoteClip, logEvent, clearMapDB
};
