const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const W = 140;
const H = 84;
const SIZE = W * H;

const land = new Uint8Array(SIZE);
const terrain = new Float32Array(SIZE);
const ooze = new Float32Array(SIZE);
const faction = new Uint8Array(SIZE);
const nextOoze = new Float32Array(SIZE);
const nextFaction = new Uint8Array(SIZE);
const packedOoze = new Uint8Array(SIZE);

const CITY_HUBS = [
  { id: 'nyc', name: 'NYC', perk: 'media', desc: '2x Clip Weight', x: 114, y: 29, ownerFactionId: 0 },
  { id: 'la', name: 'LA', perk: 'media', desc: '2x Clip Weight', x: 17, y: 50, ownerFactionId: 0 },
  { id: 'austin', name: 'Austin', perk: 'tech', desc: '-30% Tower Cost', x: 67, y: 63, ownerFactionId: 0 },
  { id: 'denver', name: 'Denver', perk: 'highground', desc: '+2 Tower Radius', x: 43, y: 38, ownerFactionId: 0 },
  { id: 'chicago', name: 'Chicago', perk: 'logistics', desc: '+20% Ooze Output', x: 88, y: 29, ownerFactionId: 0 }
];

const US_POLY = [
  [0.09, 0.14], [0.16, 0.14], [0.35, 0.14], [0.54, 0.15],
  [0.61, 0.21], [0.67, 0.23], [0.73, 0.30], [0.79, 0.24],
  [0.87, 0.16], [0.92, 0.22], [0.87, 0.31], [0.83, 0.38],
  [0.81, 0.48], [0.75, 0.62], [0.79, 0.80], [0.74, 0.82],
  [0.71, 0.70], [0.63, 0.71], [0.54, 0.74], [0.50, 0.87],
  [0.43, 0.78], [0.35, 0.72], [0.22, 0.69], [0.13, 0.64],
  [0.08, 0.49], [0.06, 0.31]
];

function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function ridge(nx, ny, x1, y1, x2, y2, height, width) {
  const dx = x2 - x1, dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = ((nx - x1) * dx + (ny - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  const distSq = (nx - cx) ** 2 + (ny - cy) ** 2;
  return height * Math.exp(-distSq / (2 * width * width));
}

function generateMap() {
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const nx = x / W;
      const ny = y / H;
      if (pointInPoly(nx, ny, US_POLY)) {
        land[i] = 1;
        let h = 1.6;
        h += ridge(nx, ny, 0.24, 0.16, 0.34, 0.62, 13.0, 0.055);
        h += ridge(nx, ny, 0.12, 0.18, 0.15, 0.56, 9.0, 0.03);
        h += ridge(nx, ny, 0.83, 0.27, 0.68, 0.57, 6.0, 0.035);
        h += Math.sin(x * 0.25) * Math.cos(y * 0.25) * 0.45;
        terrain[i] = Math.max(1.0, h);
      } else {
        land[i] = 0;
        terrain[i] = 0;
      }
    }
  }
}

function loadRealDEM() {
  const demPath = path.join(__dirname, '..', 'assets', 'us_dem.png');
  if (!fs.existsSync(demPath)) {
    console.log('No assets/us_dem.png found — using procedural US terrain.');
    generateMap();
    return;
  }
  const data = fs.readFileSync(demPath);
  const png = PNG.sync.read(data);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const px = Math.min(png.width - 1, Math.floor((x / W) * png.width));
      const py = Math.min(png.height - 1, Math.floor((y / H) * png.height));
      const idx = (py * png.width + px) * 4;
      const r = png.data[idx];
      const a = png.data[idx + 3];
      if (a < 20 || r < 8) {
        land[i] = 0;
        terrain[i] = 0;
      } else {
        land[i] = 1;
        terrain[i] = 1.0 + ((r - 8) / 247) * 15.0;
      }
    }
  }
  console.log(`Loaded real US DEM from assets/us_dem.png (${png.width}x${png.height})`);
}

loadRealDEM();

function hasPerk(factionId, perkType) {
  return CITY_HUBS.some(h => h.ownerFactionId === factionId && h.perk === perkType);
}

function addOoze(idx, fac, amt) {
  if (amt <= 0) return;
  if (nextFaction[idx] === fac || nextOoze[idx] <= 0.0001) {
    nextFaction[idx] = fac;
    nextOoze[idx] += amt;
  } else {
    if (amt > nextOoze[idx]) {
      nextOoze[idx] = amt - nextOoze[idx];
      nextFaction[idx] = fac;
    } else {
      nextOoze[idx] -= amt;
      if (nextOoze[idx] <= 0.0001) {
        nextOoze[idx] = 0;
        nextFaction[idx] = 0;
      }
    }
  }
}

function stepSimulation(state, multipliers) {
  // 1. Update City Hub ownership
  for (const hub of CITY_HUBS) {
    const idx = hub.y * W + hub.x;
    hub.ownerFactionId = ooze[idx] > 0.4 ? faction[idx] : 0;
  }

  // 2. Streamers = Mobile Emitter Nodes
  for (const p of state.players) {
    if (p.role !== 'streamer' || p.x == null || p.y == null) continue;
    const idx = p.y * W + p.x;
    if (!land[idx]) continue;

    const nooMult = multipliers[p.faction_id] || 1.0;
    const logisticsMult = hasPerk(p.faction_id, 'logistics') ? 1.2 : 1.0;
    const output = 3.2 * nooMult * logisticsMult;

    if (faction[idx] === p.faction_id || ooze[idx] <= 0.01) {
      faction[idx] = p.faction_id;
      ooze[idx] = Math.min(25, ooze[idx] + output);
    } else {
      ooze[idx] = Math.max(0, ooze[idx] - output);
      if (ooze[idx] === 0) faction[idx] = p.faction_id;
    }
  }

  // 3. Structures (including Capturable Mesh Nodes)
  for (const s of state.structures) {
    const rangeBonus = hasPerk(s.factionId, 'highground') ? 2 : 0;

    if (s.type === 'mesh_node') {
      // Sample 5x5 neighborhood — flips to whichever faction has the most ooze around it
      const totals = {};
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = s.x + dx, ny = s.y + dy;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          const nIdx = ny * W + nx;
          if (faction[nIdx] > 0 && ooze[nIdx] > 0.1) {
            totals[faction[nIdx]] = (totals[faction[nIdx]] || 0) + ooze[nIdx];
          }
        }
      }
      let dominantFac = s.factionId;
      let maxAmt = 0;
      for (const [fId, amt] of Object.entries(totals)) {
        if (amt > maxAmt) {
          maxAmt = amt;
          dominantFac = Number(fId);
        }
      }
      s.factionId = dominantFac;

      // Emit boost ooze for the controlling faction
      const idx = s.y * W + s.x;
      if (land[idx] && dominantFac > 0) {
        if (faction[idx] === dominantFac || ooze[idx] <= 0.01) {
          faction[idx] = dominantFac;
          ooze[idx] = Math.min(25, ooze[idx] + 2.4);
        }
      }
    } else if (s.type === 'nullifier') {
      const R = 7 + rangeBonus;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const nx = s.x + dx, ny = s.y + dy;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          const nIdx = ny * W + nx;
          if (faction[nIdx] !== 0 && faction[nIdx] !== s.factionId) {
            ooze[nIdx] = Math.max(0, ooze[nIdx] - 0.9);
            if (ooze[nIdx] === 0) faction[nIdx] = 0;
          }
        }
      }
    } else if (s.type === 'sprayer') {
      const idx = s.y * W + s.x;
      if (faction[idx] === s.factionId || ooze[idx] <= 0.01) {
        faction[idx] = s.factionId;
        ooze[idx] = Math.min(25, ooze[idx] + 1.8);
      }
    } else if (s.type === 'shield') {
      const R = 5 + rangeBonus;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const nx = s.x + dx, ny = s.y + dy;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          const nIdx = ny * W + nx;
          if (faction[nIdx] !== 0 && faction[nIdx] !== s.factionId) {
            ooze[nIdx] = Math.max(0, ooze[nIdx] - 2.2);
            if (ooze[nIdx] === 0) faction[nIdx] = 0;
          }
        }
      }
    }
  }

  // 4. Cellular Automata Fluid Flow
  nextOoze.set(ooze);
  nextFaction.set(faction);

  const FLOW_RATE = 0.2;
  const COMBAT_PUSH = 0.12;

  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const amt = ooze[i];
      if (amt < 0.02) continue;

      const fac = faction[i];
      const totalH = terrain[i] + amt;
      const neighbors = [i - 1, i + 1, i - W, i + W];

      for (let k = 0; k < 4; k++) {
        const n = neighbors[k];
        if (!land[n]) {
          nextOoze[i] = Math.max(0, nextOoze[i] - amt * 0.03);
          continue;
        }
        const nFac = faction[n];
        const nTotalH = terrain[n] + ooze[n];
        let flow = 0;

        if (nFac === 0 || nFac === fac) {
          if (totalH > nTotalH) {
            flow = Math.min(amt * 0.22, (totalH - nTotalH) * FLOW_RATE);
          }
        } else {
          const pressure = Math.max(0, totalH - nTotalH) * FLOW_RATE;
          flow = Math.min(amt * 0.22, pressure + Math.min(amt, COMBAT_PUSH));
        }

        if (flow > 0.001) {
          nextOoze[i] = Math.max(0, nextOoze[i] - flow);
          addOoze(n, fac, flow);
        }
      }
    }
  }

  for (let i = 0; i < SIZE; i++) {
    if (nextOoze[i] < 0.005) {
      ooze[i] = 0;
      faction[i] = 0;
    } else {
      ooze[i] = Math.min(25, nextOoze[i]);
      faction[i] = nextFaction[i];
    }
  }
}

function getPackedOoze() {
  for (let i = 0; i < SIZE; i++) {
    packedOoze[i] = Math.min(255, Math.round((ooze[i] / 25) * 255));
  }
  return packedOoze;
}

// Packs only non-zero cells as pairs of uint16: [cellIndex, (factionId << 8) | oozeByte]
function getSparseCells() {
  const out = [];
  for (let i = 0; i < SIZE; i++) {
    if (ooze[i] > 0.08 && faction[i] > 0) {
      const oozeByte = Math.min(255, Math.round((ooze[i] / 25) * 255));
      out.push(i, (faction[i] << 8) | oozeByte);
    }
  }
  return new Uint16Array(out);
}


function applySurge(x, y, factionId, radius = 4, amount = 10) {
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > radius * radius) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 1 || nx >= W - 1 || ny < 1 || ny >= H - 1) continue;
      const idx = ny * W + nx;
      if (land[idx]) {
        faction[idx] = factionId;
        ooze[idx] = Math.min(25, ooze[idx] + amount);
      }
    }
  }
}

function applyBlast(x, y, radius = 6, power = 500) {
  const oozeDmg = Math.min(25, power / 20); // Scales 50..50000 onto the 0..25 ooze grid
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > radius * radius) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 1 || nx >= W - 1 || ny < 1 || ny >= H - 1) continue;
      const idx = ny * W + nx;
      ooze[idx] = Math.max(0, ooze[idx] - oozeDmg);
      if (ooze[idx] === 0) faction[idx] = 0;
    }
  }
}

function convertFactionOoze(oldFactionId, newFactionId) {
  for (let i = 0; i < SIZE; i++) {
    if (faction[i] === oldFactionId) faction[i] = newFactionId;
  }
}

function clearMap() {
  ooze.fill(0);
  faction.fill(0);
  nextOoze.fill(0);
  nextFaction.fill(0);
  for (const hub of CITY_HUBS) hub.ownerFactionId = 0;
}


module.exports = {
  W, H, land, terrain, faction, CITY_HUBS,
  hasPerk, stepSimulation, getPackedOoze, getSparseCells,
  applySurge, applyBlast, convertFactionOoze, clearMap
};

