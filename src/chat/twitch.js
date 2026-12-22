// Anonymous read-only Twitch IRC WebSocket adapter (zero API keys needed).
export class TwitchChatAdapter {
  constructor(channel, onMessage, onStatus) {
    this.platform = 'twitch';
    this.channel = String(channel || '').replace(/^#/, '').trim().toLowerCase();
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.closed = false;
    this.reconnectTimer = null;
  }

  connect() {
    if (!this.channel || this.closed) return;
    try {
      const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      this.ws = ws;

      ws.addEventListener('open', () => {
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
        if (!this.closed) {
          this.reconnectTimer = setTimeout(() => this.connect(), 5000);
        }
      });

      ws.addEventListener('error', () => {
        if (this.onStatus) this.onStatus({ connected: false, info: `Twitch socket error (#${this.channel})` });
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
