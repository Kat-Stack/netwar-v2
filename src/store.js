import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { CONFIG } from './config.js';
import { distToSegment, normalizeStructureType } from './sim/fluidSim.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const JSON_FILE = path.join(DATA_DIR, 'state.json');
const SIM_SNAP_FILE = path.join(DATA_DIR, 'sim-snapshot.json');

export function randomBrightColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 88%, 58%)`;
}

export function generateInviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data));
  fs.renameSync(tmpPath, filePath);
}

const DEFAULT_FACTIONS = [
  { name: 'Crimson Syndicate', color: '#ff3366', war_chest: 300 },
  { name: 'Cyber Cartel', color: '#00d2ff', war_chest: 300 },
  { name: 'Solar Vanguard', color: '#ffb800', war_chest: 300 }
];

function createDefaultCampaign() {
  return {
    campaignId: `s1-${Date.now().toString(36)}`,
    mapId: CONFIG.MAP_PRESET,
    pacing: CONFIG.PACING,
    startedAt: Date.now(),
    durationDays: CONFIG.CAMPAIGN_DURATION_DAYS,
    frontierStage: 0,
    frontierOverride: null,
    prizePool: 0,
    safezoneJson: null,
    pactsJson: null
  };
}

export class GameStore {
  constructor() {
    this.pool = null;
    this.usePostgres = Boolean(process.env.DATABASE_URL);
    this.nextIds = { faction: 1, player: 1, structure: 1, event: 1, drop: 1 };
    this.saveTimer = null;
    this.state = {
      campaign: createDefaultCampaign(),
      factions: {},
      players: [],
      structures: [],
      genealogy: [],
      recentDrops: [],
      prizePool: 0
    };
  }

  async init() {
    if (this.usePostgres) {
      const dbUrl = process.env.DATABASE_URL;
      const ssl =
        process.env.DATABASE_SSL === 'false' || /localhost|127\.0\.0\.1/.test(dbUrl)
          ? false
          : { rejectUnauthorized: false };
      this.pool = new pg.Pool({
        connectionString: dbUrl,
        ssl
      });
      await this._migratePostgres();
      await this._loadPostgres();
    } else {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      this._loadJson();
    }

    // Keep state.prizePool synced with state.campaign.prizePool
    this.state.prizePool = Number(this.state.campaign.prizePool || this.state.prizePool || 0);
    this.state.campaign.prizePool = this.state.prizePool;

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
      await this.logEvent('INIT', 'Season 1 Netwar Ground War initialized — Stage 1 Frontier open!');
    }
  }

  async _migratePostgres() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS campaign_state (
        id INTEGER PRIMARY KEY DEFAULT 1,
        campaign_id TEXT NOT NULL,
        map_id TEXT NOT NULL DEFAULT 'us',
        pacing TEXT NOT NULL DEFAULT 'campaign',
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        duration_days INTEGER NOT NULL DEFAULT 30,
        frontier_stage INTEGER NOT NULL DEFAULT 0,
        frontier_override INTEGER,
        prize_pool DOUBLE PRECISION NOT NULL DEFAULT 0,
        safezone_json JSONB,
        pacts_json JSONB,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE campaign_state ADD COLUMN IF NOT EXISTS pacts_json JSONB;

      CREATE TABLE IF NOT EXISTS shop_ledger (
        id SERIAL PRIMARY KEY,
        buyer_name TEXT NOT NULL,
        item_id TEXT NOT NULL,
        item_name TEXT,
        target_player_id INTEGER,
        target_handle TEXT,
        faction_id INTEGER,
        price DOUBLE PRECISION NOT NULL,
        war_chest_cut DOUBLE PRECISION NOT NULL DEFAULT 0,
        prize_pool_cut DOUBLE PRECISION NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS factions (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        parent_id INTEGER,
        war_chest INTEGER DEFAULT 250,
        domination_score DOUBLE PRECISION DEFAULT 0,
        war_score DOUBLE PRECISION DEFAULT 0,
        flags_captured INTEGER DEFAULT 0,
        mod_invite_code TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE factions ADD COLUMN IF NOT EXISTS mod_invite_code TEXT;
      ALTER TABLE factions ADD COLUMN IF NOT EXISTS war_score DOUBLE PRECISION DEFAULT 0;
      ALTER TABLE factions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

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
        chat_channel TEXT,
        joined_at TIMESTAMPTZ DEFAULT NOW(),
        presence TEXT DEFAULT 'resting',
        last_active_at TIMESTAMPTZ,
        rebel_live_ticks INTEGER DEFAULT 0,
        has_flag BOOLEAN DEFAULT TRUE,
        flag_regen_at BIGINT DEFAULT 0,
        stolen_flags_json JSONB DEFAULT '[]'::jsonb
      );
      ALTER TABLE players ADD COLUMN IF NOT EXISTS kick_id TEXT;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE players ADD COLUMN IF NOT EXISTS presence TEXT DEFAULT 'resting';
      ALTER TABLE players ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS rebel_live_ticks INTEGER DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS has_flag BOOLEAN DEFAULT TRUE;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS flag_regen_at BIGINT DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS stolen_flags_json JSONB DEFAULT '[]'::jsonb;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS rebel_shield_until BIGINT DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goo_hijacked_by_faction_id INTEGER;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goo_hijacked_by_player_id INTEGER;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goo_hijacked_by_handle TEXT;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goo_hijacked_until BIGINT DEFAULT 0;

      CREATE TABLE IF NOT EXISTS structures (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        x2 INTEGER,
        y2 INTEGER,
        faction_id INTEGER NOT NULL,
        owner_player_id INTEGER,
        hp INTEGER DEFAULT 100,
        max_hp INTEGER DEFAULT 100,
        expires_at BIGINT
      );
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS x2 INTEGER;
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS y2 INTEGER;
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS hp INTEGER DEFAULT 100;
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS max_hp INTEGER DEFAULT 100;
      ALTER TABLE structures ADD COLUMN IF NOT EXISTS expires_at BIGINT;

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
    const [campRes, facRes, plRes, stRes, genRes, dropRes] = await Promise.all([
      this.pool.query('SELECT * FROM campaign_state WHERE id = 1'),
      this.pool.query('SELECT * FROM factions ORDER BY id ASC'),
      this.pool.query('SELECT * FROM players ORDER BY id ASC'),
      this.pool.query('SELECT * FROM structures ORDER BY id ASC'),
      this.pool.query('SELECT * FROM genealogy_events ORDER BY id DESC LIMIT 40'),
      this.pool.query('SELECT * FROM shop_ledger ORDER BY id DESC LIMIT 12')
    ]);

    if (campRes.rows[0]) {
      const c = campRes.rows[0];
      this.state.campaign = {
        campaignId: c.campaign_id,
        mapId: c.map_id || CONFIG.MAP_PRESET,
        pacing: c.pacing || CONFIG.PACING,
        startedAt: new Date(c.started_at).getTime(),
        durationDays: Number(c.duration_days || CONFIG.CAMPAIGN_DURATION_DAYS),
        frontierStage: Number(c.frontier_stage || 0),
        frontierOverride: c.frontier_override != null ? Number(c.frontier_override) : null,
        prizePool: Number(c.prize_pool || 0),
        safezoneJson: c.safezone_json || null,
        pactsJson: c.pacts_json || null
      };
    } else {
      this.state.campaign = createDefaultCampaign();
      await this.saveCampaignState();
    }
    this.state.prizePool = this.state.campaign.prizePool;

    this.state.factions = {};
    for (const r of facRes.rows) {
      this.state.factions[r.id] = {
        ...r,
        domination_score: Number(r.domination_score || 0),
        war_score: Number(r.war_score || r.domination_score || 0),
        flags_captured: Number(r.flags_captured || 0),
        mod_invite_code: r.mod_invite_code || generateInviteCode()
      };
    }

    this.state.players = plRes.rows.map((p) => this._hydrateRuntimePlayer(p));
    this.state.structures = stRes.rows.map((s) => {
      const kind = normalizeStructureType(s.type);
      const defHp = CONFIG.STRUCTURE_HP[kind] || 100;
      return {
        id: s.id,
        type: kind,
        x: s.x,
        y: s.y,
        x2: s.x2 != null ? s.x2 : null,
        y2: s.y2 != null ? s.y2 : null,
        factionId: s.faction_id,
        ownerPlayerId: s.owner_player_id,
        hp: s.hp != null ? Number(s.hp) : defHp,
        maxHp: s.max_hp != null ? Number(s.max_hp) : defHp,
        expiresAt: s.expires_at != null ? Number(s.expires_at) : null
      };
    });
    this.state.genealogy = genRes.rows.map((g) => ({
      id: g.id,
      type: g.type,
      summary: g.summary,
      timestamp: g.created_at
    }));
    this.state.recentDrops = dropRes.rows.map((d) => ({
      id: d.id,
      buyerName: d.buyer_name,
      itemId: d.item_id,
      itemName: d.item_name || d.item_id,
      targetHandle: d.target_handle || '',
      price: Number(d.price || 0),
      createdAt: new Date(d.created_at).getTime()
    }));
  }

  _loadJson() {
    if (!fs.existsSync(JSON_FILE)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
      this.nextIds = { ...this.nextIds, ...(raw.nextIds || {}) };
      this.state.campaign = {
        ...createDefaultCampaign(),
        ...(raw.campaign || {}),
        prizePool: Number(raw.campaign?.prizePool ?? raw.prizePool ?? 0)
      };
      this.state.prizePool = this.state.campaign.prizePool;
      this.state.factions = {};
      for (const [id, f] of Object.entries(raw.factions || {})) {
        this.state.factions[id] = {
          ...f,
          domination_score: Number(f.domination_score || 0),
          war_score: Number(f.war_score ?? f.domination_score ?? 0),
          flags_captured: Number(f.flags_captured || 0)
        };
      }
      this.state.players = (raw.players || []).map((p) => this._hydrateRuntimePlayer(p));
      this.state.structures = (raw.structures || []).map((s) => {
        const kind = normalizeStructureType(s.type);
        const defHp = CONFIG.STRUCTURE_HP[kind] || 100;
        return {
          ...s,
          type: kind,
          hp: s.hp != null ? Number(s.hp) : defHp,
          maxHp: s.maxHp != null ? Number(s.maxHp) : defHp,
          expiresAt: s.expiresAt != null ? Number(s.expiresAt) : null
        };
      });
      this.state.genealogy = raw.genealogy || [];
      this.state.recentDrops = raw.recentDrops || [];

      const maxId = (arr) => arr.reduce((m, item) => Math.max(m, Number(item?.id) || 0), 0);
      this.nextIds.faction = Math.max(this.nextIds.faction || 1, maxId(Object.values(this.state.factions)) + 1);
      this.nextIds.player = Math.max(this.nextIds.player || 1, maxId(this.state.players) + 1);
      this.nextIds.structure = Math.max(this.nextIds.structure || 1, maxId(this.state.structures) + 1);
      this.nextIds.event = Math.max(this.nextIds.event || 1, maxId(this.state.genealogy) + 1);
      this.nextIds.drop = Math.max(this.nextIds.drop || 1, maxId(this.state.recentDrops) + 1);
    } catch (err) {
      console.warn('Could not read local state.json, starting fresh:', err.message);
    }
  }

  _writeJsonNow() {
    if (this.usePostgres) return;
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
        chat_channel: p.chat_channel || null,
        joined_at: p.joinedAt || Date.now(),
        presence: p.presence || 'resting',
        last_active_at: p.lastActiveAt || 0,
        rebel_live_ticks: p.rebelLiveTicks || 0,
        rebel_shield_until: p.rebelShieldUntil || 0,
        has_flag: p.hasFlag !== false,
        flag_regen_at: p.flagRegenAt || 0,
        stolen_flags_json: p.stolenFlags || [],
        goo_hijacked_by_faction_id: p.gooHijackedByFactionId ?? null,
        goo_hijacked_by_player_id: p.gooHijackedByPlayerId ?? null,
        goo_hijacked_by_handle: p.gooHijackedByHandle || null,
        goo_hijacked_until: p.gooHijackedUntil || 0
      }));
      this.state.campaign.prizePool = this.state.prizePool;
      const payload = {
        nextIds: this.nextIds,
        campaign: this.state.campaign,
        factions: this.state.factions,
        players: serializablePlayers,
        structures: this.state.structures,
        genealogy: this.state.genealogy,
        recentDrops: this.state.recentDrops.slice(0, 12),
        prizePool: this.state.prizePool
      };
      atomicWriteJson(JSON_FILE, payload);
    } catch (err) {
      console.error('JSON state save error:', err.message);
    }
  }

  _scheduleJsonSave() {
    if (this.usePostgres) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._writeJsonNow(), 250);
  }

  async saveCampaignState() {
    this.state.campaign.prizePool = this.state.prizePool;
    const c = this.state.campaign;
    if (this.usePostgres) {
      await this.pool.query(
        `INSERT INTO campaign_state (
           id, campaign_id, map_id, pacing, started_at, duration_days,
           frontier_stage, frontier_override, prize_pool, safezone_json, pacts_json, updated_at
         ) VALUES (1, $1, $2, $3, to_timestamp($4 / 1000.0), $5, $6, $7, $8, $9::jsonb, $10::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET
           campaign_id = EXCLUDED.campaign_id,
           map_id = EXCLUDED.map_id,
           pacing = EXCLUDED.pacing,
           started_at = EXCLUDED.started_at,
           duration_days = EXCLUDED.duration_days,
           frontier_stage = EXCLUDED.frontier_stage,
           frontier_override = EXCLUDED.frontier_override,
           prize_pool = EXCLUDED.prize_pool,
           safezone_json = EXCLUDED.safezone_json,
           pacts_json = EXCLUDED.pacts_json,
           updated_at = NOW()`,
        [
          c.campaignId,
          c.mapId,
          c.pacing,
          c.startedAt,
          c.durationDays,
          c.frontierStage,
          c.frontierOverride,
          c.prizePool,
          c.safezoneJson ? JSON.stringify(c.safezoneJson) : null,
          c.pactsJson ? JSON.stringify(c.pactsJson) : null
        ]
      );
    } else {
      this._scheduleJsonSave();
    }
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
        atomicWriteJson(SIM_SNAP_FILE, snapshot);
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

  /**
   * Periodic & graceful-shutdown full checkpoint: persists war_score, war_chest, mid-march positions,
   * presence, flags, hijacks, rebel shields, pacts, structure HP, campaign_state, and compressed fluid snapshot.
   */
  async flushCheckpoint(sim, safezone, diplomacy = null) {
    if (safezone) {
      this.state.campaign.safezoneJson = safezone.exportState();
    }
    if (diplomacy) {
      this.state.campaign.pactsJson = diplomacy.exportPacts();
    }
    this.state.campaign.frontierStage = sim.frontierStage;
    this.state.campaign.mapId = sim.map.id;
    this.state.campaign.pacing = CONFIG.PACING;

    if (this.usePostgres) {
      await this.saveCampaignState();
      for (const f of Object.values(this.state.factions)) {
        await this.pool.query(
          'UPDATE factions SET war_chest = $1, war_score = $2, domination_score = $3, flags_captured = $4 WHERE id = $5',
          [
            Math.round(f.war_chest || 0),
            Number((f.war_score || 0).toFixed(1)),
            Number((f.domination_score || 0).toFixed(1)),
            f.flags_captured || 0,
            f.id
          ]
        );
      }
      for (const p of this.state.players) {
        await this.pool.query(
          `UPDATE players
           SET x = $1, y = $2, presence = $3,
               last_active_at = CASE WHEN $4 > 0 THEN to_timestamp($4 / 1000.0) ELSE last_active_at END,
               rebel_live_ticks = $5, rebel_shield_until = $6,
               has_flag = $7, flag_regen_at = $8, stolen_flags_json = $9::jsonb,
               goo_hijacked_by_faction_id = $10, goo_hijacked_by_player_id = $11,
               goo_hijacked_by_handle = $12, goo_hijacked_until = $13
           WHERE id = $14`,
          [
            p.x != null ? Number(p.x.toFixed(4)) : null,
            p.y != null ? Number(p.y.toFixed(4)) : null,
            p.presence || 'resting',
            p.lastActiveAt || 0,
            p.rebelLiveTicks || 0,
            p.rebelShieldUntil || 0,
            p.hasFlag !== false,
            p.flagRegenAt || 0,
            JSON.stringify(p.stolenFlags || []),
            p.gooHijackedByFactionId ?? null,
            p.gooHijackedByPlayerId ?? null,
            p.gooHijackedByHandle || null,
            p.gooHijackedUntil || 0,
            p.id
          ]
        );
      }
      for (const s of this.state.structures) {
        await this.pool.query('UPDATE structures SET hp = $1, faction_id = $2 WHERE id = $3', [
          Math.round(s.hp ?? 100),
          s.factionId,
          s.id
        ]);
      }
    } else {
      clearTimeout(this.saveTimer);
      this._writeJsonNow();
    }

    await this.saveSimSnapshot(sim.exportSnapshot());
  }

  async close() {
    clearTimeout(this.saveTimer);
    if (!this.usePostgres) this._writeJsonNow();
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }

  _hydrateRuntimePlayer(p) {
    const isBot = Boolean(p.is_bot);
    const lastActiveMs = p.last_active_at ? new Date(p.last_active_at).getTime() : 0;
    const joinedMs = p.joined_at ? new Date(p.joined_at).getTime() : Date.now();
    const stolen = Array.isArray(p.stolen_flags_json) ? p.stolen_flags_json : [];
    const now = Date.now();
    const hijackUntil = Number(p.goo_hijacked_until || 0);
    const hijackActive = hijackUntil > now && p.goo_hijacked_by_faction_id != null;

    return {
      id: p.id,
      handle: p.handle,
      role: p.role || 'streamer',
      faction_id: Number(p.faction_id),
      x: p.x != null ? Number(p.x) : null,
      y: p.y != null ? Number(p.y) : null,
      kick_id: p.kick_id || null,
      discord_id: p.discord_id || null,
      is_bot: isBot,
      chat_platform: p.chat_platform || null,
      chat_channel: p.chat_channel || null,
      irl_token: p.irl_token || crypto.randomBytes(8).toString('hex'),
      joinedAt: Number.isFinite(joinedMs) ? joinedMs : now,

      // Presence & Late-Joiner Rebel state
      presence: isBot ? 'live' : p.presence === 'live' ? 'live' : 'resting',
      lastActiveAt: Number.isFinite(lastActiveMs) ? lastActiveMs : 0,
      liveUntil: isBot
        ? Number.MAX_SAFE_INTEGER
        : p.presence === 'live'
          ? now + CONFIG.LIVE_IDLE_TIMEOUT_MS
          : 0,
      manualPresence: null,
      combatLogoutUntil: 0,
      rebelLiveTicks: Number(p.rebel_live_ticks || 0),
      rebelShieldUntil: Number(p.rebel_shield_until || 0),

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
      hasFlag: p.has_flag !== false,
      flagRegenAt: Number(p.flag_regen_at || 0),
      stolenFlags: stolen,
      gooHijackedByFactionId: hijackActive ? Number(p.goo_hijacked_by_faction_id) : null,
      gooHijackedByPlayerId: hijackActive && p.goo_hijacked_by_player_id != null ? Number(p.goo_hijacked_by_player_id) : null,
      gooHijackedByHandle: hijackActive ? p.goo_hijacked_by_handle || null : null,
      gooHijackedUntil: hijackActive ? hijackUntil : 0,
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
        war_score: Number(res.rows[0].war_score || 0),
        flags_captured: Number(res.rows[0].flags_captured || 0)
      };
    } else {
      while (this.state.factions[this.nextIds.faction]) this.nextIds.faction++;
      f = {
        id: this.nextIds.faction++,
        name,
        color,
        parent_id: parentId,
        war_chest: warChest,
        domination_score: 0,
        war_score: 0,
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

  async addWarScore(factionId, deltaScore, deltaCredits = 0) {
    const f = this.state.factions[factionId];
    if (!f) return;
    f.war_score = Number(((f.war_score || 0) + deltaScore).toFixed(1));
    if (deltaCredits) f.war_chest = Math.max(0, Math.round((f.war_chest || 0) + deltaCredits));
    if (this.usePostgres) {
      await this.pool.query('UPDATE factions SET war_score = $1, war_chest = $2 WHERE id = $3', [
        f.war_score,
        f.war_chest,
        factionId
      ]);
    } else {
      this._scheduleJsonSave();
    }
  }

  async addFlagCaptureStat(factionId, bonusCredits = 0, bonusScore = 0) {
    const f = this.state.factions[factionId];
    if (!f) return;
    f.flags_captured = (f.flags_captured || 0) + 1;
    f.war_chest = (f.war_chest || 0) + Math.round(bonusCredits);
    f.war_score = Number(((f.war_score || 0) + bonusScore).toFixed(1));
    if (this.usePostgres) {
      await this.pool.query(
        'UPDATE factions SET flags_captured = flags_captured + 1, war_chest = $1, war_score = $2 WHERE id = $3',
        [f.war_chest, f.war_score, factionId]
      );
    } else {
      this._scheduleJsonSave();
    }
  }

  async recordShopPurchase({
    buyerName,
    itemId,
    itemName,
    targetPlayerId,
    targetHandle,
    factionId,
    price,
    warChestCut,
    prizePoolCut
  }) {
    this.state.prizePool = Number(((this.state.prizePool || 0) + prizePoolCut).toFixed(2));
    this.state.campaign.prizePool = this.state.prizePool;

    const entry = {
      id: this.nextIds.drop++,
      buyerName,
      itemId,
      itemName,
      targetHandle,
      price,
      createdAt: Date.now()
    };
    this.state.recentDrops.unshift(entry);
    this.state.recentDrops = this.state.recentDrops.slice(0, 12);

    if (this.usePostgres) {
      await this.pool.query(
        `INSERT INTO shop_ledger
           (buyer_name, item_id, item_name, target_player_id, target_handle, faction_id, price, war_chest_cut, prize_pool_cut)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [buyerName, itemId, itemName, targetPlayerId, targetHandle, factionId, price, warChestCut, prizePoolCut]
      );
      await this.saveCampaignState();
    } else {
      this._scheduleJsonSave();
    }
    return entry;
  }

  async createPlayer({
    handle,
    role = 'streamer',
    factionId,
    x = null,
    y = null,
    kickId = null,
    discordId = null,
    isBot = false,
    presence = 'live',
    rebelLiveTicks = 0
  }) {
    let raw;
    if (this.usePostgres) {
      const res = await this.pool.query(
        `INSERT INTO players (handle, role, faction_id, x, y, kick_id, discord_id, is_bot, presence, last_active_at, rebel_live_ticks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10) RETURNING *`,
        [handle, role, factionId, x, y, kickId, discordId, isBot, presence, rebelLiveTicks]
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
        is_bot: isBot,
        presence,
        last_active_at: Date.now(),
        rebel_live_ticks: rebelLiveTicks
      };
      this._scheduleJsonSave();
    }
    const hydrated = this._hydrateRuntimePlayer(raw);
    this.state.players.push(hydrated);
    return hydrated;
  }

  async updatePlayerKickId(playerId, kickId) {
    const p = this.state.players.find((pl) => pl.id === playerId);
    if (p) p.kick_id = kickId;
    if (this.usePostgres) {
      await this.pool.query('UPDATE players SET kick_id = $1 WHERE id = $2', [kickId, playerId]);
    } else {
      this._scheduleJsonSave();
    }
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

  async addStructure({ type, x, y, x2 = null, y2 = null, factionId, ownerPlayerId, hp = null, expiresAt = null }) {
    const kind = normalizeStructureType(type);
    const maxHp = CONFIG.STRUCTURE_HP[kind] || 100;
    const initHp = hp != null ? hp : maxHp;
    let obj;
    if (this.usePostgres) {
      const res = await this.pool.query(
        `INSERT INTO structures (type, x, y, x2, y2, faction_id, owner_player_id, hp, max_hp, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [kind, x, y, x2, y2, factionId, ownerPlayerId, initHp, maxHp, expiresAt]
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
        ownerPlayerId: s.owner_player_id,
        hp: Number(s.hp ?? maxHp),
        maxHp: Number(s.max_hp ?? maxHp),
        expiresAt: s.expires_at != null ? Number(s.expires_at) : null
      };
    } else {
      obj = {
        id: this.nextIds.structure++,
        type: kind,
        x,
        y,
        x2,
        y2,
        factionId,
        ownerPlayerId,
        hp: initHp,
        maxHp,
        expiresAt
      };
      this._scheduleJsonSave();
    }
    this.state.structures.push(obj);
    return obj;
  }

  async removeStructureById(structureId) {
    const before = this.state.structures.length;
    this.state.structures = this.state.structures.filter((s) => s.id !== structureId);
    if (this.state.structures.length === before) return false;
    if (this.usePostgres) {
      await this.pool.query('DELETE FROM structures WHERE id = $1', [structureId]);
    } else {
      this._scheduleJsonSave();
    }
    return true;
  }

  async splitWallStructure(wall, stubs) {
    await this.removeStructureById(wall.id);
    const created = [];
    for (const st of stubs || []) {
      const stubObj = await this.addStructure({
        type: 'wall',
        x: st.x,
        y: st.y,
        x2: st.x2,
        y2: st.y2,
        factionId: wall.factionId,
        ownerPlayerId: wall.ownerPlayerId,
        hp: CONFIG.STRUCTURE_HP.wall
      });
      created.push(stubObj);
    }
    return created;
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

  async updateStructureCoords(structureId, x, y, x2 = null, y2 = null) {
    const s = this.state.structures.find((st) => st.id === structureId);
    if (!s) return;
    s.x = x;
    s.y = y;
    s.x2 = x2;
    s.y2 = y2;
    if (this.usePostgres) {
      await this.pool.query('UPDATE structures SET x = $1, y = $2, x2 = $3, y2 = $4 WHERE id = $5', [
        x,
        y,
        x2,
        y2,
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

  async resetRound({ keepPlayers = true, resetCampaign = false } = {}) {
    this.state.structures = [];
    for (const f of Object.values(this.state.factions)) {
      f.domination_score = 0;
      f.war_score = 0;
      f.flags_captured = 0;
    }
    for (const p of this.state.players) {
      p.targetX = null;
      p.targetY = null;
      p.hasFlag = true;
      p.flagRegenAt = 0;
      p.stolenFlags = [];
      p.gooHijackedByFactionId = null;
      p.gooHijackedByPlayerId = null;
      p.gooHijackedByHandle = null;
      p.gooHijackedUntil = 0;
      p.clashCooldownUntil = 0;
      p.rebelShieldUntil = 0;
      if (!keepPlayers) {
        p.x = null;
        p.y = null;
      }
    }
    this.state.campaign.pactsJson = null;
    if (resetCampaign) {
      this.state.campaign.campaignId = `s1-${Date.now().toString(36)}`;
      this.state.campaign.startedAt = Date.now();
      this.state.campaign.frontierStage = 0;
      this.state.campaign.frontierOverride = null;
      this.state.campaign.safezoneJson = null;
      this.state.prizePool = 0;
      this.state.campaign.prizePool = 0;
      this.state.recentDrops = [];
    }
    await this.clearSimSnapshot();
    if (this.usePostgres) {
      await this.pool.query('DELETE FROM structures');
      await this.pool.query('UPDATE factions SET war_score = 0, domination_score = 0, flags_captured = 0');
      if (!keepPlayers) {
        await this.pool.query(
          `UPDATE players
           SET x = NULL, y = NULL, has_flag = TRUE, flag_regen_at = 0, stolen_flags_json = '[]'::jsonb,
               rebel_shield_until = 0, goo_hijacked_by_faction_id = NULL, goo_hijacked_by_player_id = NULL,
               goo_hijacked_by_handle = NULL, goo_hijacked_until = 0`
        );
      } else {
        await this.pool.query(
          `UPDATE players
           SET has_flag = TRUE, flag_regen_at = 0, stolen_flags_json = '[]'::jsonb,
               rebel_shield_until = 0, goo_hijacked_by_faction_id = NULL, goo_hijacked_by_player_id = NULL,
               goo_hijacked_by_handle = NULL, goo_hijacked_until = 0`
        );
      }
      await this.saveCampaignState();
    } else {
      this._scheduleJsonSave();
    }
  }
}
