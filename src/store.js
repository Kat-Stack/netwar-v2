import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const JSON_FILE = path.join(DATA_DIR, 'state.json');
const SIM_SNAP_FILE = path.join(DATA_DIR, 'sim-snapshot.json');

export function randomBrightColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 88%, 58%)`;
}

export function generateInviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function distToSegment(px, py, x1, y1, x2, y2) {
  if (x2 == null || y2 == null || (x1 === x2 && y1 === y2)) return Math.hypot(px - x1, py - y1);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const DEFAULT_FACTIONS = [
  { name: 'Crimson Syndicate', color: '#ff3366', war_chest: 300 },
  { name: 'Cyber Cartel', color: '#00d2ff', war_chest: 300 },
  { name: 'Solar Vanguard', color: '#ffb800', war_chest: 300 }
];

export class GameStore {
  constructor() {
    this.pool = null;
    this.usePostgres = Boolean(process.env.DATABASE_URL);
    this.nextIds = { faction: 1, player: 1, structure: 1, event: 1 };
    this.saveTimer = null;
    this.state = {
      factions: {},
      players: [],
      structures: [],
      genealogy: [],
      prizePool: 0
    };
  }

  async init() {
    if (this.usePostgres) {
      this.pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false }
      });
      await this._migratePostgres();
      await this._loadPostgres();
    } else {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      this._loadJson();
    }

    // Ensure every loaded faction has a Mod Invite Code
    for (const f of Object.values(this.state.factions)) {
      if (!f.mod_invite_code) {
        f.mod_invite_code = generateInviteCode();
        if (this.usePostgres) {
          await this.pool.query('UPDATE factions SET mod_invite_code = $1 WHERE id = $2', [
            f.mod_invite_code,
            f.id
          ]);
        } else {
          this._scheduleJsonSave();
        }
      }
    }

    if (Object.keys(this.state.factions).length === 0) {
      for (const f of DEFAULT_FACTIONS) {
        await this.createFaction(f.name, f.color, null, f.war_chest);
      }
      await this.logEvent('INIT', 'New Netwar Ground War theater initialized with 3 starter factions.');
    }
  }

  async _migratePostgres() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS factions (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        parent_id INTEGER,
        war_chest INTEGER DEFAULT 250,
        domination_score DOUBLE PRECISION DEFAULT 0,
        flags_captured INTEGER DEFAULT 0,
        mod_invite_code TEXT
      );
      ALTER TABLE factions ADD COLUMN IF NOT EXISTS mod_invite_code TEXT;

      CREATE TABLE IF NOT EXISTS players (
        id SERIAL PRIMARY KEY,
        handle TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL DEFAULT 'streamer',
        faction_id INTEGER NOT NULL,
        x DOUBLE PRECISION,
        y DOUBLE PRECISION,
        kick_id TEXT,
        discord_id TEXT,
        is_bot BOOLEAN DEFAULT FALSE,
        chat_platform TEXT,
        chat_channel TEXT
      );
      ALTER TABLE players ADD COLUMN IF NOT EXISTS kick_id TEXT;

      CREATE TABLE IF NOT EXISTS structures (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        x2 INTEGER,
        y2 INTEGER,
        faction_id INTEGER NOT NULL,
        owner_player_id INTEGER
      );
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS x2 INTEGER;
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS y2 INTEGER;

      CREATE TABLE IF NOT EXISTS genealogy_events (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sim_snapshots (
        id INTEGER PRIMARY KEY DEFAULT 1,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  }

  async _loadPostgres() {
    const [facRes, plRes, stRes, genRes] = await Promise.all([
      this.pool.query('SELECT * FROM factions ORDER BY id ASC'),
      this.pool.query('SELECT * FROM players ORDER BY id ASC'),
      this.pool.query('SELECT * FROM structures ORDER BY id ASC'),
      this.pool.query('SELECT * FROM genealogy_events ORDER BY id DESC LIMIT 40')
    ]);

    this.state.factions = {};
    for (const r of facRes.rows) {
      this.state.factions[r.id] = {
        ...r,
        domination_score: Number(r.domination_score || 0),
        flags_captured: Number(r.flags_captured || 0),
        mod_invite_code: r.mod_invite_code || generateInviteCode()
      };
    }

    this.state.players = plRes.rows.map((p) => this._hydrateRuntimePlayer(p));
    this.state.structures = stRes.rows.map((s) => ({
      id: s.id,
      type: s.type,
      x: s.x,
      y: s.y,
      x2: s.x2 != null ? s.x2 : null,
      y2: s.y2 != null ? s.y2 : null,
      factionId: s.faction_id,
      ownerPlayerId: s.owner_player_id
    }));
    this.state.genealogy = genRes.rows.map((g) => ({
      id: g.id,
      type: g.type,
      summary: g.summary,
      timestamp: g.created_at
    }));
  }

  _loadJson() {
    if (!fs.existsSync(JSON_FILE)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
      this.nextIds = { ...this.nextIds, ...(raw.nextIds || {}) };
      this.state.factions = raw.factions || {};
      this.state.players = (raw.players || []).map((p) => this._hydrateRuntimePlayer(p));
      this.state.structures = raw.structures || [];
      this.state.genealogy = raw.genealogy || [];
      this.state.prizePool = Number(raw.prizePool || 0);
    } catch (err) {
      console.warn('Could not read local state.json, starting fresh:', err.message);
    }
  }

  _scheduleJsonSave() {
    if (this.usePostgres) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        const serializablePlayers = this.state.players.map((p) => ({
          id: p.id,
          handle: p.handle,
          role: p.role,
          faction_id: p.faction_id,
          x: p.x,
          y: p.y,
          kick_id: p.kick_id || null,
          discord_id: p.discord_id || null,
          is_bot: Boolean(p.is_bot),
          chat_platform: p.chat_platform || null,
          chat_channel: p.chat_channel || null
        }));
        const payload = {
          nextIds: this.nextIds,
          factions: this.state.factions,
          players: serializablePlayers,
          structures: this.state.structures,
          genealogy: this.state.genealogy,
          prizePool: this.state.prizePool
        };
        fs.writeFileSync(JSON_FILE, JSON.stringify(payload, null, 2));
      } catch (err) {
        console.error('JSON state save error:', err.message);
      }
    }, 250);
  }

  async saveSimSnapshot(snapshot) {
    if (!snapshot) return;
    try {
      if (this.usePostgres) {
        await this.pool.query(
          `INSERT INTO sim_snapshots (id, payload, updated_at)
           VALUES (1, $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
          [JSON.stringify(snapshot)]
        );
      } else {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(SIM_SNAP_FILE, JSON.stringify(snapshot));
      }
    } catch (err) {
      console.error('saveSimSnapshot error:', err.message);
    }
  }

  async loadSimSnapshot() {
    try {
      if (this.usePostgres) {
        const res = await this.pool.query('SELECT payload FROM sim_snapshots WHERE id = 1');
        return res.rows[0]?.payload || null;
      }
      if (!fs.existsSync(SIM_SNAP_FILE)) return null;
      return JSON.parse(fs.readFileSync(SIM_SNAP_FILE, 'utf8'));
    } catch (err) {
      console.warn('loadSimSnapshot warning:', err.message);
      return null;
    }
  }

  async clearSimSnapshot() {
    try {
      if (this.usePostgres) {
        await this.pool.query('DELETE FROM sim_snapshots WHERE id = 1');
      } else if (fs.existsSync(SIM_SNAP_FILE)) {
        fs.unlinkSync(SIM_SNAP_FILE);
      }
    } catch {
      // ignore
    }
  }

  _hydrateRuntimePlayer(p) {
    return {
      id: p.id,
      handle: p.handle,
      role: p.role || 'streamer',
      faction_id: Number(p.faction_id),
      x: p.x != null ? Number(p.x) : null,
      y: p.y != null ? Number(p.y) : null,
      kick_id: p.kick_id || null,
      discord_id: p.discord_id || null,
      is_bot: Boolean(p.is_bot || String(p.handle || '').startsWith('Bot_')),
      chat_platform: p.chat_platform || null,
      chat_channel: p.chat_channel || null,

      // Ephemeral simulation state
      targetX: null,
      targetY: null,
      speedMult: 1.0,
      speedBoostUntil: 0,
      irlLinked: false,
      irlHybridAvatar: false,
      irlBoost: 1.0,
      irlLastMoveAt: 0,
      irlLastLat: null,
      irlLastLng: null,
      gangCount: 0,
      gangMult: 1.0,
      hasFlag: true,
      flagRegenAt: 0,
      stolenFlags: [],
      clashCooldownUntil: 0,
      inSafezone: false,
      chatHype: 0
    };
  }

  async createFaction(name, color, parentId = null, warChest = 250) {
    const inviteCode = generateInviteCode();
    let f;
    if (this.usePostgres) {
      const res = await this.pool.query(
        'INSERT INTO factions (name, color, parent_id, war_chest, mod_invite_code) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [name, color, parentId, warChest, inviteCode]
      );
      f = {
        ...res.rows[0],
        domination_score: Number(res.rows[0].domination_score || 0),
        flags_captured: Number(res.rows[0].flags_captured || 0)
      };
    } else {
      f = {
        id: this.nextIds.faction++,
        name,
        color,
        parent_id: parentId,
        war_chest: warChest,
        domination_score: 0,
        flags_captured: 0,
        mod_invite_code: inviteCode
      };
      this._scheduleJsonSave();
    }
    this.state.factions[f.id] = f;
    return f;
  }

  verifyModInviteCode(factionId, code) {
    const f = this.state.factions[factionId];
    if (!f) return false;
    return String(code || '').trim().toUpperCase() === String(f.mod_invite_code || '').toUpperCase();
  }

  async updateWarChest(factionId, newAmount) {
    const amt = Math.max(0, Math.round(newAmount));
    if (this.state.factions[factionId]) this.state.factions[factionId].war_chest = amt;
    if (this.usePostgres) {
      await this.pool.query('UPDATE factions SET war_chest = $1 WHERE id = $2', [amt, factionId]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async addFlagCaptureStat(factionId, bonusCredits = 0) {
    const f = this.state.factions[factionId];
    if (!f) return;
    f.flags_captured = (f.flags_captured || 0) + 1;
    f.war_chest = (f.war_chest || 0) + bonusCredits;
    if (this.usePostgres) {
      await this.pool.query(
        'UPDATE factions SET flags_captured = flags_captured + 1, war_chest = $1 WHERE id = $2',
        [f.war_chest, factionId]
      );
    } else {
      this._scheduleJsonSave();
    }
  }

  async createPlayer({
    handle,
    role = 'streamer',
    factionId,
    x = null,
    y = null,
    kickId = null,
    discordId = null,
    isBot = false
  }) {
    let raw;
    if (this.usePostgres) {
      const res = await this.pool.query(
        `INSERT INTO players (handle, role, faction_id, x, y, kick_id, discord_id, is_bot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [handle, role, factionId, x, y, kickId, discordId, isBot]
      );
      raw = res.rows[0];
    } else {
      raw = {
        id: this.nextIds.player++,
        handle,
        role,
        faction_id: factionId,
        x,
        y,
        kick_id: kickId,
        discord_id: discordId,
        is_bot: isBot
      };
      this._scheduleJsonSave();
    }
    const hydrated = this._hydrateRuntimePlayer(raw);
    this.state.players.push(hydrated);
    return hydrated;
  }

  async updatePlayerPos(playerId, x, y) {
    const p = this.state.players.find((pl) => pl.id === playerId);
    if (p) {
      p.x = x;
      p.y = y;
    }
    if (this.usePostgres) {
      await this.pool.query('UPDATE players SET x = $1, y = $2 WHERE id = $3', [x, y, playerId]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async updatePlayerChatLink(playerId, platform, channel) {
    const p = this.state.players.find((pl) => pl.id === playerId);
    if (p) {
      p.chat_platform = platform || null;
      p.chat_channel = channel || null;
    }
    if (this.usePostgres) {
      await this.pool.query('UPDATE players SET chat_platform = $1, chat_channel = $2 WHERE id = $3', [
        platform || null,
        channel || null,
        playerId
      ]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async updatePlayerFaction(playerId, newFactionId) {
    const p = this.state.players.find((pl) => pl.id === playerId);
    if (p) p.faction_id = newFactionId;
    for (const s of this.state.structures) {
      if (s.ownerPlayerId === playerId) s.factionId = newFactionId;
    }
    if (this.usePostgres) {
      await this.pool.query('UPDATE players SET faction_id = $1 WHERE id = $2', [newFactionId, playerId]);
      await this.pool.query('UPDATE structures SET faction_id = $1 WHERE owner_player_id = $2', [
        newFactionId,
        playerId
      ]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async addStructure({ type, x, y, x2 = null, y2 = null, factionId, ownerPlayerId }) {
    let obj;
    if (this.usePostgres) {
      const res = await this.pool.query(
        'INSERT INTO structures (type, x, y, x2, y2, faction_id, owner_player_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
        [type, x, y, x2, y2, factionId, ownerPlayerId]
      );
      const s = res.rows[0];
      obj = {
        id: s.id,
        type: s.type,
        x: s.x,
        y: s.y,
        x2: s.x2 != null ? s.x2 : null,
        y2: s.y2 != null ? s.y2 : null,
        factionId: s.faction_id,
        ownerPlayerId: s.owner_player_id
      };
    } else {
      obj = {
        id: this.nextIds.structure++,
        type,
        x,
        y,
        x2,
        y2,
        factionId,
        ownerPlayerId
      };
      this._scheduleJsonSave();
    }
    this.state.structures.push(obj);
    return obj;
  }

  async updateStructureFaction(structureId, newFactionId) {
    const s = this.state.structures.find((st) => st.id === structureId);
    if (!s || s.factionId === newFactionId) return;
    s.factionId = newFactionId;
    if (this.usePostgres) {
      await this.pool.query('UPDATE structures SET faction_id = $1 WHERE id = $2', [
        newFactionId,
        structureId
      ]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async removeStructuresNear(x, y, radius = 4, onlyFactionId = null) {
    const toDelete = this.state.structures
      .filter((s) => {
        if (onlyFactionId != null && s.factionId !== onlyFactionId) return false;
        return distToSegment(x, y, s.x, s.y, s.x2, s.y2) <= radius;
      })
      .map((s) => s.id);

    if (toDelete.length === 0) return 0;
    this.state.structures = this.state.structures.filter((s) => !toDelete.includes(s.id));
    if (this.usePostgres) {
      await this.pool.query('DELETE FROM structures WHERE id = ANY($1::int[])', [toDelete]);
    } else {
      this._scheduleJsonSave();
    }
    return toDelete.length;
  }

  async logEvent(type, summary) {
    let g;
    if (this.usePostgres) {
      const res = await this.pool.query(
        'INSERT INTO genealogy_events (type, summary) VALUES ($1, $2) RETURNING *',
        [type, summary]
      );
      g = {
        id: res.rows[0].id,
        type: res.rows[0].type,
        summary: res.rows[0].summary,
        timestamp: res.rows[0].created_at
      };
    } else {
      g = {
        id: this.nextIds.event++,
        type,
        summary,
        timestamp: new Date().toISOString()
      };
      this._scheduleJsonSave();
    }
    this.state.genealogy.unshift(g);
    this.state.genealogy = this.state.genealogy.slice(0, 40);
    return g;
  }

  async clearBots() {
    const botIds = this.state.players.filter((p) => p.is_bot).map((p) => p.id);
    if (!botIds.length) return 0;
    this.state.players = this.state.players.filter((p) => !p.is_bot);
    if (this.usePostgres) {
      await this.pool.query('DELETE FROM players WHERE is_bot = TRUE');
    } else {
      this._scheduleJsonSave();
    }
    return botIds.length;
  }

  async resetRound({ keepPlayers = true } = {}) {
    this.state.structures = [];
    for (const f of Object.values(this.state.factions)) {
      f.domination_score = 0;
    }
    for (const p of this.state.players) {
      p.targetX = null;
      p.targetY = null;
      p.hasFlag = true;
      p.flagRegenAt = 0;
      p.stolenFlags = [];
      p.clashCooldownUntil = 0;
      if (!keepPlayers) {
        p.x = null;
        p.y = null;
      }
    }
    await this.clearSimSnapshot();
    if (this.usePostgres) {
      await this.pool.query('DELETE FROM structures');
      if (!keepPlayers) await this.pool.query('UPDATE players SET x = NULL, y = NULL');
    } else {
      this._scheduleJsonSave();
    }
  }
}
