import { CONFIG } from '../config.js';
import { TwitchChatAdapter, TWITCH_CHANNEL_RE } from './twitch.js';
import { KickChatAdapter, KICK_SLUG_RE } from './kick.js';
import { MockChatSwarm } from './mock.js';

const USER_LAST_MSG_CAP = 50_000;
const USER_PRUNE_INTERVAL_MS = 60_000;

/**
 * Unified multi-platform Chat -> Goo/Clash Fuel manager.
 * Features sub-linear anti-zerg scaling so big chats still have an edge while smaller
 * coordinated chats can genuinely fight back, and wakes Resting streamers into LIVE state!
 */
export class ChatFuelManager {
  constructor({ store, sim, combat, arePactAllies = null, onPulse, onWake }) {
    this.store = store;
    this.sim = sim;
    this.combat = combat;
    this.arePactAllies = arePactAllies;
    this.onPulse = onPulse;
    this.onWake = onWake;

    this.adapters = new Map();
    this.userLastMsg = new Map();
    this.hypeWindow = new Map();
    this._lastUserPruneAt = 0;
    this.swarm = new MockChatSwarm((playerId, msg) => this.ingestMessage(playerId, msg));
  }

  connectChannel(playerId, platform, channel, onStatus) {
    this.disconnectChannel(playerId);
    const plat = String(platform || '').toLowerCase();
    const cleanChan = String(channel || '').replace(/^#/, '').trim().toLowerCase();
    if (!cleanChan) return { ok: false, reason: 'Channel name or ID required.' };

    const handleMsg = (msg) => this.ingestMessage(playerId, msg);
    const handleStatus = (st) => {
      const entry = this.adapters.get(playerId);
      if (entry) entry.status = st;
      if (onStatus) onStatus(st);
    };

    let adapter = null;
    if (plat === 'twitch') {
      if (!TWITCH_CHANNEL_RE.test(cleanChan)) {
        return { ok: false, reason: 'Invalid Twitch channel name (use 1-25 letters, digits, or underscores).' };
      }
      adapter = new TwitchChatAdapter(cleanChan, handleMsg, handleStatus);
    } else if (plat === 'kick') {
      if (!KICK_SLUG_RE.test(cleanChan)) {
        return { ok: false, reason: 'Invalid Kick channel slug or numeric chatroom ID.' };
      }
      adapter = new KickChatAdapter(cleanChan, handleMsg, handleStatus);
    } else {
      return {
        ok: false,
        reason: `Direct adapter "${plat}" not yet enabled — use Kick, Twitch, Swarm, or POST /api/chat-ingest.`
      };
    }

    this.adapters.set(playerId, {
      adapter,
      platform: plat,
      channel: cleanChan,
      status: { connected: false, info: `Connecting to ${plat}...` }
    });
    adapter.connect();
    return { ok: true };
  }

  disconnectChannel(playerId) {
    const existing = this.adapters.get(playerId);
    if (existing) {
      existing.adapter.disconnect();
      this.adapters.delete(playerId);
    }
  }

  toggleSwarm(playerId, handle, enable, rate = 4) {
    if (enable) {
      this.swarm.start(playerId, handle, rate);
      return true;
    }
    this.swarm.stop(playerId);
    return false;
  }

  ingestMessage(
    playerId,
    { platform = 'web', userId, username = 'Viewer', text = '', timestamp = Date.now(), allowWake = true }
  ) {
    const player = this.store.state.players.find((p) => p.id === playerId);
    if (!player || player.role !== 'streamer') {
      return { accepted: false, reason: 'Target is not an active streamer.' };
    }

    const dedupeKey = `${playerId}:${userId || String(username || 'viewer').toLowerCase()}`;
    const prev = this.userLastMsg.get(dedupeKey) || 0;
    if (timestamp - prev < CONFIG.CHAT_USER_COOLDOWN_MS) {
      return { accepted: false, reason: 'user_cooldown' };
    }
    this.userLastMsg.set(dedupeKey, timestamp);
    if (this.userLastMsg.size > USER_LAST_MSG_CAP) {
      this._pruneUserLastMsg(timestamp);
    }

    // Real chat wakes a Resting streamer into LIVE state; test/web cheers with allowWake=false never wake!
    if (allowWake) {
      if (this.onWake) {
        this.onWake(player, 'chat', timestamp);
      } else {
        player.presence = 'live';
        player.lastActiveAt = timestamp;
        player.liveUntil = timestamp + CONFIG.LIVE_IDLE_TIMEOUT_MS;
      }
    } else if (player.presence !== 'live' && !player.is_bot) {
      return { accepted: false, reason: 'streamer_resting' };
    }

    let win = this.hypeWindow.get(playerId);
    if (!win) {
      win = [];
      this.hypeWindow.set(playerId, win);
    }
    win.push(timestamp);
    const cutoff = timestamp - CONFIG.CHAT_HYPE_WINDOW_MS;
    while (win.length && win[0] < cutoff) win.shift();
    player.chatHype = Number((win.length / (CONFIG.CHAT_HYPE_WINDOW_MS / 1000)).toFixed(2));

    // Sub-linear anti-zerg damping: big chats stay strong, smaller active chats stay competitive!
    const hypeDamp = 1 / (1 + (player.chatHype || 0) * (CONFIG.CHAT_HYPE_DAMP || 0.14));
    const pulseAmt = CONFIG.CHAT_GOO_PULSE * hypeDamp;

    if (player.x != null && player.y != null) {
      this.sim.applySurge(player.x, player.y, player.faction_id, 2, pulseAmt, {
        arePactAllies: this.arePactAllies,
        respectHomeShield: true
      });
    }

    const clashNudge = CONFIG.CHAT_CLASH_NUDGE * hypeDamp;
    const nudgeRes = this.combat.nudgeClashForPlayer(player.id, clashNudge, false, { isPaid: false });
    const pushedClash = Boolean(nudgeRes?.pushed ?? nudgeRes);

    if (this.onPulse) {
      this.onPulse({
        playerId: player.id,
        handle: player.handle,
        factionId: player.faction_id,
        platform,
        username: String(username).slice(0, 24),
        text: String(text).slice(0, 120),
        chatHype: player.chatHype,
        pushedClash
      });
    }

    return { accepted: true, chatHype: player.chatHype, pushedClash };
  }

  _pruneUserLastMsg(now) {
    const expiry = Math.max(CONFIG.CHAT_USER_COOLDOWN_MS * 4, 15_000);
    for (const [key, ts] of this.userLastMsg.entries()) {
      if (now - ts >= expiry) {
        this.userLastMsg.delete(key);
      }
    }
    if (this.userLastMsg.size > USER_LAST_MSG_CAP) {
      const toDrop = this.userLastMsg.size - Math.floor(USER_LAST_MSG_CAP * 0.8);
      let dropped = 0;
      for (const key of this.userLastMsg.keys()) {
        this.userLastMsg.delete(key);
        if (++dropped >= toDrop) break;
      }
    }
    this._lastUserPruneAt = now;
  }

  decayHype(now = Date.now()) {
    const cutoff = now - CONFIG.CHAT_HYPE_WINDOW_MS;
    for (const [playerId, win] of this.hypeWindow.entries()) {
      while (win.length && win[0] < cutoff) win.shift();
      const player = this.store.state.players.find((p) => p.id === playerId);
      if (win.length === 0) {
        if (player) player.chatHype = 0;
        this.hypeWindow.delete(playerId);
      } else if (player) {
        player.chatHype = Number((win.length / (CONFIG.CHAT_HYPE_WINDOW_MS / 1000)).toFixed(2));
      }
    }

    if (now - this._lastUserPruneAt >= USER_PRUNE_INTERVAL_MS || this.userLastMsg.size > USER_LAST_MSG_CAP) {
      this._pruneUserLastMsg(now);
    }
  }

  getStatusSummary() {
    const out = {};
    for (const [playerId, entry] of this.adapters.entries()) {
      out[playerId] = {
        platform: entry.platform,
        channel: entry.channel,
        connected: Boolean(entry.status?.connected),
        info: entry.status?.info || ''
      };
    }
    return out;
  }

  shutdown() {
    for (const entry of this.adapters.values()) entry.adapter.disconnect();
    this.adapters.clear();
    this.swarm.stopAll();
  }
}
