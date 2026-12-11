const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE_PATH = path.join(DATA_DIR, 'timelapse.jsonl');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function recordSnapshot(state, sparseUint16) {
  if (!sparseUint16 || sparseUint16.length === 0) return;

  const palette = {};
  for (const [id, f] of Object.entries(state.factions)) {
    palette[id] = { name: f.name, color: f.color };
  }

  const streamers = state.players
    .filter(p => p.role === 'streamer' && p.x != null)
    .map(p => ({ handle: p.handle, x: p.x, y: p.y, factionId: p.faction_id }));

  const frame = {
    t: Date.now(),
    palette,
    streamers,
    cells: Array.from(sparseUint16)
  };

  fs.appendFile(FILE_PATH, JSON.stringify(frame) + '\n', (err) => {
    if (err) console.error('Timelapse write error:', err);
  });
}

function readSnapshots() {
  if (!fs.existsSync(FILE_PATH)) return [];
  const raw = fs.readFileSync(FILE_PATH, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function clearSnapshots() {
  if (fs.existsSync(FILE_PATH)) fs.unlinkSync(FILE_PATH);
}

module.exports = { recordSnapshot, readSnapshots, clearSnapshots };
