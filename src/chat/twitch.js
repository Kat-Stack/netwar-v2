// Anonymous read-only Twitch IRC WebSocket adapter (zero API keys needed).
export const TWITCH_CHANNEL_RE = /^[a-z0-9_]{1,25}$/;
const MAX_RETRIES = 12;

export class TwitchChatAdapter {
  constructor(channel, onMessage, onStatus) {
    this.platform = 'twitch';
    this.channel = String(channel || '').replace(/^#/, '').trim().toLowerCase();
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.closed = false;
    this.reconnectTimer = null;
    this.retryCount = 0;
  }

  _scheduleReconnect() {
    if (this.closed) return;
    if (this.retryCount >= MAX_RETRIES) {
      if (this.onStatus) {
        this.onStatus({ connected: false, info: `Twitch #${this.channel} stopped reconnecting after ${MAX_RETRIES} attempts.` });
      }
      return;
    }
    const delay = Math.min(60_000, 5_000 * Math.pow(2, this.retryCount));
    this.retryCount++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  connect() {
    if (this.closed) return;
    if (!TWITCH_CHANNEL_RE.test(this.channel)) {
      if (this.onStatus) this.onStatus({ connected: false, info: 'Invalid Twitch channel name (use 1-25 letters, digits, underscores).' });
      return;
    }
    try {
      const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.closed) {
          try { ws.close(); } catch {}
          return;
        }
        this.retryCount = 0;
        const anon = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
        ws.send('CAP REQ :twitch.tv/tags');
        ws.send('PASS SCHMOOPIIE');
        ws.send(`NICK ${anon}`);
        ws.send(`JOIN #${this.channel}`);
        if (this.onStatus) this.onStatus({ connected: true, info: `Twitch #${this.channel}` });
      });

      ws.addEventListener('message', (ev) => {
        const raw = String(ev.data || '');
        for (const line of raw.split('\r\n')) {
          if (!line) continue;
          if (line.startsWith('PING')) {
            ws.send(line.replace('PING', 'PONG'));
            continue;
          }
          const match = line.match(/:([^!]+)![^ ]+ PRIVMSG #[^ ]+ :(.*)$/);
          if (match) {
            const username = match[1];
            const text = match[2];
            this.onMessage({
              platform: 'twitch',
              channel: this.channel,
              userId: `twitch:${username.toLowerCase()}`,
              username,
              text,
              timestamp: Date.now()
            });
          }
        }
      });

      ws.addEventListener('close', () => {
        if (this.onStatus) this.onStatus({ connected: false, info: `Disconnected from Twitch #${this.channel}` });
        this._scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.onStatus) this.onStatus({ connected: false, info: `Twitch socket error (#${this.channel})` });
      });
    } catch (err) {
      if (this.onStatus) this.onStatus({ connected: false, info: err.message });
      this._scheduleReconnect();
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
