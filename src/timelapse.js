import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE_PATH = path.join(DATA_DIR, 'timelapse.jsonl');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function recordSnapshot(state, sparseTriples) {
  if (!sparseTriples || sparseTriples.length === 0) return;

  const palette = {};
  for (const [id, f] of Object.entries(state.factions)) {
    palette[id] = { name: f.name, color: f.color };
  }

  const streamers = state.players
    .filter((p) => p.role === 'streamer' && p.x != null)
    .map((p) => ({
      handle: p.handle,
      x: Number(p.x.toFixed(1)),
      y: Number(p.y.toFixed(1)),
      factionId: p.faction_id,
      hasFlag: Boolean(p.hasFlag),
      stolenCount: p.stolenFlags?.length || 0
    }));

  const frame = {
    t: Date.now(),
    palette,
    streamers,
    cells: Array.from(sparseTriples) // [idx, factionId, oozeByte, ...]
  };

  fs.appendFile(FILE_PATH, JSON.stringify(frame) + '\n', (err) => {
    if (err) console.error('Timelapse write error:', err.message);
  });
}

export function readSnapshots() {
  if (!fs.existsSync(FILE_PATH)) return [];
  const raw = fs.readFileSync(FILE_PATH, 'utf8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function clearSnapshots() {
  if (fs.existsSync(FILE_PATH)) fs.unlinkSync(FILE_PATH);
}
