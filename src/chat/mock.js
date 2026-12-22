// Built-in Chat Swarm simulator so you can stress-test live viewer goo & Clash battles locally.
const SAMPLE_LINES = [
  'PUSH THE GOO!!',
  'STEAL THEIR FLAG',
  'HOLD THE SAFEZONE',
  'W STREAM',
  'LINK UP WITH THE SQUAD',
  'DROP A SHIELD MODS',
  'CLASH TIME LETS GOOO',
  'VAMOS!!',
  'DEFEND THE NODE'
];

export class MockChatSwarm {
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.timers = new Map(); // playerId -> intervalId
  }

  start(playerId, handle, messagesPerSec = 4) {
    this.stop(playerId);
    const intervalMs = Math.max(120, Math.round(1000 / Math.max(0.5, messagesPerSec)));
    const id = setInterval(() => {
      const viewerNum = Math.floor(1 + Math.random() * 60);
      const text = SAMPLE_LINES[Math.floor(Math.random() * SAMPLE_LINES.length)];
      this.onMessage(playerId, {
        platform: 'swarm',
        channel: handle,
        userId: `swarm:viewer_${viewerNum}`,
        username: `Chatter_${viewerNum}`,
        text,
        timestamp: Date.now()
      });
    }, intervalMs);
    this.timers.set(playerId, id);
  }

  stop(playerId) {
    const id = this.timers.get(playerId);
    if (id) {
      clearInterval(id);
      this.timers.delete(playerId);
    }
  }

  stopAll() {
    for (const id of this.timers.values()) clearInterval(id);
    this.timers.clear();
  }

  isRunning(playerId) {
    return this.timers.has(playerId);
  }
}
