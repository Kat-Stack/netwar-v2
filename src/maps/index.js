import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { feature } from 'topojson-client';
import { US_MAP } from './us.js';
import { AMERICAS_MAP } from './americas.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PRESETS = {
  us: US_MAP,
  americas: AMERICAS_MAP
};

const MAP_CACHE = new Map();
let LAND_POLYGONS = null;

// Web Mercator projection helpers — ensures exact pixel alignment with MapLibre GL JS!
export function latToMercY(lat) {
  const clamped = Math.max(-85, Math.min(85, lat));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

export function mercYToLat(my) {
  return ((2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180) / Math.PI;
}

function getNaturalEarthLandPolygons() {
  if (LAND_POLYGONS) return LAND_POLYGONS;
  const atlasPath = require.resolve('world-atlas/land-50m.json');
  const topo = JSON.parse(fs.readFileSync(atlasPath, 'utf8'));
  const landGeo = feature(topo, topo.objects.land);

  const polys = [];
  const collect = (geom) => {
    if (!geom) return;
    if (geom.type === 'Feature') return collect(geom.geometry);
    if (geom.type === 'FeatureCollection') return geom.features.forEach(collect);
    if (geom.type === 'GeometryCollection') return geom.geometries.forEach(collect);
    if (geom.type === 'Polygon') {
      polys.push(indexPolygon(geom.coordinates));
    } else if (geom.type === 'MultiPolygon') {
      for (const coords of geom.coordinates) polys.push(indexPolygon(coords));
    }
  };
  collect(landGeo);
  LAND_POLYGONS = polys;
  return polys;
}

function indexPolygon(rings) {
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const outer = rings[0];
  for (let i = 0; i < outer.length; i++) {
    const [lng, lat] = outer[i];
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { rings, minLng, maxLng, minLat, maxLat };
}

function rasterizeLandScanline(W, H, bounds, minMercY, maxMercY, polygons, land) {
  const lngSpan = bounds.maxLng - bounds.minLng;
  const mercSpan = maxMercY - minMercY;

  for (let y = 0; y < H; y++) {
    const my = maxMercY - ((y + 0.5) / H) * mercSpan;
    const lat = mercYToLat(my);
    const xs = [];

    for (let pIdx = 0; pIdx < polygons.length; pIdx++) {
      const poly = polygons[pIdx];
      if (lat < poly.minLat || lat > poly.maxLat) continue;
      const rings = poly.rings;
      for (let rIdx = 0; rIdx < rings.length; rIdx++) {
        const ring = rings[rIdx];
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const yi = ring[i][1];
          const yj = ring[j][1];
          if ((yi > lat) !== (yj > lat)) {
            const xi = ring[i][0];
            const xj = ring[j][0];
            const xCross = ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
            xs.push(xCross);
          }
        }
      }
    }

    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);

    const rowOffset = y * W;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const lngStart = xs[k];
      const lngEnd = xs[k + 1];
      if (lngEnd < bounds.minLng || lngStart > bounds.maxLng) continue;

      const x0 = Math.max(0, Math.ceil(((lngStart - bounds.minLng) / lngSpan) * W - 0.5));
      const x1 = Math.min(W - 1, Math.floor(((lngEnd - bounds.minLng) / lngSpan) * W - 0.5));
      for (let x = x0; x <= x1; x++) {
        land[rowOffset + x] = 1;
      }
    }
  }
}

function ridgeHeight(lng, lat, { lat1, lng1, lat2, lng2, height, widthDeg }) {
  const dx = lng2 - lng1;
  const dy = lat2 - lat1;
  const lenSq = dx * dx + dy * dy || 1e-6;
  const t = Math.max(0, Math.min(1, ((lng - lng1) * dx + (lat - lat1) * dy) / lenSq));
  const cx = lng1 + t * dx;
  const cy = lat1 + t * dy;
  const distSq = (lng - cx) ** 2 + (lat - cy) ** 2;
  return height * Math.exp(-distSq / (2 * widthDeg * widthDeg));
}

function snapToNearestLand(x, y, W, H, land) {
  const cx = Math.max(1, Math.min(W - 2, Math.round(x)));
  const cy = Math.max(1, Math.min(H - 2, Math.round(y)));
  if (land[cy * W + cx]) return { x: cx, y: cy };
  for (let r = 1; r < Math.max(W, H); r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 1 || nx >= W - 1 || ny < 1 || ny >= H - 1) continue;
        if (land[ny * W + nx]) return { x: nx, y: ny };
      }
    }
  }
  return { x: Math.floor(W / 2), y: Math.floor(H / 2) };
}

export function listMapPresets() {
  return Object.values(PRESETS).map((m) => ({
    id: m.id,
    name: m.name,
    W: m.W,
    H: m.H
  }));
}

export function buildMap(presetId = 'americas') {
  const preset = PRESETS[presetId] || PRESETS.americas;
  if (MAP_CACHE.has(preset.id)) {
    const cached = MAP_CACHE.get(preset.id);
    // Return fresh hub ownership array while reusing immutable terrain/land buffers
    return {
      ...cached,
      hubs: cached.hubs.map((h) => ({ ...h, ownerFactionId: 0 }))
    };
  }

  const { W, H, bounds, defaultView } = preset;
  const SIZE = W * H;
  const minMercY = latToMercY(bounds.minLat);
  const maxMercY = latToMercY(bounds.maxLat);

  const land = new Uint8Array(SIZE);
  const terrain = new Float32Array(SIZE);

  function gridToLngLat(gx, gy) {
    const lng = bounds.minLng + ((gx + 0.5) / W) * (bounds.maxLng - bounds.minLng);
    const my = maxMercY - ((gy + 0.5) / H) * (maxMercY - minMercY);
    const lat = mercYToLat(my);
    return { lng, lat };
  }

  // Optional custom DEM PNG at assets/<presetId>_dem.png
  const demPath = path.join(__dirname, '..', '..', 'assets', `${preset.id}_dem.png`);
  let loadedDEM = false;

  if (fs.existsSync(demPath)) {
    try {
      const png = PNG.sync.read(fs.readFileSync(demPath));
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
            terrain[i] = 1.0 + ((r - 8) / 247) * 14.0;
          }
        }
      }
      loadedDEM = true;
    } catch (err) {
      console.warn(`Failed to load DEM ${demPath}, falling back to Natural Earth:`, err.message);
    }
  }

  if (!loadedDEM) {
    const allPolys = getNaturalEarthLandPolygons();
    // Filter polygons overlapping this map's bounding box for fast rasterization
    const relevantPolys = allPolys.filter(
      (p) =>
        p.maxLng >= bounds.minLng &&
        p.minLng <= bounds.maxLng &&
        p.maxLat >= bounds.minLat &&
        p.minLat <= bounds.maxLat
    );

    rasterizeLandScanline(W, H, bounds, minMercY, maxMercY, relevantPolys, land);

    for (let y = 0; y < H; y++) {
      const my = maxMercY - ((y + 0.5) / H) * (maxMercY - minMercY);
      const lat = mercYToLat(my);
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (land[i]) {
          const lng = bounds.minLng + ((x + 0.5) / W) * (bounds.maxLng - bounds.minLng);
          let h = 1.6;
          for (const r of preset.ridges) {
            h += ridgeHeight(lng, lat, r);
          }
          h += Math.sin(x * 0.22) * Math.cos(y * 0.22) * 0.35;
          terrain[i] = Math.max(1.0, h);
        } else {
          terrain[i] = 0;
        }
      }
    }
  }

  function latLngToGrid(lat, lng, fuzzCells = 1) {
    const nx = (lng - bounds.minLng) / (bounds.maxLng - bounds.minLng);
    const my = latToMercY(lat);
    const ny = (maxMercY - my) / (maxMercY - minMercY);
    const inBounds = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;

    let gx = Math.max(1, Math.min(W - 2, Math.floor(nx * W)));
    let gy = Math.max(1, Math.min(H - 2, Math.floor(ny * H)));
    if (fuzzCells > 1) {
      gx = Math.max(1, Math.min(W - 2, Math.round(gx / fuzzCells) * fuzzCells));
      gy = Math.max(1, Math.min(H - 2, Math.round(gy / fuzzCells) * fuzzCells));
    }
    const snapped = snapToNearestLand(gx, gy, W, H, land);
    return { ...snapped, inBounds };
  }

  // Project each real-world City Hub onto exact grid cell & keep its true lat/lng
  const hubs = preset.hubs.map((h) => {
    const pos = latLngToGrid(h.lat, h.lng, 1);
    return {
      ...h,
      x: pos.x,
      y: pos.y,
      ownerFactionId: 0
    };
  });

  let totalLandCells = 0;
  for (let i = 0; i < SIZE; i++) if (land[i]) totalLandCells++;

  const built = {
    id: preset.id,
    name: preset.name,
    W,
    H,
    SIZE,
    bounds,
    defaultView,
    land,
    terrain,
    hubs,
    totalLandCells: Math.max(1, totalLandCells),
    latLngToGrid,
    gridToLngLat,
    snapToNearestLand: (x, y) => snapToNearestLand(x, y, W, H, land)
  };

  MAP_CACHE.set(preset.id, built);
  return {
    ...built,
    hubs: built.hubs.map((h) => ({ ...h, ownerFactionId: 0 }))
  };
}
