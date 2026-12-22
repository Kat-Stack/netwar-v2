import { CONFIG } from '../config.js';
import { TwitchChatAdapter } from './twitch.js';
import { KickChatAdapter } from './kick.js';
import { MockChatSwarm } from './mock.js';

/**
 * Unified multi-platform Chat -> Goo/Clash Fuel manager.
 * Supported direct adapters right now: Kick, Twitch, Built-in Swarm.
 * Any additional platform (YouTube, TikTok, Facebook, Instagram, Trovo, etc.) can either
 * implement the same adapter interface OR push normalized messages to POST /api/chat-ingest.
 */
export class ChatFuelManager {
  constructor({ store, sim, combat, onPulse }) {
    this.store = store;
    this.sim = sim;
    this.combat = combat;
    this.onPulse = onPulse;

    this.adapters = new Map(); // playerId -> { adapter, platform, channel, status }
    this.userLastMsg = new Map(); // `${playerId}:${userId}` -> timestamp
    this.hypeWindow = new Map(); // playerId -> number[] timestamps
    this.swarm = new MockChatSwarm((playerId, msg) => this.ingestMessage(playerId, msg));
  }

  connectChannel(playerId, platform, channel, onStatus) {
    this.disconnectChannel(playerId);
    const plat = String(platform || '').toLowerCase();
    const cleanChan = String(channel || '').trim();
    if (!cleanChan) return { ok: false, reason: 'Channel name or ID required.' };

    const handleMsg = (msg) => this.ingestMessage(playerId, msg);
    const handleStatus = (st) => {
      const entry = this.adapters.get(playerId);
      if (entry) entry.status = st;
      if (onStatus) onStatus(st);
    };

    let adapter = null;
    if (plat === 'twitch') {
      adapter = new TwitchChatAdapter(cleanChan, handleMsg, handleStatus);
    } else if (plat === 'kick') {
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

  /**
   * Core Chat -> Battlefield fuel function.
   * Every qualifying viewer comment adds a small goo burst on their streamer's node
   * AND nudges any live Proximity Clash bar!
   */
  ingestMessage(playerId, { platform = 'web', userId, username = 'Viewer', text = '', timestamp = Date.now() }) {
    const player = this.store.state.players.find((p) => p.id === playerId);
    if (!player || player.role !== 'streamer') return { accepted: false, reason: 'Target is not an active streamer.' };

    // Anti-spam per-user cooldown so real crowds beat single-account spam bots
    const dedupeKey = `${playerId}:${userId || username.toLowerCase()}`;
    const prev = this.userLastMsg.get(dedupeKey) || 0;
    if (timestamp - prev < CONFIG.CHAT_USER_COOLDOWN_MS) {
      return { accepted: false, reason: 'user_cooldown' };
    }
    this.userLastMsg.set(dedupeKey, timestamp);

    // Track rolling chat hype rate
    let win = this.hypeWindow.get(playerId);
    if (!win) {
      win = [];
      this.hypeWindow.set(playerId, win);
    }
    win.push(timestamp);
    const cutoff = timestamp - CONFIG.CHAT_HYPE_WINDOW_MS;
    while (win.length && win[0] < cutoff) win.shift();
    player.chatHype = Number((win.length / (CONFIG.CHAT_HYPE_WINDOW_MS / 1000)).toFixed(2));

    // Apply micro-ooze boost at the streamer's node (amplified by Hype City Hubs like NYC/LA/São Paulo)
    const hubMult = this.sim.hasPerk(player.faction_id, 'hype') ? 1.25 : 1.0;
    const pulseAmt = CONFIG.CHAT_GOO_PULSE * hubMult;

    if (player.x != null && player.y != null) {
      this.sim.applySurge(player.x, player.y, player.faction_id, 2, pulseAmt);
    }

    // Nudge active Live Clash if streamer is in combat!
    const clashNudge = CONFIG.CHAT_CLASH_NUDGE * hubMult;
    const pushedClash = this.combat.nudgeClashForPlayer(player.id, clashNudge, false);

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

  decayHype(now = Date.now()) {
    const cutoff = now - CONFIG.CHAT_HYPE_WINDOW_MS;
    for (const [playerId, win] of this.hypeWindow.entries()) {
      while (win.length && win[0] < cutoff) win.shift();
      const player = this.store.state.players.find((p) => p.id === playerId);
      if (player) {
        player.chatHype = Number((win.length / (CONFIG.CHAT_HYPE_WINDOW_MS / 1000)).toFixed(2));
      }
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
