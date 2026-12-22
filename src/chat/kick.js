// Kick live chat adapter over Kick's Pusher WebSocket.
// Accepts either a numeric chatroom ID directly (e.g. "123456") OR a channel slug (resolved via Kick API).
const DEFAULT_PUSHER_KEY = process.env.KICK_PUSHER_KEY || '32cbd69e4b950bf97679';
const DEFAULT_PUSHER_CLUSTER = process.env.KICK_PUSHER_CLUSTER || 'us2';

async function resolveKickChatroomId(input) {
  const clean = String(input || '').trim();
  if (/^\d+$/.test(clean)) return clean;

  const slug = clean.toLowerCase();
  const res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; NetwarCTF/1.0)'
    }
  });
  if (!res.ok) {
    throw new Error(
      `Kick slug lookup returned HTTP ${res.status} — pass numeric chatroom ID directly if Cloudflare blocks slug lookup.`
    );
  }
  const data = await res.json();
  const id = data?.chatroom?.id;
  if (!id) throw new Error(`Could not find chatroom.id for Kick channel "${slug}".`);
  return String(id);
}

export class KickChatAdapter {
  constructor(channelOrId, onMessage, onStatus) {
    this.platform = 'kick';
    this.input = String(channelOrId || '').trim();
    this.chatroomId = null;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.closed = false;
    this.reconnectTimer = null;
  }

  async connect() {
    if (!this.input || this.closed) return;
    try {
      this.chatroomId = await resolveKickChatroomId(this.input);
    } catch (err) {
      if (this.onStatus) this.onStatus({ connected: false, info: err.message });
      return;
    }

    const url = `wss://ws-${DEFAULT_PUSHER_CLUSTER}.pusher.com/app/${DEFAULT_PUSHER_KEY}?protocol=7&client=js&version=8.4.0&flash=false`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            event: 'pusher:subscribe',
            data: { auth: '', channel: `chatrooms.${this.chatroomId}.v2` }
          })
        );
        if (this.onStatus) {
          this.onStatus({ connected: true, info: `Kick chatroom ${this.chatroomId} (${this.input})` });
        }
      });

      ws.addEventListener('message', (ev) => {
        try {
          const pkt = JSON.parse(String(ev.data || '{}'));
          if (pkt.event === 'pusher:ping') {
            ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
            return;
          }
          if (pkt.event === 'App\\Events\\ChatMessageEvent') {
            const payload = typeof pkt.data === 'string' ? JSON.parse(pkt.data) : pkt.data;
            const sender = payload?.sender || {};
            const username = sender.username || 'KickViewer';
            this.onMessage({
              platform: 'kick',
              channel: this.input,
              userId: `kick:${sender.id || username.toLowerCase()}`,
              username,
              text: payload?.content || '',
              timestamp: Date.now()
            });
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('close', () => {
        if (this.onStatus) this.onStatus({ connected: false, info: `Kick chatroom ${this.chatroomId} disconnected` });
        if (!this.closed) {
          this.reconnectTimer = setTimeout(() => this.connect(), 5000);
        }
      });

      ws.addEventListener('error', () => {
        if (this.onStatus) this.onStatus({ connected: false, info: `Kick socket error (${this.input})` });
      });
    } catch (err) {
      if (this.onStatus) this.onStatus({ connected: false, info: err.message });
    }
  }

  disconnect() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
