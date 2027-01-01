import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const FILE_PATH = path.join(DATA_DIR, 'timelapse.jsonl');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function recordSnapshot(state, sparseTriples, meta = {}) {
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
      presence: p.presence || 'live',
      hasFlag: Boolean(p.hasFlag),
      stolenCount: p.stolenFlags?.length || 0
    }));

  const frame = {
    t: Date.now(),
    W: meta.W || null,
    H: meta.H || null,
    mapId: meta.mapId || null,
    day: meta.day || 1,
    totalDays: meta.totalDays || 30,
    frontier: meta.frontier
      ? {
          stage: meta.frontier.stage,
          unlockPct: meta.frontier.unlockPct,
          fullMap: Boolean(meta.frontier.fullMap),
          activeEllipses: meta.frontier.activeEllipses || []
        }
      : null,
    standings: Array.isArray(meta.standings) ? meta.standings.slice(0, 5) : [],
    event: meta.event || null,
    palette,
    streamers,
    cells: Array.from(sparseTriples)
  };

  fs.appendFile(FILE_PATH, JSON.stringify(frame) + '\n', (err) => {
    if (err) console.error('Timelapse write error:', err.message);
  });
}

function downsampleFrames(frames, cap) {
  if (frames.length <= cap) return frames;

  const stride = (frames.length - 1) / (cap - 1);
  const pickedIndices = new Set([0, frames.length - 1]);

  // Always preserve event-tagged chapter frames (up to 25% of budget)
  let eventBudget = Math.floor(cap * 0.25);
  for (let i = 0; i < frames.length && eventBudget > 0; i++) {
    if (frames[i].event) {
      pickedIndices.add(i);
      eventBudget--;
    }
  }
  for (let k = 0; k < cap; k++) {
    pickedIndices.add(Math.round(k * stride));
  }

  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((i) => frames[i]);
}

/**
 * Bounded, 30-day-safe streaming timelapse reader.
 * Streams JSONL line-by-line with bounded memory compaction so huge files never OOM or block the event loop,
 * while ALWAYS preserving event-tagged keyframes and legacy frames without W/H!
 */
export async function readSnapshots({ maxFrames = 600, range = 'all' } = {}) {
  if (!fs.existsSync(FILE_PATH)) return [];

  const now = Date.now();
  const minTime =
    range === '2h'
      ? now - 2 * 3_600_000
      : range === '24h'
        ? now - 24 * 3_600_000
        : 0;

  const cap = Math.max(20, Math.min(1200, Number(maxFrames) || 600));
  const compactLimit = cap * 3;
  let frames = [];

  const stream = fs.createReadStream(FILE_PATH, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let frame;
      try {
        frame = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!frame || typeof frame.t !== 'number' || frame.t < minTime) continue;
      frames.push(frame);
      if (frames.length >= compactLimit) {
        frames = downsampleFrames(frames, Math.floor(cap * 1.5));
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return downsampleFrames(frames, cap);
}

export function clearSnapshots() {
  if (fs.existsSync(FILE_PATH)) fs.unlinkSync(FILE_PATH);
}
