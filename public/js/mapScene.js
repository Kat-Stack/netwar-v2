/* global maplibregl */

import { escapeHtml, safeColor } from './escape.js';

const DARK_STYLE_URL = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const SATELLITE_TILES = [
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
];

// Normalized height tiers (0..5) for 1D run-length merged 3D ooze volume
const OOZE_TIER_H = [0.14, 0.30, 0.48, 0.68, 0.90, 1.15];
const OOZE_3D_THROTTLE_MS = 1200;

const LAYER_IDS_3D = [
  'ooze-3d-layer',
  'walls-3d-layer',
  'towers-3d-layer',
  'domes-3d-layer',
  'crates-3d-layer',
  'crates-beam-layer',
  'streamers-3d-layer',
  'streamers-3d-resting-layer',
  'buildings-3d'
];

// MapLibre GL requires ['zoom'] to be the input of a top-level interpolate/step expression.
// Multiplying ['coalesce', ['get', prop], 0] inside each stop produces a null-safe value
// while staying 100% compliant with MapLibre GL 5.1 style validation.
function makeZoomHeightExpr(prop = 'h') {
  return [
    'interpolate',
    ['exponential', 0.5],
    ['zoom'],
    2, ['*', ['coalesce', ['get', prop], 0], 150000],
    5, ['*', ['coalesce', ['get', prop], 0], 26000],
    8, ['*', ['coalesce', ['get', prop], 0], 4600],
    11, ['*', ['coalesce', ['get', prop], 0], 950],
    14, ['*', ['coalesce', ['get', prop], 0], 180]
  ];
}

function makeZoomBaseExpr(prop = 'hBase') {
  return [
    'interpolate',
    ['exponential', 0.5],
    ['zoom'],
    2, ['*', ['coalesce', ['get', prop], 0], 150000],
    5, ['*', ['coalesce', ['get', prop], 0], 26000],
    8, ['*', ['coalesce', ['get', prop], 0], 4600],
    11, ['*', ['coalesce', ['get', prop], 0], 950],
    14, ['*', ['coalesce', ['get', prop], 0], 180]
  ];
}

function latToMercY(lat) {
  const clamped = Math.max(-85, Math.min(85, lat));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

function mercYToLat(my) {
  return ((2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180) / Math.PI;
}

function colorToRgb(colorStr) {
  const ctx = colorToRgb._ctx;
  ctx.fillStyle = '#ffffff';
  ctx.fillStyle = colorStr || '#ffffff';
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2]];
}
colorToRgb._canvas = document.createElement('canvas');
colorToRgb._canvas.width = 1;
colorToRgb._canvas.height = 1;
colorToRgb._ctx = colorToRgb._canvas.getContext('2d', { willReadFrequently: true });

function emptyFC() {
  return { type: 'FeatureCollection', features: [] };
}

function signedRingArea(ring) {
  let area = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return area * 0.5;
}

function convexHull2D(points) {
  if (points.length <= 3) return points.slice();
  const pts = points.slice().sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

export class NetwarMapScene {
  constructor(containerId, onMapClick) {
    this.containerId = containerId;
    this.onMapClick = onMapClick;

    this.W = 200;
    this.H = 260;
    this.bounds = { minLat: -56, maxLat: 62, minLng: -136, maxLng: -33 };
    this.minMercY = latToMercY(this.bounds.minLat);
    this.maxMercY = latToMercY(this.bounds.maxLat);
    this.totalLandCells = 1;
    this.playableLandCells = 1;
    this.defaultView = null;

    this.lngLUT = new Float64Array(this.W + 1);
    this.latLUT = new Float64Array(this.H + 1);
    this._rebuildGridLUTs();

    this.factionRgb = {};
    this.factionColors = {};
    this.ready = false;
    this.terrain3D = true;
    this.satelliteOn = true;

    this.activePulses = [];
    this.activeEffects = [];
    this._animFrameId = null;
    this._pulsesDirty = false;
    this._effectsDirty = false;

    this._lastOoze3DAt = 0;
    this._lastPackedOoze = null;
    this._lastFacArr = null;

    this.wallPreviewStart = null;
    this.wallPreviewStartCoords = null;
    this._frontierRingLngLat = null;
    this._frontierCentroidGrid = null;

    this.lastRenderState = {};
    this.pendingView = null;
    this.activePopup = null;

    // Dual-perspective camera: Satellite Overview (spectators/mods) vs First-Person Ground View (players)
    this.cameraMode = 'birdseye';
    this.groundLocked = false;
    this.povTargetId = null;
    this.povBearing = 0;
    this.povUserLookUntil = 0;
    this._userInteracting = false;
    this._groundTransitionUntil = 0;
    this._oozePauseRaf = null;
    this._lastPovPos = null;
    this.onCameraUpdate = null;
    this.onRideAlong = null;

    // Offscreen canvas for high-speed 3D-shaded Creeper World ooze painting
    this.oozeCanvas = document.createElement('canvas');
    this.oozeCanvas.width = this.W;
    this.oozeCanvas.height = this.H;
    this.oozeCtx = this.oozeCanvas.getContext('2d');
    this.oozeImageData = this.oozeCtx.createImageData(this.W, this.H);

    this.map = new maplibregl.Map({
      container: containerId,
      style: DARK_STYLE_URL,
      center: [-79, 12],
      zoom: 2.35,
      pitch: 56,
      bearing: -10,
      maxPitch: 84,
      antialias: true
    });

    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

    const onStyleReady = () => {
      if (this.ready) return;
      try {
        this._initGameLayers();
        this.ready = true;
        this._flushPendingState();

        if (this.pendingView) {
          this.map.jumpTo({
            center: this.pendingView.center,
            zoom: this.pendingView.zoom,
            pitch: this.terrain3D ? this.pendingView.pitch : 0,
            bearing: this.pendingView.bearing || 0
          });
          this.pendingView = null;
        }
      } catch (err) {
        console.error('[NetwarMap] _initGameLayers failed:', err);
      }
    };

    this.map.on('style.load', onStyleReady);
    this.map.on('load', onStyleReady);

    this.map.on('error', (ev) => {
      console.error('[NetwarMap] MapLibre error:', ev?.error?.message || ev?.error || ev);
    });

    // Track manual look-around / user camera gestures in First-Person Ground View & keep Compass/Radar synced at 60fps
    const onUserInteractStart = (e) => {
      if (e && e.originalEvent) {
        this._userInteracting = true;
      }
    };
    const onUserInteractEnd = () => {
      this._userInteracting = false;
    };

    this.map.on('dragstart', onUserInteractStart);
    this.map.on('dragend', onUserInteractEnd);
    this.map.on('pitchstart', onUserInteractStart);
    this.map.on('pitchend', onUserInteractEnd);
    this.map.on('zoomstart', onUserInteractStart);
    this.map.on('zoomend', onUserInteractEnd);

    this.map.on('rotatestart', (e) => {
      if (e && e.originalEvent) {
        this._userInteracting = true;
        if (this.cameraMode === 'ground') {
          this.povUserLookUntil = Date.now() + 3500;
        }
      }
    });
    this.map.on('rotate', (e) => {
      if (this.cameraMode === 'ground') {
        if (e && e.originalEvent) {
          this.povUserLookUntil = Date.now() + 3500;
        }
        this.povBearing = this.map.getBearing();
        this._refreshPovCone();
        this._notifyCamera();
      }
    });
    this.map.on('rotateend', (e) => {
      this._userInteracting = false;
      if (this.cameraMode === 'ground' && e && e.originalEvent) {
        this.povUserLookUntil = Date.now() + 3500;
      }
    });
    this.map.on('move', () => {
      if (this.cameraMode === 'ground') {
        this._notifyCamera();
      }
    });

    this.map.on('click', (e) => {
      if (this.ready && !this.wallPreviewStart) {
        // 1. Streamers (2D markers + 3D spires/pedestals)
        const streamerLayers = this._existingLayers([
          'streamers-core',
          'streamers-halo',
          'streamers-3d-layer',
          'streamers-3d-resting-layer'
        ]);
        if (streamerLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: streamerLayers });
          if (hits.length > 0) {
            const pId = hits[0].properties?.id;
            const streamer = (this.lastRenderState.streamers || []).find((s) => String(s.id) === String(pId));
            if (streamer) {
              const coords = this.gridToLngLat(streamer.x, streamer.y);
              this._openStreamerPopup(streamer, coords);
              return;
            }
          }
        }

        // 2. Live Clashes
        const clashLayers = this._existingLayers(['clashes-ring']);
        if (clashLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: clashLayers });
          if (hits.length > 0) {
            const cId = hits[0].properties?.id;
            const clash = (this.lastRenderState.clashes || []).find((c) => String(c.id) === String(cId));
            if (clash) {
              const coords = hits[0].geometry?.type === 'Point' ? hits[0].geometry.coordinates : [e.lngLat.lng, e.lngLat.lat];
              this._openClashPopup(clash, coords);
              return;
            }
          }
        }

        // 3. Supply Crates (3D pillar, sky beacon, 2D ring)
        const crateLayers = this._existingLayers(['crates-3d-layer', 'crates-ring', 'crates-beam-layer']);
        if (crateLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: crateLayers });
          if (hits.length > 0) {
            const crId = hits[0].properties?.id;
            const crate = (this.lastRenderState.crates || []).find((c) => String(c.id) === String(crId));
            if (crate) {
              this._openCratePopup(crate, this.gridToLngLat(crate.x, crate.y));
              return;
            }
          }
        }

        // 4. City Hubs
        const hubLayers = this._existingLayers(['hubs-ring']);
        if (hubLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: hubLayers });
          if (hits.length > 0) {
            const hId = hits[0].properties?.id;
            const hub = (this.lastRenderState.hubs || []).find((h) => String(h.id) === String(hId));
            if (hub) {
              const coords =
                Number.isFinite(hub.lng) && Number.isFinite(hub.lat)
                  ? [hub.lng, hub.lat]
                  : this.gridToLngLat(hub.x, hub.y);
              this._openHubPopup(hub, coords);
              return;
            }
          }
        }

        // 5. Structures (Walls, Turrets, Beacons, Shield Domes, Mesh Nodes)
        const structLayers = this._existingLayers(['towers-3d-layer', 'structures-dot', 'walls-3d-layer']);
        if (structLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: structLayers });
          if (hits.length > 0) {
            const sKey = hits[0].properties?.structKey;
            const struct = (this.lastRenderState.structures || []).find(
              (s) => this._structureKey(s) === String(sKey)
            );
            if (struct) {
              const cx = struct.type === 'wall' && struct.x2 != null ? (struct.x + struct.x2) * 0.5 : struct.x;
              const cy = struct.type === 'wall' && struct.y2 != null ? (struct.y + struct.y2) * 0.5 : struct.y;
              this._openStructurePopup(struct, this.gridToLngLat(cx, cy));
              return;
            }
          }
        }

        // 6. Electronic Warfare Signal Jammers
        const jammerLayers = this._existingLayers(['jammers-ring', 'jammers-fill']);
        if (jammerLayers.length) {
          const hits = this.map.queryRenderedFeatures(e.point, { layers: jammerLayers });
          if (hits.length > 0) {
            const jId = hits[0].properties?.id;
            const jammer = (this.lastRenderState.jammers || []).find((j) => String(j.id) === String(jId));
            if (jammer) {
              this._openJammerPopup(jammer, [e.lngLat.lng, e.lngLat.lat]);
              return;
            }
          }
        }
      }

      if (!this.onMapClick) return;
      let { lng, lat } = e.lngLat;
      let { x, y, inBounds } = this.lngLatToGrid(lng, lat);

      // Ground POV at pitch 80°: clicks near the horizon or far away project a clean forward waypoint
      if (this.cameraMode === 'ground') {
        const container = this.map.getContainer();
        const cw = container?.clientWidth || window.innerWidth || 1200;
        const ch = container?.clientHeight || window.innerHeight || 800;
        const pov = this._findPovTarget();
        if (pov && pov.x != null && pov.y != null) {
          const distFromPov = Math.hypot(x - pov.x, y - pov.y);
          if (!inBounds || e.point.y < ch * 0.38 || distFromPov > 16) {
            const normX = (e.point.x / Math.max(1, cw)) * 2 - 1;
            const horizontalScreenOffsetDeg = normX * 32;
            const projBearingDeg = this.map.getBearing() + horizontalScreenOffsetDeg;
            const projRad = (projBearingDeg * Math.PI) / 180;
            const stepCells = 13;
            x = Math.max(1, Math.min(this.W - 2, Number((pov.x + Math.sin(projRad) * stepCells).toFixed(2))));
            y = Math.max(1, Math.min(this.H - 2, Number((pov.y - Math.cos(projRad) * stepCells).toFixed(2))));
            [lng, lat] = this.gridToLngLat(x, y);
            inBounds = true;
          }
        }
      }

      if (inBounds) {
        if (this.cameraMode === 'ground') {
          this.spawnEffect(x, y, 'waypoint', '#22d3ee');
        }
        this.onMapClick({ x, y, lat, lng });
      }
    });

    this.map.on('mousemove', (e) => {
      if (!this.ready) return;

      // Rubber-band dashed cyan preview line while placing a 2-click wall
      if (this.wallPreviewStart && this.wallPreviewStartCoords) {
        this.map.getCanvas().style.cursor = 'crosshair';
        const src = this.map.getSource('wall-preview-src');
        if (src) {
          const endCoords = [e.lngLat.lng, e.lngLat.lat];
          src.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: [this.wallPreviewStartCoords, endCoords] },
                properties: {}
              },
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: this.wallPreviewStartCoords },
                properties: { role: 'start' }
              },
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: endCoords },
                properties: { role: 'end' }
              }
            ]
          });
        }
        return;
      }

      const clickableLayers = this._existingLayers([
        'streamers-core',
        'streamers-halo',
        'streamers-3d-layer',
        'streamers-3d-resting-layer',
        'clashes-ring',
        'crates-3d-layer',
        'crates-ring',
        'crates-beam-layer',
        'hubs-ring',
        'walls-3d-layer',
        'towers-3d-layer',
        'structures-dot',
        'jammers-fill',
        'jammers-ring'
      ]);
      if (!clickableLayers.length) return;
      const hits = this.map.queryRenderedFeatures(e.point, { layers: clickableLayers });
      this.map.getCanvas().style.cursor = hits.length ? 'pointer' : '';
    });
  }

  _structureKey(s) {
    if (!s) return '';
    return s.id != null ? String(s.id) : `${s.type}_${s.x}_${s.y}_${s.x2 ?? ''}_${s.y2 ?? ''}`;
  }

  _isTrooperId(id) {
    if (id == null) return false;
    const s = String(id);
    if (s.startsWith('tr_') || s.startsWith('trp_')) return true;
    return (this.lastRenderState.troopers || []).some((t) => String(t.id) === s);
  }

  _existingLayers(ids) {
    const out = [];
    for (const id of ids) {
      if (this.map.getLayer(id)) out.push(id);
    }
    return out;
  }

  _rebuildGridLUTs() {
    const W = this.W;
    const H = this.H;
    this.lngLUT = new Float64Array(W + 1);
    const lngSpan = this.bounds.maxLng - this.bounds.minLng;
    for (let x = 0; x <= W; x++) {
      this.lngLUT[x] = this.bounds.minLng + (x / W) * lngSpan;
    }
    this.latLUT = new Float64Array(H + 1);
    const mercSpan = this.maxMercY - this.minMercY;
    for (let y = 0; y <= H; y++) {
      this.latLUT[y] = mercYToLat(this.maxMercY - (y / H) * mercSpan);
    }
  }

  gridToLngLat(gx, gy) {
    const lng = this.bounds.minLng + ((gx + 0.5) / this.W) * (this.bounds.maxLng - this.bounds.minLng);
    const my = this.maxMercY - ((gy + 0.5) / this.H) * (this.maxMercY - this.minMercY);
    const lat = mercYToLat(my);
    return [lng, lat];
  }

  lngLatToGrid(lng, lat) {
    const nx = (lng - this.bounds.minLng) / (this.bounds.maxLng - this.bounds.minLng);
    const my = latToMercY(lat);
    const ny = (this.maxMercY - my) / (this.maxMercY - this.minMercY);
    const inBounds = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;
    const x = Math.max(1, Math.min(this.W - 2, Math.floor(nx * this.W)));
    const y = Math.max(1, Math.min(this.H - 2, Math.floor(ny * this.H)));
    return { x, y, inBounds };
  }

  _gridCircleCoords(cx, cy, radiusCells, steps = 64) {
    const ring = [];
    for (let i = 0; i <= steps; i++) {
      const ang = (i / steps) * Math.PI * 2;
      const gx = cx + Math.cos(ang) * radiusCells;
      const gy = cy + Math.sin(ang) * radiusCells;
      ring.push(this.gridToLngLat(gx, gy));
    }
    return ring;
  }

  _gridHexPolygon(gx, gy, radiusCells) {
    const ring = [];
    for (let i = 0; i <= 6; i++) {
      const ang = (i / 6) * Math.PI * 2;
      ring.push(this.gridToLngLat(gx + Math.cos(ang) * radiusCells, gy + Math.sin(ang) * radiusCells));
    }
    return ring;
  }

  _gridWallRibbonPolygon(x1, y1, x2, y2, halfWidthCells = 0.85) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * halfWidthCells;
    const ny = (dx / len) * halfWidthCells;
    const p1 = this.gridToLngLat(x1 + nx, y1 + ny);
    const p2 = this.gridToLngLat(x2 + nx, y2 + ny);
    const p3 = this.gridToLngLat(x2 - nx, y2 - ny);
    const p4 = this.gridToLngLat(x1 - nx, y1 - ny);
    return [p1, p2, p3, p4, p1];
  }

  _getCanvasCorners() {
    const { minLng, maxLng, minLat, maxLat } = this.bounds;
    return [
      [minLng, maxLat],
      [maxLng, maxLat],
      [maxLng, minLat],
      [minLng, minLat]
    ];
  }

  _findFirstLabelLayerId() {
    const layers = this.map.getStyle()?.layers || [];
    for (const l of layers) {
      if (l.type === 'symbol') return l.id;
    }
    return undefined;
  }

  _initGameLayers() {
    const beforeLabelId = this._findFirstLabelLayerId();
    const vis3D = this.terrain3D ? 'visible' : 'none';

    // 0. Satellite raster underlay (toggled via bottom bar — sits beneath city labels & goo)
    if (!this.map.getSource('sat-src')) {
      this.map.addSource('sat-src', {
        type: 'raster',
        tiles: SATELLITE_TILES,
        tileSize: 256,
        maxzoom: 17,
        attribution: 'Esri World Imagery'
      });
      this.map.addLayer(
        {
          id: 'sat-layer',
          type: 'raster',
          source: 'sat-src',
          layout: { visibility: this.satelliteOn ? 'visible' : 'none' },
          paint: { 'raster-opacity': 0.56, 'raster-saturation': -0.22, 'raster-brightness-max': 0.64 }
        },
        beforeLabelId
      );
    }

    // 1. Dynamic 3D-Shaded Goo Base Layer draped underneath city labels
    this.map.addSource('ooze-src', {
      type: 'canvas',
      canvas: this.oozeCanvas,
      coordinates: this._getCanvasCorners(),
      animate: false
    });
    this.map.addLayer(
      {
        id: 'ooze-layer',
        type: 'raster',
        source: 'ooze-src',
        paint: {
          'raster-opacity': 0.78,
          'raster-resampling': 'linear',
          'raster-fade-duration': 0
        }
      },
      beforeLabelId
    );

    // 1b. REAL 3D City Buildings (Carto Dark Matter -> 'carto'/'building', fallback to protomaps/openmaptiles)
    const styleSources = this.map.getStyle()?.sources || {};
    const buildingCandidates = [
      { source: 'carto', sourceLayer: 'building' },
      { source: 'protomaps', sourceLayer: 'buildings' },
      { source: 'openmaptiles', sourceLayer: 'building' }
    ];
    const bldgSpec = buildingCandidates.find((c) => Boolean(styleSources[c.source]));
    if (bldgSpec && !this.map.getLayer('buildings-3d')) {
      this.map.addLayer(
        {
          id: 'buildings-3d',
          type: 'fill-extrusion',
          source: bldgSpec.source,
          'source-layer': bldgSpec.sourceLayer,
          minzoom: 10,
          layout: { visibility: vis3D },
          paint: {
            'fill-extrusion-color': '#1e293b',
            'fill-extrusion-height': ['to-number', ['coalesce', ['get', 'render_height'], ['get', 'height'], 16], 16],
            'fill-extrusion-base': ['to-number', ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0], 0],
            'fill-extrusion-opacity': 0.82
          }
        },
        beforeLabelId
      );
    }

    // 1c. REAL 3D Extruded Goo Volume (zoom-interpolated height from RLE-merged 2x2 macro-cells)
    this.map.addSource('ooze-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer(
      {
        id: 'ooze-3d-layer',
        type: 'fill-extrusion',
        source: 'ooze-3d-src',
        layout: { visibility: vis3D },
        paint: {
          'fill-extrusion-color': ['get', 'color'],
          'fill-extrusion-height': makeZoomHeightExpr('h'),
          'fill-extrusion-base': 0,
          'fill-extrusion-opacity': 0.78,
          'fill-extrusion-vertical-gradient': true
        }
      },
      beforeLabelId
    );

    // 1d. Locked-Theater Fog + Glowing Cyan Active Frontier Boundary
    this.map.addSource('frontier-fog-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer(
      {
        id: 'frontier-fog-fill',
        type: 'fill',
        source: 'frontier-fog-src',
        paint: {
          'fill-color': '#020617',
          'fill-opacity': 0.58
        }
      },
      beforeLabelId
    );

    this.map.addSource('frontier-ring-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'frontier-glow',
      type: 'line',
      source: 'frontier-ring-src',
      paint: {
        'line-color': '#22d3ee',
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 7, 8, 14],
        'line-blur': 6,
        'line-opacity': 0.42
      }
    });
    this.map.addLayer({
      id: 'frontier-core',
      type: 'line',
      source: 'frontier-ring-src',
      paint: {
        'line-color': '#67e8f9',
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 2.2, 8, 3.8],
        'line-dasharray': [4, 2.5],
        'line-opacity': 0.96
      }
    });

    // 1e. Structure Radii (Shield Domes + Beacon Pulse Circles)
    this.map.addSource('structures-radii-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'structures-radii-fill',
      type: 'fill',
      source: 'structures-radii-src',
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': ['get', 'fillOpacity']
      }
    });
    this.map.addLayer({
      id: 'structures-radii-line',
      type: 'line',
      source: 'structures-radii-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 1.4, 8, 2.8],
        'line-dasharray': [2.5, 1.5],
        'line-opacity': ['get', 'lineOpacity']
      }
    });

    // 1f. REAL 3D Translucent Shield Domes
    this.map.addSource('domes-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'domes-3d-layer',
      type: 'fill-extrusion',
      source: 'domes-3d-src',
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.24,
        'fill-extrusion-vertical-gradient': true
      }
    });

    // 1g. REAL 3D Dual-Layer Extruded Fortress Walls (concrete base + glowing faction/damage crest cap)
    this.map.addSource('walls-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'walls-3d-layer',
      type: 'fill-extrusion',
      source: 'walls-3d-src',
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': makeZoomBaseExpr('hBase'),
        'fill-extrusion-opacity': 0.94,
        'fill-extrusion-vertical-gradient': true
      }
    });

    // 1h. REAL 3D Extruded Mod Towers (turret, beacon, shield_dome pylon, mesh_node)
    this.map.addSource('towers-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'towers-3d-layer',
      type: 'fill-extrusion',
      source: 'towers-3d-src',
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': makeZoomBaseExpr('hBase'),
        'fill-extrusion-opacity': 0.92,
        'fill-extrusion-vertical-gradient': true
      }
    });

    // 1i. REAL 3D Streamer Beacon Spires (LIVE = tall bright spire, RESTING = short muted pedestal)
    this.map.addSource('streamers-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'streamers-3d-resting-layer',
      type: 'fill-extrusion',
      source: 'streamers-3d-src',
      filter: ['==', ['get', 'isLive'], false],
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.42,
        'fill-extrusion-vertical-gradient': true
      }
    });
    this.map.addLayer({
      id: 'streamers-3d-layer',
      type: 'fill-extrusion',
      source: 'streamers-3d-src',
      filter: ['!=', ['get', 'isLive'], false],
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.95,
        'fill-extrusion-vertical-gradient': true
      }
    });

    // 2. Safezone polygon
    this.map.addSource('safezone-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'safezone-fill',
      type: 'fill',
      source: 'safezone-src',
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': 0.12
      }
    });
    this.map.addLayer({
      id: 'safezone-line',
      type: 'line',
      source: 'safezone-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 1.8, 8, 3.5],
        'line-dasharray': [2, 1.5],
        'line-opacity': 0.92
      }
    });

    // 3. Gang Link Tethers
    this.map.addSource('links-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'links-glow',
      type: 'line',
      source: 'links-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 3.5, 8, 7],
        'line-opacity': 0.3
      }
    });
    this.map.addLayer({
      id: 'links-core',
      type: 'line',
      source: 'links-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 1.4, 8, 2.6],
        'line-opacity': 0.95
      }
    });

    // 4. Waypoint travel paths
    this.map.addSource('waypoints-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'waypoints-line',
      type: 'line',
      source: 'waypoints-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 1.5,
        'line-dasharray': [2, 2],
        'line-opacity': 0.72
      }
    });

    // 4b. First-Person Ground POV forward heading cone (visible at player's feet in Ground View)
    this.map.addSource('pov-cone-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'pov-cone-fill',
      type: 'fill',
      source: 'pov-cone-src',
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': 0.22
      }
    });
    this.map.addLayer({
      id: 'pov-cone-line',
      type: 'line',
      source: 'pov-cone-src',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 2,
        'line-opacity': 0.8
      }
    });

    // 5. City Hubs
    this.map.addSource('hubs-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'hubs-ring',
      type: 'circle',
      source: 'hubs-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 4.5, 6, 8, 10, 12],
        'circle-color': 'rgba(6, 10, 18, 0.78)',
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 2, 1.6, 8, 2.8]
      }
    });
    this.map.addLayer({
      id: 'hubs-label',
      type: 'symbol',
      source: 'hubs-src',
      layout: {
        'text-field': ['get', 'label'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 2, 9.5, 6, 12],
        'text-offset': [0, 1.45],
        'text-anchor': 'top',
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': '#fde68a',
        'text-halo-color': '#060a12',
        'text-halo-width': 1.5
      }
    });

    // 5b. Fortified Wall Barriers (2D ribbon lines)
    this.map.addSource('walls-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'walls-base',
      type: 'line',
      source: 'walls-src',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0f172a',
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 5.5, 6, 10, 10, 18],
        'line-opacity': 0.95
      }
    });
    this.map.addLayer({
      id: 'walls-body',
      type: 'line',
      source: 'walls-src',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'bodyColor'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 3.2, 6, 6, 10, 11],
        'line-opacity': 0.95
      }
    });
    this.map.addLayer({
      id: 'walls-crest',
      type: 'line',
      source: 'walls-src',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 2, 1.3, 6, 2.4, 10, 4.5],
        'line-opacity': 0.95
      }
    });

    // Wall placement preview (start dot + rubber-band dashed cyan line + cursor dot)
    this.map.addSource('wall-preview-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'wall-preview-line',
      type: 'line',
      source: 'wall-preview-src',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': '#22d3ee',
        'line-width': 3,
        'line-dasharray': [2.2, 1.8],
        'line-opacity': 0.95
      }
    });
    this.map.addLayer({
      id: 'wall-preview-dot',
      type: 'circle',
      source: 'wall-preview-src',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-radius': 5.5,
        'circle-color': '#22d3ee',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2
      }
    });

    // 6. Mod Structures (2D markers + tags)
    this.map.addSource('structures-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'structures-aura',
      type: 'circle',
      source: 'structures-src',
      filter: ['in', ['get', 'type'], ['literal', ['shield_dome', 'beacon', 'shield', 'nullifier', 'mesh_node', 'turret']]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 6, 6, 15, 10, 30],
        'circle-color': ['get', 'accentColor'],
        'circle-opacity': 0.14,
        'circle-stroke-color': ['get', 'accentColor'],
        'circle-stroke-width': 1.2,
        'circle-stroke-opacity': 0.55
      }
    });
    this.map.addLayer({
      id: 'structures-dot',
      type: 'circle',
      source: 'structures-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 3, 6, 5.5, 10, 8.5],
        'circle-color': ['get', 'color'],
        'circle-stroke-color': ['get', 'strokeColor'],
        'circle-stroke-width': 1.6
      }
    });
    this.map.addLayer({
      id: 'structures-tag',
      type: 'symbol',
      source: 'structures-src',
      minzoom: 4.2,
      layout: {
        'text-field': ['get', 'tag'],
        'text-size': 9.5,
        'text-offset': [0, -1.3],
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': '#e2e8f0',
        'text-halo-color': '#060a12',
        'text-halo-width': 1.3
      }
    });

    // 6b. Golden Supply Crates / Care Packages (2D beacon + tall 3D golden pillar + Sky Beacon Beam visible on Ground horizon!)
    this.map.addSource('crates-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'crates-ring',
      type: 'circle',
      source: 'crates-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 6, 6, 12, 10, 18],
        'circle-color': 'rgba(251, 191, 36, 0.25)',
        'circle-stroke-color': ['coalesce', ['get', 'color'], '#fbbf24'],
        'circle-stroke-width': 2.2
      }
    });
    this.map.addLayer({
      id: 'crates-label',
      type: 'symbol',
      source: 'crates-src',
      layout: {
        'text-field': ['get', 'label'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 2, 10, 6, 12],
        'text-offset': [0, -1.6],
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': '#fef08a',
        'text-halo-color': '#451a03',
        'text-halo-width': 1.8
      }
    });

    this.map.addSource('crates-3d-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'crates-3d-layer',
      type: 'fill-extrusion',
      source: 'crates-3d-src',
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['coalesce', ['get', 'color'], '#fbbf24'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.94,
        'fill-extrusion-vertical-gradient': true
      }
    });

    this.map.addSource('crates-beam-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'crates-beam-layer',
      type: 'fill-extrusion',
      source: 'crates-beam-src',
      layout: { visibility: vis3D },
      paint: {
        'fill-extrusion-color': ['coalesce', ['get', 'color'], '#fbbf24'],
        'fill-extrusion-height': makeZoomHeightExpr('h'),
        'fill-extrusion-base': makeZoomBaseExpr('hBase'),
        'fill-extrusion-opacity': 0.28,
        'fill-extrusion-vertical-gradient': true
      }
    });

    // 6c. Electronic Warfare Signal Jammer Domes (ground-draped underneath 3D extrusions)
    this.map.addSource('jammers-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer(
      {
        id: 'jammers-fill',
        type: 'fill',
        source: 'jammers-src',
        paint: {
          'fill-color': '#a855f7',
          'fill-opacity': 0.16
        }
      },
      'walls-3d-layer'
    );
    this.map.addLayer(
      {
        id: 'jammers-ring',
        type: 'line',
        source: 'jammers-src',
        paint: {
          'line-color': '#c084fc',
          'line-width': 2.2,
          'line-dasharray': [3, 2],
          'line-opacity': 0.9
        }
      },
      'walls-3d-layer'
    );

    // 7. Live Proximity Clashes
    this.map.addSource('clashes-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'clashes-ring',
      type: 'circle',
      source: 'clashes-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 9, 6, 18, 10, 28],
        'circle-color': ['get', 'color'],
        'circle-opacity': 0.24,
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 2.2
      }
    });
    this.map.addLayer({
      id: 'clashes-label',
      type: 'symbol',
      source: 'clashes-src',
      layout: {
        'text-field': ['get', 'label'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 2, 10, 6, 12.5],
        'text-offset': [0, -1.7],
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': '#ffffff',
        'text-halo-color': '#be123c',
        'text-halo-width': 2
      }
    });

    // 8. Chat Pulse Ripples
    this.map.addSource('pulses-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'pulses-ring',
      type: 'circle',
      source: 'pulses-src',
      paint: {
        'circle-radius': ['get', 'radius'],
        'circle-color': 'transparent',
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 2,
        'circle-stroke-opacity': ['get', 'opacity']
      }
    });

    // 8b. Tactical VFX Shockwaves (ground-draped underneath 3D extrusions)
    this.map.addSource('vfx-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer(
      {
        id: 'vfx-fill',
        type: 'fill',
        source: 'vfx-src',
        paint: {
          'fill-color': ['get', 'color'],
          'fill-opacity': ['get', 'fillOpacity']
        }
      },
      'walls-3d-layer'
    );
    this.map.addLayer(
      {
        id: 'vfx-ring',
        type: 'line',
        source: 'vfx-src',
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['get', 'lineWidth'],
          'line-opacity': ['get', 'opacity']
        }
      },
      'walls-3d-layer'
    );

    // 8c. Viewer Ground Troopers ("Swarm / Foot Soldiers" — lightweight 60fps glowing dots for 200+ viewers!)
    this.map.addSource('troopers-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'troopers-glow',
      type: 'circle',
      source: 'troopers-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 3.8, 6, 6.2, 10, 9.5],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['*', ['coalesce', ['get', 'opacity'], 1], 0.28]
      }
    });
    this.map.addLayer({
      id: 'troopers-pass-ring',
      type: 'circle',
      source: 'troopers-src',
      filter: ['==', ['get', 'hasSwarmPass'], true],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 3.6, 6, 5.8, 10, 8.6],
        'circle-color': 'transparent',
        'circle-stroke-color': '#fbbf24',
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 2, 1.4, 6, 2.0, 10, 2.6],
        'circle-stroke-opacity': ['coalesce', ['get', 'opacity'], 1]
      }
    });
    this.map.addLayer({
      id: 'troopers-dot',
      type: 'circle',
      source: 'troopers-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 2.0, 6, 3.4, 10, 5.2],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['coalesce', ['get', 'opacity'], 1],
        'circle-stroke-color': ['get', 'strokeColor'],
        'circle-stroke-width': ['coalesce', ['get', 'strokeWidth'], 1.2],
        'circle-stroke-opacity': ['coalesce', ['get', 'opacity'], 1]
      }
    });
    this.map.addLayer({
      id: 'troopers-label',
      type: 'symbol',
      source: 'troopers-src',
      filter: ['==', ['get', 'hasSwarmPass'], true],
      minzoom: 5.5,
      layout: {
        'text-field': ['get', 'label'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 5.5, 9.5, 10, 12],
        'text-offset': [0, 1.3],
        'text-anchor': 'top',
        'text-optional': true
      },
      paint: {
        'text-color': '#fde68a',
        'text-halo-color': '#060a12',
        'text-halo-width': 1.4,
        'text-opacity': ['coalesce', ['get', 'opacity'], 1]
      }
    });

    // 9. Streamer Nodes (LIVE vs RESTING visual distinction)
    this.map.addSource('streamers-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'streamers-halo',
      type: 'circle',
      source: 'streamers-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 5.5, 5, 9, 9, 14],
        'circle-color': 'transparent',
        'circle-stroke-color': ['get', 'haloColor'],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 2, 1.4, 7, 2.5],
        'circle-stroke-opacity': ['get', 'haloOpacity']
      }
    });
    this.map.addLayer({
      id: 'streamers-core',
      type: 'circle',
      source: 'streamers-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 3.6, 5, 6, 9, 9.5],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['get', 'coreOpacity'],
        'circle-stroke-color': '#060a12',
        'circle-stroke-width': 1.2,
        'circle-stroke-opacity': ['get', 'coreOpacity']
      }
    });
    this.map.addLayer({
      id: 'streamers-label',
      type: 'symbol',
      source: 'streamers-src',
      layout: {
        'text-field': ['get', 'label'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 2, 9.5, 5, 11, 9, 13],
        'text-offset': [0, -1.35],
        'text-anchor': 'bottom',
        'text-allow-overlap': false,
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': ['get', 'textColor'],
        'text-opacity': ['get', 'textOpacity'],
        'text-halo-color': '#060a12',
        'text-halo-width': 1.6
      }
    });
  }

  _flushPendingState() {
    if (this.lastRenderState.frontier !== undefined) this.updateFrontier(this.lastRenderState.frontier);
    if (this.lastRenderState.hubs) this.renderHubs(this.lastRenderState.hubs, this.lastRenderState.factions || {});
    if (this.lastRenderState.crates) this.renderCrates(this.lastRenderState.crates);
    if (this.lastRenderState.jammers) this.renderJammers(this.lastRenderState.jammers);
    if (this.lastRenderState.troopers) {
      this.renderTroopers(this.lastRenderState.troopers, this.lastRenderState.factions || {});
    }
    if (this.lastRenderState.safezone) this.updateSafezone(this.lastRenderState.safezone);
    if (this.lastRenderState.structures) {
      this.renderStructures(this.lastRenderState.structures, this.lastRenderState.factions || {});
    }
    if (this.lastRenderState.streamers) {
      this.renderStreamers(this.lastRenderState.streamers, this.lastRenderState.factions || {});
    }
    if (this.lastRenderState.links) this.renderLinks(this.lastRenderState.links, this.lastRenderState.factions || {});
    if (this.lastRenderState.clashes) {
      this.renderClashes(this.lastRenderState.clashes, this.lastRenderState.streamers || []);
    }
    if (this.wallPreviewStart) {
      this.setWallPreview(this.wallPreviewStart);
    }
    this._applyGroundSky(this.cameraMode === 'ground');
    this._refreshOozeTexture();
    if (this._lastPackedOoze && this._lastFacArr && this.terrain3D) {
      this._rebuildOoze3D(true);
    }
    if (this.activePulses.length > 0 || this.activeEffects.length > 0) {
      this._ensureAnimLoop();
    }
  }

  _refreshOozeTexture() {
    if (!this.ready) return;
    const src = this.map.getSource('ooze-src');
    if (src) {
      src.play();
      if (this._oozePauseRaf) cancelAnimationFrame(this._oozePauseRaf);
      this._oozePauseRaf = requestAnimationFrame(() => {
        this._oozePauseRaf = null;
        try {
          src.pause();
        } catch {}
      });
    }
  }

  syncColors(factions) {
    for (const id in factions || {}) {
      const col = factions[id].color;
      this.factionColors[id] = col;
      this.factionRgb[id] = colorToRgb(col);
    }
  }

  buildWorld({ W, H, bounds, defaultView, totalLandCells, playableLandCells, hubs, factions, frontier }) {
    this.W = W;
    this.H = H;
    if (bounds) {
      this.bounds = bounds;
      this.minMercY = latToMercY(bounds.minLat);
      this.maxMercY = latToMercY(bounds.maxLat);
    }
    this.totalLandCells = totalLandCells || 1;
    this.playableLandCells = playableLandCells || frontier?.playableLandCells || this.totalLandCells;
    this.defaultView = defaultView || this.defaultView;

    this._rebuildGridLUTs();

    if (factions) {
      this.syncColors(factions);
    }

    if (this.oozeCanvas.width !== W || this.oozeCanvas.height !== H) {
      this.oozeCanvas.width = W;
      this.oozeCanvas.height = H;
      this.oozeImageData = this.oozeCtx.createImageData(W, H);
    }
    this.oozeCtx.clearRect(0, 0, W, H);
    this._lastPackedOoze = null;
    this._lastFacArr = null;
    this._lastOoze3DAt = 0;

    if (this.ready && this.map.getSource('ooze-src')) {
      this.map.getSource('ooze-src').setCoordinates(this._getCanvasCorners());
      this._refreshOozeTexture();
    }
    if (this.ready && this.map.getSource('ooze-3d-src')) {
      this.map.getSource('ooze-3d-src').setData(emptyFC());
    }

    if (defaultView && this.cameraMode !== 'ground') {
      if (this.ready) {
        this.map.flyTo({
          center: defaultView.center,
          zoom: defaultView.zoom,
          pitch: this.terrain3D ? defaultView.pitch : 0,
          bearing: defaultView.bearing || 0,
          duration: 900
        });
      } else {
        this.pendingView = defaultView;
      }
    }

    if (hubs) this.renderHubs(hubs, factions || {});
    if (frontier !== undefined) this.updateFrontier(frontier);
  }

  _computeFrontierRing(activeEllipses) {
    const valid = (activeEllipses || []).filter(
      (e) => e && !e.fullMap && Number.isFinite(e.cx) && Number.isFinite(e.cy) && e.rx > 0 && e.ry > 0
    );
    if (!valid.length) return null;

    // Area-weighted centroid of all active ellipses
    let sumW = 0;
    let ccx = 0;
    let ccy = 0;
    for (const e of valid) {
      const w = e.rx * e.ry;
      ccx += e.cx * w;
      ccy += e.cy * w;
      sumW += w;
    }
    ccx /= sumW || 1;
    ccy /= sumW || 1;
    this._frontierCentroidGrid = { x: ccx, y: ccy };

    const SAMPLES = 96;
    const gridRing = [];
    let allHit = true;

    // Sample the union boundary at 96 angles around the centroid by taking
    // the maximum radial ray-intersection distance to any active ellipse.
    for (let i = 0; i < SAMPLES; i++) {
      const ang = (i / SAMPLES) * Math.PI * 2;
      const dx = Math.cos(ang);
      const dy = Math.sin(ang);
      let maxT = 0;

      for (const e of valid) {
        const ox = ccx - e.cx;
        const oy = ccy - e.cy;
        const invRx2 = 1 / (e.rx * e.rx);
        const invRy2 = 1 / (e.ry * e.ry);
        const A = dx * dx * invRx2 + dy * dy * invRy2;
        const B = 2 * (ox * dx * invRx2 + oy * dy * invRy2);
        const C = ox * ox * invRx2 + oy * oy * invRy2 - 1;
        const D = B * B - 4 * A * C;
        if (D >= 0 && A > 0) {
          const t = (-B + Math.sqrt(D)) / (2 * A);
          if (t > maxT) maxT = t;
        }
      }

      if (maxT <= 0) {
        allHit = false;
        break;
      }
      gridRing.push([ccx + dx * maxT, ccy + dy * maxT]);
    }

    // Fallback for disjoint ellipses where the centroid lies in a gap between ellipses:
    // take the smooth convex hull of all sampled ellipse boundary points.
    let finalGridPts = gridRing;
    if (!allHit) {
      const allPts = [];
      const perEllipse = 48;
      for (const e of valid) {
        for (let i = 0; i < perEllipse; i++) {
          const ang = (i / perEllipse) * Math.PI * 2;
          allPts.push([e.cx + Math.cos(ang) * e.rx, e.cy + Math.sin(ang) * e.ry]);
        }
      }
      finalGridPts = convexHull2D(allPts);
    }

    const lngLatRing = finalGridPts.map(([gx, gy]) => {
      const [lng, lat] = this.gridToLngLat(gx, gy);
      return [
        Math.max(-179.5, Math.min(179.5, lng)),
        Math.max(-84.5, Math.min(84.5, lat))
      ];
    });
    if (lngLatRing.length < 3) return null;
    lngLatRing.push(lngLatRing[0]);

    // Ensure clockwise winding (negative area in lng/lat) for the hole inside CCW world polygon
    if (signedRingArea(lngLatRing) > 0) {
      lngLatRing.reverse();
    }
    return lngLatRing;
  }

  updateFrontier(frontier) {
    this.lastRenderState.frontier = frontier;
    if (frontier && Number.isFinite(frontier.playableLandCells)) {
      this.playableLandCells = frontier.playableLandCells;
    }

    const isFull =
      !frontier ||
      Boolean(frontier.fullMap) ||
      !Array.isArray(frontier.activeEllipses) ||
      frontier.activeEllipses.length === 0 ||
      frontier.activeEllipses.some((e) => e && e.fullMap);

    if (isFull) {
      this._frontierRingLngLat = null;
      this._frontierCentroidGrid = null;
      if (this.ready) {
        if (this.map.getSource('frontier-fog-src')) this.map.getSource('frontier-fog-src').setData(emptyFC());
        if (this.map.getSource('frontier-ring-src')) this.map.getSource('frontier-ring-src').setData(emptyFC());
      }
      return;
    }

    const holeRing = this._computeFrontierRing(frontier.activeEllipses);
    this._frontierRingLngLat = holeRing;

    if (!this.ready) return;
    if (!holeRing) {
      if (this.map.getSource('frontier-fog-src')) this.map.getSource('frontier-fog-src').setData(emptyFC());
      if (this.map.getSource('frontier-ring-src')) this.map.getSource('frontier-ring-src').setData(emptyFC());
      return;
    }

    // Outer world box (CCW) with inner active frontier hole (CW)
    const worldOuter = [
      [-180, -85],
      [180, -85],
      [180, 85],
      [-180, 85],
      [-180, -85]
    ];

    if (this.map.getSource('frontier-fog-src')) {
      this.map.getSource('frontier-fog-src').setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: [worldOuter, holeRing] },
            properties: { stage: frontier.stage || 1, name: frontier.name || '' }
          }
        ]
      });
    }

    if (this.map.getSource('frontier-ring-src')) {
      this.map.getSource('frontier-ring-src').setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: holeRing },
            properties: { stage: frontier.stage || 1, name: frontier.name || '' }
          }
        ]
      });
    }
  }

  _openStreamerPopup(p, coords) {
    if (this.activePopup) this.activePopup.remove();
    const fac = (this.lastRenderState.factions || {})[p.faction_id];
    const col = safeColor(fac?.color, '#38bdf8');

    // Dedicated EW Ghost Decoy popup (no broken Shop / OBS / Click-In buttons)
    if (p.isDecoy) {
      const expSecs = p.expiresAt ? Math.max(0, Math.ceil((p.expiresAt - Date.now()) / 1000)) : null;
      const html = `
        <div style="min-width:210px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px;">
            <strong style="font-size:13.5px;color:#e9d5ff;">👻 GHOST DECOY</strong>
            <span style="background:${col};color:#060a12;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;">
              ${escapeHtml(fac?.name || 'Faction')}
            </span>
          </div>
          <div style="color:#cbd5e1;font-size:11px;margin-bottom:6px;">
            Mimicking <strong>${escapeHtml(p.handle)}</strong> — electronic warfare bait visible as a real LIVE streamer to enemy radar.
          </div>
          <div style="color:#c084fc;font-size:11px;font-weight:700;">
            ${expSecs != null ? `⏳ Signal dissipates in ${expSecs}s` : '📡 Active EW Decoy'}
          </div>
        </div>
      `;
      this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 14, className: 'netwar-popup' })
        .setLngLat(coords)
        .setHTML(html)
        .addTo(this.map);
      return;
    }

    const isLive = Boolean(p.isLive || p.presence === 'live' || p.is_bot);

    const statusBadge = isLive
      ? '<span style="background:#052e16;color:#4ade80;border:1px solid #16a34a;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:800;">● LIVE</span>'
      : '<span style="background:#1e293b;color:#94a3b8;border:1px solid #475569;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;">💤 RESTING</span>';

    const rebelBadge = p.rebelActive
      ? '<span style="background:#451a03;color:#fbbf24;border:1px solid #f59e0b;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:800;">☄️ REBEL</span>'
      : '';

    const flagTxt = p.hasFlag
      ? '🚩 Flag Active'
      : `⏳ Regen ${Math.max(0, Math.ceil(((p.flagRegenAt || 0) - Date.now()) / 1000))}s`;
    const hijackSecs = p.gooHijackedUntil ? Math.max(0, Math.ceil((p.gooHijackedUntil - Date.now()) / 1000)) : 0;
    const hijackTxt =
      hijackSecs > 0
        ? `<div style="color:#fb7185;font-size:11px;font-weight:800;margin-bottom:5px;">⛓️ Goo Hijacked by ${escapeHtml(
            p.gooHijackedByHandle || 'Rival'
          )} (${Math.floor(hijackSecs / 60)}m ${hijackSecs % 60}s)</div>`
        : '';
    const trophyTxt = p.stolenFlags?.length ? ` • 🏆 +${p.stolenFlags.length} Stolen` : '';
    const irlTxt = p.irlLinked ? `📡 IRL ${p.irlBoost}x` : '🖥️ Virtual';

    let streamLink = '';
    if (p.chat_platform === 'kick' && p.chat_channel && !/^\d+$/.test(p.chat_channel)) {
      streamLink = `<a href="https://kick.com/${encodeURIComponent(p.chat_channel)}" target="_blank" rel="noopener" style="color:#4ade80;font-weight:700;text-decoration:none;font-size:11px;">Kick ↗</a>`;
    } else if (p.chat_platform === 'twitch' && p.chat_channel) {
      streamLink = `<a href="https://twitch.tv/${encodeURIComponent(p.chat_channel)}" target="_blank" rel="noopener" style="color:#c084fc;font-weight:700;text-decoration:none;font-size:11px;">Twitch ↗</a>`;
    }

    const shopUrl = `/shop?target=${encodeURIComponent(p.handle)}`;
    const overlayUrl = `/overlay/${encodeURIComponent(p.handle)}`;
    const rideBtnHtml = this.groundLocked
      ? ''
      : `<button type="button" class="netwar-ride-btn" data-pid="${escapeHtml(String(p.id))}" style="background:#0f766e;color:#ecfeff;border:1px solid #14b8a6;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">
            👁️ Click In (Ground POV)
          </button>`;

    const html = `
      <div style="min-width:225px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px;">
          <strong style="font-size:14px;">${escapeHtml(p.handle)}</strong>
          <span style="background:${col};color:#060a12;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;">
            ${escapeHtml(fac?.name || 'Faction')}
          </span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin-bottom:6px;">
          ${statusBadge}
          ${rebelBadge}
          <span style="color:#94a3b8;font-size:10.5px;">${irlTxt}</span>
        </div>
        <div style="color:#cbd5e1;font-size:11px;margin-bottom:5px;">
          Gang <strong>${p.gangMult || 1}x</strong> &bull; Chat Hype <strong>${p.chatHype || 0}/s</strong>
        </div>
        <div style="margin-bottom:6px;font-weight:600;font-size:11.5px;">${flagTxt}${trophyTxt}</div>
        ${hijackTxt}
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;">
          ${rideBtnHtml}
          <a href="${shopUrl}" target="_blank" style="background:#0284c7;color:#fff;padding:4px 8px;border-radius:6px;text-decoration:none;font-weight:700;font-size:11px;">
            Shop / Boost ↗
          </a>
          <a href="${overlayUrl}" target="_blank" style="background:#1e293b;color:#c084fc;border:1px solid #4c1d95;padding:4px 8px;border-radius:6px;text-decoration:none;font-weight:700;font-size:11px;">
            OBS Overlay ↗
          </a>
          ${streamLink}
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 14, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);

    const rideBtn = this.activePopup.getElement()?.querySelector('.netwar-ride-btn');
    if (rideBtn) {
      rideBtn.onclick = () => {
        if (this.activePopup) this.activePopup.remove();
        if (typeof this.onRideAlong === 'function') {
          this.onRideAlong(p);
        } else if (!this.groundLocked) {
          this.setCameraMode('ground', { targetId: p.id });
        }
      };
    }
  }

  _openClashPopup(c, coords) {
    if (this.activePopup) this.activePopup.remove();
    const factions = this.lastRenderState.factions || {};
    const colA = safeColor(factions[c.aFactionId]?.color, '#38bdf8');
    const colB = safeColor(factions[c.bFactionId]?.color, '#f43f5e');
    const pctA = Math.max(0, Math.min(100, Math.round((((c.momentum || 0) + 100) / 200) * 100)));
    const secs = Math.max(0, Math.ceil(((c.endsAt || 0) - Date.now()) / 1000));
    const badge = c.isTrueIrl ? '🔥 IRL CLASH' : '⚔️ LIVE CLASH';
    const encBadge = (val) => {
      if (!val) return '';
      if (val === 'PINCER') {
        return ' <span style="background:rgba(146,64,14,0.8);color:#fef3c7;border:1px solid #fbbf24;padding:0 5px;border-radius:999px;font-size:9px;font-weight:900;">⚠️ PINCER</span>';
      }
      return ' <span style="background:rgba(159,18,57,0.8);color:#fff1f2;border:1px solid #fb7185;padding:0 5px;border-radius:999px;font-size:9px;font-weight:900;">⚡ SURROUNDED</span>';
    };

    const html = `
      <div style="min-width:225px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong style="color:#fbbf24;font-size:11.5px;">${badge}</strong>
          <span style="color:#94a3b8;font-size:11px;">${secs}s left</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;font-weight:700;margin-bottom:5px;flex-wrap:wrap;">
          <span style="color:${colA};">${escapeHtml(c.aHandle)}${encBadge(c.encircledA)}</span>
          <span style="color:#64748b;">vs</span>
          <span style="color:${colB};">${escapeHtml(c.bHandle)}${encBadge(c.encircledB)}</span>
        </div>
        <div style="display:flex;height:7px;border-radius:999px;overflow:hidden;background:#0f172a;margin-bottom:6px;">
          <div style="width:${pctA}%;background:${colA};"></div>
          <div style="width:${100 - pctA}%;background:${colB};"></div>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:10.5px;color:#94a3b8;">
          <span>${pctA}%</span>
          <span>Momentum</span>
          <span>${100 - pctA}%</span>
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 14, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);
  }

  _openCratePopup(c, coords) {
    if (this.activePopup) this.activePopup.remove();
    const isContested = c.status === 'contested';
    const pct = Math.max(0, Math.min(100, Math.round(c.controlPct || 0)));
    const secs = c.expiresAt ? Math.max(0, Math.ceil((c.expiresAt - Date.now()) / 1000)) : null;
    const expStr =
      secs != null
        ? secs >= 60
          ? `${Math.floor(secs / 60)}m ${secs % 60}s`
          : `${secs}s`
        : '';
    const statusBadge = isContested
      ? '<span style="background:rgba(159,18,57,0.85);color:#fff1f2;border:1px solid #fb7185;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:800;">⚔️ CONTESTED</span>'
      : '<span style="background:rgba(120,53,15,0.85);color:#fef08a;border:1px solid #fbbf24;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:800;">📦 GOLDEN CARE PACKAGE</span>';
    const barColor = isContested ? '#fb7185' : pct >= 75 ? '#4ade80' : '#fbbf24';
    const progressText = isContested
      ? '<span style="color:#fb7185;font-weight:700;">⚔️ Contested — clear enemy goo to claim!</span>'
      : `<span>Capture Progress: <strong style="color:#fef08a;">${pct}% / 75%</strong></span>`;
    const flyBtnHtml = this.groundLocked
      ? ''
      : '<button type="button" class="netwar-crate-fly" style="background:#1e293b;color:#e2e8f0;border:1px solid #475569;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">📍 Fly</button>';

    const html = `
      <div style="min-width:225px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
          ${statusBadge}
          ${expStr ? `<span style="color:#94a3b8;font-size:10.5px;">⏳ ${expStr}</span>` : ''}
        </div>
        <div style="color:#fde68a;font-weight:700;font-size:11.5px;margin-bottom:6px;">
          +$${c.credits || 150} War Chest &bull; +${c.points || 100} pts &bull; Surge
        </div>
        <div style="font-size:11px;margin-bottom:4px;">${progressText}</div>
        <div style="height:7px;border-radius:999px;overflow:hidden;background:#0f172a;border:1px solid rgba(255,255,255,0.12);margin-bottom:8px;">
          <div style="width:${pct}%;height:100%;background:${barColor};transition:width 0.25s;"></div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          ${flyBtnHtml}
          <button type="button" class="netwar-crate-march" style="background:#0f766e;color:#ecfeff;border:1px solid #14b8a6;padding:4px 9px;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px;">
            🚶 March Here
          </button>
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 14, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);

    const el = this.activePopup.getElement();
    const flyBtn = el?.querySelector('.netwar-crate-fly');
    if (flyBtn) {
      flyBtn.onclick = () => {
        if (this.activePopup) this.activePopup.remove();
        this.flyToGrid(c.x, c.y, 7.2);
      };
    }
    const marchBtn = el?.querySelector('.netwar-crate-march');
    if (marchBtn) {
      marchBtn.onclick = () => {
        if (this.activePopup) this.activePopup.remove();
        const [lng, lat] = this.gridToLngLat(c.x, c.y);
        this.spawnEffect(c.x, c.y, 'waypoint', '#22d3ee');
        if (typeof this.onMapClick === 'function') {
          this.onMapClick({ x: c.x, y: c.y, lat, lng });
        }
      };
    }
  }

  _openStructurePopup(s, coords) {
    if (this.activePopup) this.activePopup.remove();
    const factions = this.lastRenderState.factions || {};
    const owner = factions[s.factionId];
    const col = safeColor(owner?.color, '#38bdf8');

    let bodyHtml = '';
    let title = '🏗️ Structure';
    if (s.type === 'wall') {
      title = '🧱 Fortress Wall';
      const maxHp = Number.isFinite(s.maxHp) && s.maxHp > 0 ? s.maxHp : 100;
      const hp = Number.isFinite(s.hp) ? Math.max(0, Math.round(s.hp)) : maxHp;
      const pct = Math.max(0, Math.min(100, Math.round((hp / maxHp) * 100)));
      const stateLabel = pct > 70 ? 'Intact' : pct > 45 ? 'Damaged' : 'Critical';
      const barCol = pct > 70 ? '#22c55e' : pct > 45 ? '#f59e0b' : '#ef4444';
      bodyHtml = `
        <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px;">
          <span>HP: <strong>${hp} / ${maxHp}</strong></span>
          <span style="color:${barCol};font-weight:800;">${stateLabel}</span>
        </div>
        <div style="height:7px;border-radius:999px;overflow:hidden;background:#0f172a;border:1px solid rgba(255,255,255,0.12);margin-bottom:5px;">
          <div style="width:${pct}%;height:100%;background:${barCol};"></div>
        </div>
        <div style="color:#94a3b8;font-size:10.5px;">Blocks enemy goo until breached (dam-break flood at 0 HP).</div>
      `;
    } else {
      const roleMap = {
        turret: { title: '🎯 Anti-Goo Turret', desc: 'Clears hostile goo & reveals dark sleeper troopers within sensor range.', defR: 6 },
        nullifier: { title: '🎯 Anti-Goo Turret', desc: 'Clears hostile goo & reveals dark sleeper troopers within sensor range.', defR: 6 },
        beacon: { title: '📡 Defensive Beacon', desc: 'Pulses friendly goo & detects nearby dark sleeper troopers.', defR: 5.5 },
        sprayer: { title: '📡 Defensive Beacon', desc: 'Pulses friendly goo & detects nearby dark sleeper troopers.', defR: 5.5 },
        shield_dome: { title: '🛡️ Shield Dome', desc: 'Projects an area barrier suppressing hostile goo and drops.', defR: 7 },
        shield: { title: '🛡️ Shield Dome', desc: 'Projects an area barrier suppressing hostile goo and drops.', defR: 7 },
        mesh_node: { title: '⚡ Mesh Relay Node', desc: 'Forward outpost relay strengthening territory cohesion.', defR: 6 },
        relay: { title: '⚡ Mesh Relay Node', desc: 'Forward outpost relay strengthening territory cohesion.', defR: 6 }
      };
      const info = roleMap[s.type] || { title: `🏗️ ${String(s.type || 'Structure').toUpperCase()}`, desc: 'Faction battlefield installation.', defR: null };
      title = info.title;
      const rad = Number.isFinite(s.radius) && s.radius > 0 ? s.radius : info.defR;
      bodyHtml = `
        <div style="color:#cbd5e1;font-size:11px;margin-bottom:4px;">${info.desc}</div>
        ${rad ? `<div style="color:#94a3b8;font-size:10.5px;">Effective Radius: <strong style="color:#7dd3fc;">${rad} cells</strong></div>` : ''}
      `;
    }

    const html = `
      <div style="min-width:205px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
          <strong style="font-size:13px;">${title}</strong>
          <span style="background:${col};color:#060a12;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;">
            ${escapeHtml(owner?.name || 'Faction')}
          </span>
        </div>
        ${bodyHtml}
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 12, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);
  }

  _openJammerPopup(j, coords) {
    if (this.activePopup) this.activePopup.remove();
    const factions = this.lastRenderState.factions || {};
    const owner = factions[j.factionId];
    const col = safeColor(owner?.color, '#c084fc');
    const secs = j.expiresAt ? Math.max(0, Math.ceil((j.expiresAt - Date.now()) / 1000)) : null;

    const html = `
      <div style="min-width:205px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
          <strong style="font-size:13px;color:#e9d5ff;">📡 EW Signal Jammer</strong>
          <span style="background:${col};color:#060a12;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;">
            ${escapeHtml(owner?.name || 'Faction')}
          </span>
        </div>
        <div style="color:#cbd5e1;font-size:11px;margin-bottom:5px;">
          Masks friendly units inside electronic fog from enemy Satellite &amp; Radar feeds.
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px;color:#c084fc;font-weight:700;">
          <span>Radius: ${j.radius || 16} cells</span>
          <span>${secs != null ? `⏳ ${secs}s left` : 'Active'}</span>
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 12, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);
  }

  _openHubPopup(h, coords) {
    if (this.activePopup) this.activePopup.remove();
    const factions = this.lastRenderState.factions || {};
    const owner = h.ownerFactionId && factions[h.ownerFactionId] ? factions[h.ownerFactionId] : null;
    const col = owner ? safeColor(owner.color, '#fbbf24') : '#fbbf24';

    const html = `
      <div style="min-width:190px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
          <strong style="font-size:13.5px;color:#fde68a;">🏛️ ${escapeHtml(h.name)}</strong>
        </div>
        ${h.desc ? `<div style="color:#94a3b8;font-size:11px;margin-bottom:6px;">${escapeHtml(h.desc)}</div>` : ''}
        <div style="font-size:11.5px;">
          Control: <strong style="color:${col};">${escapeHtml(owner ? owner.name : 'Neutral (Contested)')}</strong>
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 12, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);
  }

  updateOoze(packedOoze, facArr) {
    const counts = {};
    const img = this.oozeImageData.data;
    const W = this.W;
    const H = this.H;

    // 2D normal-mapped liquid shading + glossy ridges + glowing rival battlefront edges
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x;
        const byte = packedOoze[i];
        const fId = facArr[i];
        const px = i * 4;

        if (byte > 1 && fId > 0) {
          counts[fId] = (counts[fId] || 0) + 1;
          const rgb = this.factionRgb[fId] || [255, 255, 255];

          const hL = x > 0 ? packedOoze[i - 1] : 0;
          const hR = x < W - 1 ? packedOoze[i + 1] : 0;
          const hU = y > 0 ? packedOoze[i - W] : 0;
          const hD = y < H - 1 ? packedOoze[i + W] : 0;

          const fL = x > 0 ? facArr[i - 1] : 0;
          const fR = x < W - 1 ? facArr[i + 1] : 0;
          const fU = y > 0 ? facArr[i - W] : 0;
          const fD = y < H - 1 ? facArr[i + W] : 0;

          const isBattlefront =
            (fL > 0 && fL !== fId) ||
            (fR > 0 && fR !== fId) ||
            (fU > 0 && fU !== fId) ||
            (fD > 0 && fD !== fId);

          const isEdge = hL <= 1 || hR <= 1 || hU <= 1 || hD <= 1;

          const dx = (hR - hL) * 0.045;
          const dy = (hD - hU) * 0.045;
          const invLen = 1 / Math.hypot(dx, dy, 1);
          const nx = -dx * invLen;
          const ny = -dy * invLen;
          const nz = invLen;

          const diffuse = Math.max(0, nx * -0.58 + ny * -0.62 + nz * 0.52);
          const spec = Math.pow(Math.max(0, nx * -0.35 + ny * -0.45 + nz * 0.82), 10) * 65;

          const intensity = byte / 255;
          const contour = byte % 42 < 5 && byte > 35 ? 18 : 0;
          const shade = 0.62 + diffuse * 0.72 + intensity * 0.22;

          let r = rgb[0] * shade + spec + contour;
          let g = rgb[1] * shade + spec + contour;
          let b = rgb[2] * shade + spec + contour;

          if (isBattlefront) {
            r = Math.min(255, r + 95);
            g = Math.min(255, g + 95);
            b = Math.min(255, b + 95);
          } else if (isEdge) {
            r *= 0.72;
            g *= 0.72;
            b *= 0.72;
          }

          img[px] = Math.max(0, Math.min(255, Math.round(r)));
          img[px + 1] = Math.max(0, Math.min(255, Math.round(g)));
          img[px + 2] = Math.max(0, Math.min(255, Math.round(b)));
          img[px + 3] = Math.min(242, Math.round(115 + intensity * 125 + (isBattlefront ? 20 : 0)));
        } else {
          img[px + 3] = 0;
        }
      }
    }

    this.oozeCtx.putImageData(this.oozeImageData, 0, 0);
    this._refreshOozeTexture();

    this._lastPackedOoze = packedOoze;
    this._lastFacArr = facArr;

    // Throttled 3D extruded goo volume rebuild (every 1200ms) with 1D RLE + zero inner-loop trig
    if (this.ready && this.terrain3D && this.map.getSource('ooze-3d-src')) {
      this._rebuildOoze3D(false);
    }

    return counts;
  }

  _rebuildOoze3D(force = false) {
    if (!this.ready || !this.terrain3D || !this.map.getSource('ooze-3d-src')) return;
    const packedOoze = this._lastPackedOoze;
    const facArr = this._lastFacArr;
    if (!packedOoze || !facArr) return;

    const now = performance.now();
    if (!force && now - this._lastOoze3DAt < OOZE_3D_THROTTLE_MS) return;
    this._lastOoze3DAt = now;

    const W = this.W;
    const H = this.H;
    const lngLUT = this.lngLUT;
    const latLUT = this.latLUT;
    const factionColors = this.factionColors;
    const features3D = [];
    const step = 2;

    for (let y = 0; y < H; y += step) {
      const yEnd = y + step < H ? y + step : H;
      const latTop = latLUT[y];
      const latBot = latLUT[yEnd];

      let runFac = 0;
      let runTier = -1;
      let runStartX = 0;

      for (let x = 0; x < W; x += step) {
        const xEnd = x + step < W ? x + step : W;
        let maxByte = 0;
        let domFac = 0;

        for (let yy = y; yy < yEnd; yy++) {
          const r = yy * W;
          for (let xx = x; xx < xEnd; xx++) {
            const idx = r + xx;
            const b = packedOoze[idx];
            if (b > maxByte && facArr[idx] > 0) {
              maxByte = b;
              domFac = facArr[idx];
            }
          }
        }

        let fac = 0;
        let tier = -1;
        if (maxByte > 8 && domFac > 0) {
          fac = domFac;
          tier = Math.min(5, Math.floor(((maxByte - 9) * 6) / 247));
        }

        if (fac !== runFac || tier !== runTier) {
          if (runFac > 0) {
            const lng1 = lngLUT[runStartX];
            const lng2 = lngLUT[x];
            features3D.push({
              type: 'Feature',
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [lng1, latTop],
                    [lng2, latTop],
                    [lng2, latBot],
                    [lng1, latBot],
                    [lng1, latTop]
                  ]
                ]
              },
              properties: {
                color: factionColors[runFac] || '#38bdf8',
                h: OOZE_TIER_H[runTier]
              }
            });
          }
          runFac = fac;
          runTier = tier;
          runStartX = x;
        }
      }

      if (runFac > 0) {
        const lng1 = lngLUT[runStartX];
        const lng2 = lngLUT[W];
        features3D.push({
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [lng1, latTop],
                [lng2, latTop],
                [lng2, latBot],
                [lng1, latBot],
                [lng1, latTop]
              ]
            ]
          },
          properties: {
            color: factionColors[runFac] || '#38bdf8',
            h: OOZE_TIER_H[runTier]
          }
        });
      }
    }

    this.map.getSource('ooze-3d-src').setData({ type: 'FeatureCollection', features: features3D });
  }

  renderHubs(hubs, factions) {
    this.lastRenderState.hubs = hubs;
    this.lastRenderState.factions = factions;
    if (!this.ready || !this.map.getSource('hubs-src')) return;

    const features = (hubs || []).map((h) => {
      const coords =
        Number.isFinite(h.lng) && Number.isFinite(h.lat) ? [h.lng, h.lat] : this.gridToLngLat(h.x, h.y);
      const owner = h.ownerFactionId && factions[h.ownerFactionId] ? factions[h.ownerFactionId] : null;
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords },
        properties: {
          id: h.id,
          label: owner ? `${h.name} [${owner.name}]` : `${h.name}`,
          color: owner ? owner.color : '#fbbf24'
        }
      };
    });
    this.map.getSource('hubs-src').setData({ type: 'FeatureCollection', features });
  }

  renderCrates(crates) {
    this.lastRenderState.crates = crates || [];
    if (!this.ready || !this.map.getSource('crates-src')) return;

    const ptFeatures = [];
    const pillarFeatures = [];
    const beamFeatures = [];
    for (const c of crates || []) {
      const coords = this.gridToLngLat(c.x, c.y);
      const isContested = c.status === 'contested';
      const crateColor = isContested ? '#fb7185' : '#fbbf24';
      const statusLabel = isContested
        ? `📦 CONTESTED ⚔️`
        : c.status === 'ready'
          ? `📦 READY +$${c.credits || 150}`
          : `📦 CRATE (${c.controlPct || 0}% / 75%)`;
      ptFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords },
        properties: {
          id: c.id,
          label: statusLabel,
          color: crateColor
        }
      });
      pillarFeatures.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(c.x, c.y, 0.78)] },
        properties: {
          id: c.id,
          color: crateColor,
          h: isContested ? 2.6 : 2.35
        }
      });
      beamFeatures.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(c.x, c.y, 0.28)] },
        properties: {
          id: c.id,
          color: crateColor,
          hBase: 2.2,
          h: isContested ? 13.5 : 12.0
        }
      });
    }
    this.map.getSource('crates-src').setData({ type: 'FeatureCollection', features: ptFeatures });
    if (this.map.getSource('crates-3d-src')) {
      this.map.getSource('crates-3d-src').setData({ type: 'FeatureCollection', features: pillarFeatures });
    }
    if (this.map.getSource('crates-beam-src')) {
      this.map.getSource('crates-beam-src').setData({ type: 'FeatureCollection', features: beamFeatures });
    }
  }

  renderJammers(jammers) {
    this.lastRenderState.jammers = jammers || [];
    if (!this.ready || !this.map.getSource('jammers-src')) return;

    const features = (jammers || []).map((j) => ({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [this._gridCircleCoords(j.x, j.y, j.radius || 16, 48)] },
      properties: { id: j.id, factionId: j.factionId }
    }));
    this.map.getSource('jammers-src').setData({ type: 'FeatureCollection', features });
  }

  renderTroopers(troopers, factions) {
    this.lastRenderState.troopers = troopers || [];
    if (factions) this.lastRenderState.factions = factions;
    if (!this.ready || !this.map.getSource('troopers-src')) return;

    const facMap = factions || this.lastRenderState.factions || {};
    const features = [];
    for (const t of troopers || []) {
      if (t.x == null || t.y == null) continue;
      const col = facMap[t.faction_id]?.color || '#38bdf8';
      const isSelf = this.cameraMode === 'ground' && String(t.id) === String(this.povTargetId);
      const isDark = Boolean(t.stealth);
      const hasPass = Boolean(t.hasSwarmPass);
      const rawHandle = String(t.handle || 'Trooper');
      const label = hasPass ? (rawHandle.startsWith('⭐') ? rawHandle : `⭐ ${rawHandle}`) : rawHandle;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: this.gridToLngLat(t.x, t.y) },
        properties: {
          id: t.id,
          hasSwarmPass: hasPass,
          label,
          color: isDark ? (t.detected ? '#f43f5e' : '#94a3b8') : col,
          opacity: isDark ? (t.detected ? 0.95 : 0.42) : 1.0,
          strokeColor: t.detected ? '#fef08a' : hasPass ? '#fbbf24' : isSelf ? '#ffffff' : isDark ? col : '#060a12',
          strokeWidth: hasPass ? 2.0 : 1.2
        }
      });
    }
    this.map.getSource('troopers-src').setData({ type: 'FeatureCollection', features });

    if (this.cameraMode === 'ground' && this._isTrooperId(this.povTargetId)) {
      this._updateGroundFollow(troopers || []);
    }
  }

  updateSafezone(sz) {
    this.lastRenderState.safezone = sz;
    if (!this.ready || !this.map.getSource('safezone-src')) return;
    if (!sz) {
      this.map.getSource('safezone-src').setData(emptyFC());
      return;
    }

    const color = sz.phase === 'SHOWDOWN' ? '#f43f5e' : sz.phase === 'CLOSING' ? '#f59e0b' : '#22c55e';
    const ring = this._gridCircleCoords(sz.x, sz.y, sz.radius, 64);

    this.map.getSource('safezone-src').setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring] },
          properties: { color, phase: sz.phase }
        }
      ]
    });
  }

  renderStreamers(streamers, factions) {
    this.lastRenderState.streamers = streamers;
    this.lastRenderState.factions = factions;
    if (!this.ready || !this.map.getSource('streamers-src')) return;

    const now = Date.now();
    const pointFeatures = [];
    const spireFeatures = [];
    const waypointFeatures = [];
    const hideSelfSpire = this.cameraMode === 'ground' && this.povTargetId != null;

    for (const p of streamers || []) {
      const col = factions[p.faction_id]?.color || '#ffffff';
      const coords = this.gridToLngLat(p.x, p.y);
      const isLive = Boolean(p.isLive || p.presence === 'live' || p.is_bot);
      const isPovSelf = hideSelfSpire && String(p.id) === String(this.povTargetId);

      const isHijacked = Boolean(p.gooHijackedByFactionId && p.gooHijackedUntil && now < p.gooHijackedUntil);
      const hijackCol = isHijacked ? factions[p.gooHijackedByFactionId]?.color || '#f43f5e' : null;

      let haloColor = isLive ? (p.irlLinked ? '#fbbf24' : '#e2e8f0') : '#475569';
      if (isHijacked) haloColor = hijackCol;
      if (isLive && p.rebelActive) haloColor = '#f97316';
      if (isLive && p.stolenFlags?.length > 0) haloColor = '#f59e0b';
      if (isLive && p.speedBoostUntil && now < p.speedBoostUntil) {
        haloColor = p.speedMult > 1 ? '#38bdf8' : '#ff2a6d';
      }

      let label;
      if (isPovSelf) {
        label = '';
      } else if (p.isDecoy) {
        label = `👻 DECOY: ${p.handle}`;
      } else if (isLive) {
        const icon = isHijacked ? '⛓️' : p.rebelActive ? '☄️' : p.hasFlag ? '🚩' : '⏳';
        const trophyMark = p.stolenFlags?.length ? ` 🏆${p.stolenFlags.length}` : '';
        const irlMark = p.irlLinked ? ' 📡' : '';
        const encMark = p.encircledLabel === 'SURROUNDED' ? ' ⚡' : '';
        label = `● ${p.handle} ${icon}${trophyMark}${irlMark}${encMark}`;
      } else {
        label = `💤 ${p.handle}`;
      }

      pointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords },
        properties: {
          id: p.id,
          isLive,
          color: col,
          haloColor: isPovSelf ? '#38bdf8' : haloColor,
          coreOpacity: isPovSelf ? 0.85 : isLive ? 1.0 : 0.45,
          haloOpacity: isPovSelf ? 0.95 : isLive ? 0.95 : 0.3,
          textColor: isLive ? '#f8fafc' : '#94a3b8',
          textOpacity: isPovSelf ? 0 : isLive ? 1.0 : 0.65,
          label
        }
      });

      // Skip own towering 3D spire in First-Person Ground POV so it doesn't block the forward horizon!
      if (!isPovSelf) {
        const spireH = isLive
          ? Math.min(
              2.6,
              1.7 +
                (p.hasFlag ? 0.35 : 0) +
                Math.min(0.35, (p.stolenFlags?.length || 0) * 0.18) +
                (p.irlLinked ? 0.15 : 0) +
                (p.rebelActive ? 0.25 : 0)
            )
          : 0.45;

        spireFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(p.x, p.y, isLive ? 0.72 : 0.6)] },
          properties: {
            id: p.id,
            isLive,
            color: isLive && p.rebelActive ? '#f97316' : col,
            h: Number(spireH.toFixed(2))
          }
        });
      }

      if (p.targetX != null && p.targetY != null) {
        waypointFeatures.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [coords, this.gridToLngLat(p.targetX, p.targetY)]
          },
          properties: { color: col }
        });
      }
    }

    this.map.getSource('streamers-src').setData({ type: 'FeatureCollection', features: pointFeatures });
    this.map.getSource('waypoints-src').setData({ type: 'FeatureCollection', features: waypointFeatures });
    if (this.map.getSource('streamers-3d-src')) {
      this.map.getSource('streamers-3d-src').setData({ type: 'FeatureCollection', features: spireFeatures });
    }

    if (this.cameraMode === 'ground' && !this._isTrooperId(this.povTargetId)) {
      this._updateGroundFollow(streamers || []);
    }
  }

  renderLinks(links, factions) {
    this.lastRenderState.links = links;
    if (!this.ready || !this.map.getSource('links-src')) return;

    const features = (links || []).map((l) => ({
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [this.gridToLngLat(l.x1, l.y1), this.gridToLngLat(l.x2, l.y2)]
      },
      properties: { color: factions[l.factionId]?.color || '#38bdf8' }
    }));
    this.map.getSource('links-src').setData({ type: 'FeatureCollection', features });
  }

  renderClashes(clashes, streamers) {
    this.lastRenderState.clashes = clashes;
    if (!this.ready || !this.map.getSource('clashes-src')) return;

    const features = [];
    for (const c of clashes || []) {
      const a = (streamers || []).find((s) => s.id === c.aId);
      const b = (streamers || []).find((s) => s.id === c.bId);
      if (!a || !b) continue;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: this.gridToLngLat(mx, my) },
        properties: {
          id: c.id,
          color: c.isTrueIrl ? '#fbbf24' : '#ff2a6d',
          label: `${c.isTrueIrl ? '🔥 IRL' : '⚔️'} ${c.aHandle} vs ${c.bHandle}`
        }
      });
    }
    this.map.getSource('clashes-src').setData({ type: 'FeatureCollection', features });
  }

  setWallPreview(startObjOrNull) {
    this.wallPreviewStart = startObjOrNull || null;
    if (!startObjOrNull) {
      this.wallPreviewStartCoords = null;
      if (this.ready) {
        if (this.map.getSource('wall-preview-src')) {
          this.map.getSource('wall-preview-src').setData(emptyFC());
        }
        this.map.getCanvas().style.cursor = '';
      }
      return;
    }

    const coords =
      Number.isFinite(startObjOrNull.lng) && Number.isFinite(startObjOrNull.lat)
        ? [startObjOrNull.lng, startObjOrNull.lat]
        : this.gridToLngLat(startObjOrNull.x, startObjOrNull.y);
    this.wallPreviewStartCoords = coords;

    if (!this.ready || !this.map.getSource('wall-preview-src')) return;
    this.map.getSource('wall-preview-src').setData({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: coords }, properties: { role: 'start' } }]
    });
  }

  renderStructures(structures, factions) {
    this.lastRenderState.structures = structures;
    if (!this.ready || !this.map.getSource('structures-src')) return;

    const tagMap = {
      turret: 'TUR',
      beacon: 'BCN',
      shield_dome: 'DOME',
      mesh_node: 'MESH',
      // Legacy aliases
      nullifier: 'TUR',
      shield: 'DOME',
      sprayer: 'BCN',
      relay: 'MESH'
    };

    const pointFeatures = [];
    const wallFeatures = [];
    const wall3DFeatures = [];
    const tower3DFeatures = [];
    const dome3DFeatures = [];
    const radiiFeatures = [];

    for (const s of structures || []) {
      const col = factions[s.factionId]?.color || '#ffffff';
      const structKey = this._structureKey(s);

      if (s.type === 'wall') {
        const x2 = s.x2 != null ? s.x2 : s.x + 1;
        const y2 = s.y2 != null ? s.y2 : s.y;
        const p1 = this.gridToLngLat(s.x, s.y);
        const p2 = this.gridToLngLat(x2, y2);

        const hasHp = Number.isFinite(s.hp) && Number.isFinite(s.maxHp) && s.maxHp > 0;
        const hpRatio = hasHp ? Math.max(0, Math.min(1, s.hp / s.maxHp)) : 1;
        const isDamaged = hasHp && s.hp < s.maxHp;

        let baseColor = '#334155';
        let crestColor = col;
        let body2DColor = '#94a3b8';

        if (isDamaged) {
          if (hpRatio <= 0.45) {
            baseColor = '#451a1a';
            crestColor = '#ef4444';
            body2DColor = '#7f1d1d';
          } else {
            baseColor = '#422006';
            crestColor = '#f59e0b';
            body2DColor = '#92400e';
          }
        }

        const baseH = Number((0.95 + hpRatio * 0.35).toFixed(2));
        const crestH = Number((0.22 + hpRatio * 0.16).toFixed(2));

        wallFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [p1, p2] },
          properties: { structKey, color: crestColor, bodyColor: body2DColor }
        });

        // Dual-layer 3D wall: dark fortified concrete base + glowing faction/damage crest cap
        wall3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridWallRibbonPolygon(s.x, s.y, x2, y2, 0.85)] },
          properties: { structKey, color: baseColor, hBase: 0, h: baseH }
        });
        wall3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridWallRibbonPolygon(s.x, s.y, x2, y2, 0.56)] },
          properties: { structKey, color: crestColor, hBase: baseH, h: Number((baseH + crestH).toFixed(2)) }
        });
        continue;
      }

      const t = s.type;
      const accentColor =
        t === 'shield_dome' || t === 'shield'
          ? '#38bdf8'
          : t === 'beacon'
            ? '#22d3ee'
            : t === 'mesh_node'
              ? '#fbbf24'
              : col;
      const strokeColor = t === 'mesh_node' ? '#fbbf24' : t === 'shield_dome' ? '#38bdf8' : '#060a12';

      pointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: this.gridToLngLat(s.x, s.y) },
        properties: {
          structKey,
          type: t,
          tag: tagMap[t] || String(t || 'STR').toUpperCase(),
          color: t === 'mesh_node' ? '#fbbf24' : col,
          accentColor,
          strokeColor
        }
      });

      if (t === 'shield_dome' || t === 'shield') {
        const rad = Number.isFinite(s.radius) && s.radius > 0 ? s.radius : 7;
        const domeRing = this._gridCircleCoords(s.x, s.y, rad, 36);
        radiiFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [domeRing] },
          properties: { color: '#38bdf8', fillOpacity: 0.16, lineOpacity: 0.85 }
        });
        dome3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [domeRing] },
          properties: { structKey, color: '#38bdf8', h: 0.82 }
        });
        // Central shield emitter pylon
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.58)] },
          properties: { structKey, color: '#38bdf8', hBase: 0, h: 1.2 }
        });
      } else if (t === 'beacon' || t === 'sprayer') {
        const rad = Number.isFinite(s.radius) && s.radius > 0 ? s.radius : 5.5;
        const pulseRing = this._gridCircleCoords(s.x, s.y, rad, 32);
        radiiFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [pulseRing] },
          properties: { color: '#22d3ee', fillOpacity: 0.09, lineOpacity: 0.78 }
        });
        // Slim cyan-tipped beacon spire
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.65)] },
          properties: { structKey, color: col, hBase: 0, h: 0.75 }
        });
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.42)] },
          properties: { structKey, color: '#22d3ee', hBase: 0.75, h: 1.65 }
        });
      } else if (t === 'turret' || t === 'nullifier') {
        // Armored turret pedestal + faction barrel spire
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.82)] },
          properties: { structKey, color: '#1e293b', hBase: 0, h: 0.55 }
        });
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.54)] },
          properties: { structKey, color: col, hBase: 0.55, h: 1.48 }
        });
      } else if (t === 'mesh_node' || t === 'relay') {
        // Gold outpost beacon
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.8)] },
          properties: { structKey, color: col, hBase: 0, h: 0.6 }
        });
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.52)] },
          properties: { structKey, color: '#fbbf24', hBase: 0.6, h: 1.78 }
        });
      } else {
        tower3DFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [this._gridHexPolygon(s.x, s.y, 0.62)] },
          properties: { structKey, color: col, hBase: 0, h: 1.2 }
        });
      }
    }

    this.map.getSource('structures-src').setData({ type: 'FeatureCollection', features: pointFeatures });
    if (this.map.getSource('structures-radii-src')) {
      this.map.getSource('structures-radii-src').setData({ type: 'FeatureCollection', features: radiiFeatures });
    }
    if (this.map.getSource('walls-src')) {
      this.map.getSource('walls-src').setData({ type: 'FeatureCollection', features: wallFeatures });
    }
    if (this.map.getSource('walls-3d-src')) {
      this.map.getSource('walls-3d-src').setData({ type: 'FeatureCollection', features: wall3DFeatures });
    }
    if (this.map.getSource('towers-3d-src')) {
      this.map.getSource('towers-3d-src').setData({ type: 'FeatureCollection', features: tower3DFeatures });
    }
    if (this.map.getSource('domes-3d-src')) {
      this.map.getSource('domes-3d-src').setData({ type: 'FeatureCollection', features: dome3DFeatures });
    }
  }

  spawnChatPulse(gx, gy, color) {
    if (gx == null || gy == null || this.activePulses.length > 24) return;
    this.activePulses.push({
      coords: this.gridToLngLat(gx, gy),
      color: color || '#38bdf8',
      createdAt: performance.now()
    });
    this._pulsesDirty = true;
    this._ensureAnimLoop();
  }

  spawnEffect(evOrX, yArg = null, typeArg = null, colorArg = null) {
    const ev =
      evOrX && typeof evOrX === 'object'
        ? evOrX
        : typeof evOrX === 'number'
          ? { x: evOrX, y: yArg, type: typeArg || 'waypoint', color: colorArg }
          : null;
    if (!ev || !ev.type) return;
    if (this.activeEffects.length > 48) return;

    const now = performance.now();
    const type = ev.type;
    const gx = Number.isFinite(ev.x)
      ? ev.x
      : this._frontierCentroidGrid
        ? this._frontierCentroidGrid.x
        : this.W * 0.5;
    const gy = Number.isFinite(ev.y)
      ? ev.y
      : this._frontierCentroidGrid
        ? this._frontierCentroidGrid.y
        : this.H * 0.5;
    const baseR = Number.isFinite(ev.radius) && ev.radius > 0 ? ev.radius : 0;
    const c = ev.color;

    const pushWave = ({ delay = 0, dur = 900, rStart = 0.8, rEnd = 9, color = '#38bdf8', fillAlpha = 0.22, lineWidth = 3.2, steps = 36 }) => {
      this.activeEffects.push({
        gx,
        gy,
        startAt: now + delay,
        dur,
        rStart,
        rEnd,
        color,
        fillAlpha,
        lineWidth,
        steps
      });
    };

    if (type === 'wall_breach') {
      const r = Math.max(7, baseR || 9);
      pushWave({ delay: 0, dur: 900, rStart: 0.8, rEnd: r, color: '#f97316', fillAlpha: 0.28, lineWidth: 4.0 });
      pushWave({ delay: 140, dur: 820, rStart: 0.5, rEnd: r * 0.78, color: '#ef4444', fillAlpha: 0.22, lineWidth: 3.2 });
    } else if (type === 'rebel_drop') {
      const r = Math.max(8, baseR || 11);
      pushWave({ delay: 0, dur: 1100, rStart: 0.6, rEnd: r, color: '#fbbf24', fillAlpha: 0.34, lineWidth: 4.2 });
      pushWave({ delay: 110, dur: 950, rStart: 0.5, rEnd: r * 0.74, color: c || '#f97316', fillAlpha: 0.24, lineWidth: 3.0 });
    } else if (type === 'betrayal') {
      const r = Math.max(8, baseR || 10);
      pushWave({ delay: 0, dur: 1050, rStart: 0.8, rEnd: r, color: '#f59e0b', fillAlpha: 0.26, lineWidth: 3.6 });
      pushWave({ delay: 160, dur: 920, rStart: 0.6, rEnd: r * 0.82, color: '#dc2626', fillAlpha: 0.22, lineWidth: 3.4 });
    } else if (type === 'blast') {
      const r = Math.max(6, baseR || 8.5);
      pushWave({ delay: 0, dur: 760, rStart: 0.6, rEnd: r, color: c || '#f43f5e', fillAlpha: 0.34, lineWidth: 4.0 });
    } else if (type === 'boost') {
      const r = Math.max(5, baseR || 7);
      pushWave({ delay: 0, dur: 850, rStart: 0.6, rEnd: r, color: '#10b981', fillAlpha: 0.2, lineWidth: 3.0 });
      pushWave({ delay: 130, dur: 780, rStart: 0.4, rEnd: r * 0.72, color: c || '#22d3ee', fillAlpha: 0.16, lineWidth: 2.6 });
    } else if (type === 'showdown') {
      const r = Math.max(10, baseR || 14);
      pushWave({ delay: 0, dur: 1350, rStart: 1.0, rEnd: r, color: '#fbbf24', fillAlpha: 0.22, lineWidth: 3.8 });
      pushWave({ delay: 200, dur: 1200, rStart: 0.8, rEnd: r * 0.82, color: '#f43f5e', fillAlpha: 0.2, lineWidth: 3.4 });
      pushWave({ delay: 400, dur: 1050, rStart: 0.6, rEnd: r * 0.62, color: '#fbbf24', fillAlpha: 0.16, lineWidth: 2.8 });
    } else if (type === 'waypoint') {
      const r = Math.max(2.6, baseR || 3.4);
      pushWave({ delay: 0, dur: 620, rStart: 0.35, rEnd: r, color: c || '#22d3ee', fillAlpha: 0.14, lineWidth: 2.6, steps: 28 });
      pushWave({ delay: 90, dur: 500, rStart: 0.2, rEnd: r * 0.58, color: '#a5f3fc', fillAlpha: 0.1, lineWidth: 1.8, steps: 24 });
    } else if (type === 'frontier_expand') {
      const r = Math.max(35, baseR || 55);
      pushWave({ delay: 0, dur: 1600, rStart: 4, rEnd: r, color: '#67e8f9', fillAlpha: 0.14, lineWidth: 4.6, steps: 56 });
      pushWave({ delay: 180, dur: 1450, rStart: 2, rEnd: r * 0.86, color: '#ffffff', fillAlpha: 0.08, lineWidth: 2.8, steps: 56 });
    } else {
      const r = Math.max(6, baseR || 8);
      pushWave({ delay: 0, dur: 850, rStart: 0.8, rEnd: r, color: c || '#38bdf8', fillAlpha: 0.2, lineWidth: 3.0 });
    }

    this._effectsDirty = true;
    this._ensureAnimLoop();
  }

  _ensureAnimLoop() {
    if (this._animFrameId !== null) return;
    const step = () => {
      if (this.activePulses.length === 0 && this.activeEffects.length === 0) {
        this._animFrameId = null;
        if (this.ready) {
          if (this._pulsesDirty && this.map.getSource('pulses-src')) {
            this.map.getSource('pulses-src').setData(emptyFC());
            this._pulsesDirty = false;
          }
          if (this._effectsDirty && this.map.getSource('vfx-src')) {
            this.map.getSource('vfx-src').setData(emptyFC());
            this._effectsDirty = false;
          }
        }
        return;
      }
      this._animFrameId = requestAnimationFrame(step);
      this._tickAnimations();
    };
    this._animFrameId = requestAnimationFrame(step);
  }

  _tickAnimations() {
    if (!this.ready) return;
    const now = performance.now();

    if (this._pulsesDirty && this.map.getSource('pulses-src')) {
      const features = [];
      for (let i = this.activePulses.length - 1; i >= 0; i--) {
        const p = this.activePulses[i];
        const age = (now - p.createdAt) / 750;
        if (age >= 1) {
          this.activePulses.splice(i, 1);
        } else {
          features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: p.coords },
            properties: {
              radius: 5 + age * 22,
              opacity: Number((0.9 * (1 - age)).toFixed(2)),
              color: p.color
            }
          });
        }
      }
      this.map.getSource('pulses-src').setData({ type: 'FeatureCollection', features });
      if (this.activePulses.length === 0) this._pulsesDirty = false;
    }

    if (this._effectsDirty && this.map.getSource('vfx-src')) {
      const vfxFeatures = [];
      for (let i = this.activeEffects.length - 1; i >= 0; i--) {
        const fx = this.activeEffects[i];
        if (now < fx.startAt) continue;
        const age = (now - fx.startAt) / fx.dur;
        if (age >= 1) {
          this.activeEffects.splice(i, 1);
          continue;
        }
        // Smooth ease-out expansion
        const eased = 1 - Math.pow(1 - age, 2.2);
        const curRadius = fx.rStart + (fx.rEnd - fx.rStart) * eased;
        const fade = Math.max(0, 1 - age);
        const ring = this._gridCircleCoords(fx.gx, fx.gy, curRadius, fx.steps || 36);
        vfxFeatures.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring] },
          properties: {
            color: fx.color,
            opacity: Number((0.95 * fade).toFixed(2)),
            fillOpacity: Number((fx.fillAlpha * fade * fade).toFixed(3)),
            lineWidth: Number((fx.lineWidth * (0.55 + 0.45 * fade)).toFixed(2))
          }
        });
      }
      this.map.getSource('vfx-src').setData({ type: 'FeatureCollection', features: vfxFeatures });
      if (this.activeEffects.length === 0) this._effectsDirty = false;
    }
  }

  // --- Dual-Perspective Camera: First-Person Ground POV vs Bird's-Eye Map ---
  _notifyCamera() {
    if (typeof this.onCameraUpdate === 'function') {
      this.onCameraUpdate({
        mode: this.cameraMode,
        bearing: this.map.getBearing(),
        pitch: this.map.getPitch(),
        targetId: this.povTargetId
      });
    }
  }

  _applyGroundSky(isGround) {
    if (!this.ready || typeof this.map.setSky !== 'function') return;
    try {
      if (isGround) {
        this.map.setSky({
          'sky-color': '#030816',
          'sky-horizon-blend': 0.68,
          'horizon-color': '#10284d',
          'horizon-fog-blend': 0.8,
          'fog-color': '#061022',
          'fog-ground-blend': 0.45
        });
      } else {
        this.map.setSky({
          'sky-color': '#060a12',
          'sky-horizon-blend': 0.4,
          'horizon-color': '#0b1529',
          'horizon-fog-blend': 0.25,
          'fog-color': '#060a12',
          'fog-ground-blend': 0.1
        });
      }
    } catch {
      // ignore if style does not support sky
    }
  }

  _getGroundPadding() {
    const h = this.map.getContainer()?.clientHeight || window.innerHeight || 800;
    // Shift camera anchor into the lower third so ~70% of the screen is forward horizon!
    return { top: Math.round(h * 0.42), bottom: 0, left: 0, right: 0 };
  }

  _shortestAngleLerp(fromDeg, toDeg, t) {
    let diff = ((toDeg - fromDeg + 540) % 360) - 180;
    return fromDeg + diff * t;
  }

  _findPovTarget(listOverride = null) {
    if (this.povTargetId == null) return null;
    const idStr = String(this.povTargetId);
    if (listOverride) {
      const hit = listOverride.find((s) => String(s.id) === idStr);
      if (hit) return hit;
    }
    const fromStreamers = (this.lastRenderState.streamers || []).find((s) => String(s.id) === idStr);
    if (fromStreamers) return fromStreamers;
    return (this.lastRenderState.troopers || []).find((t) => String(t.id) === idStr) || null;
  }

  _refreshPovCone() {
    if (!this.ready || !this.map.getSource('pov-cone-src')) return;
    if (this.cameraMode !== 'ground' || this.povTargetId == null) {
      this.map.getSource('pov-cone-src').setData(emptyFC());
      return;
    }
    const target = this._findPovTarget();
    if (!target || target.x == null || target.y == null) {
      this.map.getSource('pov-cone-src').setData(emptyFC());
      return;
    }
    const facColor = (this.lastRenderState.factions || {})[target.faction_id]?.color || '#38bdf8';
    const bearingRad = (this.povBearing * Math.PI) / 180;
    const halfSpread = (28 * Math.PI) / 180;
    const coneLen = 4.2;
    const origin = this.gridToLngLat(target.x, target.y);
    const ring = [origin];
    for (let i = -3; i <= 3; i++) {
      const a = bearingRad + (i / 3) * halfSpread;
      // Grid coordinates: +x is East (sin), -y is North (-cos)
      const gx = target.x + Math.sin(a) * coneLen;
      const gy = target.y - Math.cos(a) * coneLen;
      ring.push(this.gridToLngLat(gx, gy));
    }
    ring.push(origin);
    this.map.getSource('pov-cone-src').setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring] },
          properties: { color: facColor }
        }
      ]
    });
  }

  _updateGroundFollow(entities) {
    if (!this.ready || this.cameraMode !== 'ground' || this.povTargetId == null) return;
    const nowWall = Date.now();
    if (this._userInteracting || nowWall < this._groundTransitionUntil) return;

    const target = this._findPovTarget(entities);
    if (!target || target.x == null || target.y == null) return;

    // Auto-align look direction toward movement/waypoint unless user is manually looking around
    if (nowWall > this.povUserLookUntil) {
      let dx = 0;
      let dy = 0;
      if (target.targetX != null && target.targetY != null) {
        dx = target.targetX - target.x;
        dy = target.targetY - target.y;
      } else if (this._lastPovPos) {
        dx = target.x - this._lastPovPos.x;
        dy = target.y - this._lastPovPos.y;
      }
      if (Math.hypot(dx, dy) > 0.08) {
        const travelDeg = (Math.atan2(dx, -dy) * 180) / Math.PI;
        this.povBearing = this._shortestAngleLerp(this.povBearing, travelDeg, 0.35);
      }
    }
    this._lastPovPos = { x: target.x, y: target.y };

    const center = this.gridToLngLat(target.x, target.y);
    const curCenter = this.map.getCenter();
    const distDeg = Math.hypot(center[0] - curCenter.lng, center[1] - curCenter.lat);
    const curBearing = this.map.getBearing();
    const bearingDelta = Math.abs(((this.povBearing - curBearing + 540) % 360) - 180);

    if (distDeg >= 0.0002 || bearingDelta >= 0.5) {
      this.map.easeTo({
        center,
        bearing: this.povBearing,
        pitch: Math.max(75, Math.min(82, this.map.getPitch() || 80)),
        zoom: Math.max(8.6, Math.min(12.5, this.map.getZoom() || 10.2)),
        padding: this._getGroundPadding(),
        duration: 420,
        easing: (t) => t
      });
    }
    this._refreshPovCone();
    this._notifyCamera();
  }

  getCameraMode() {
    return this.cameraMode;
  }

  getPovTargetId() {
    return this.povTargetId;
  }

  isGroundLocked() {
    return this.groundLocked;
  }

  setCameraMode(mode, { targetId = null, target: targetHint = null, immediate = false, headingDeg = null, locked = false } = {}) {
    if (mode === 'ground') {
      this.pendingView = null;
      this.povTargetId = targetId ?? targetHint?.id ?? null;
      const target = this._findPovTarget() || targetHint;
      this.cameraMode = 'ground';
      this.groundLocked = Boolean(locked);

      if (!this.groundLocked) {
        this.map.setMinZoom(1.5);
        this.map.setMinPitch(0);
      }

      if (!this.terrain3D) {
        this.terrain3D = true;
        for (const id of LAYER_IDS_3D) {
          if (this.ready && this.map.getLayer(id)) {
            this.map.setLayoutProperty(id, 'visibility', 'visible');
          }
        }
        this._rebuildOoze3D(true);
      }

      if (headingDeg != null && Number.isFinite(headingDeg)) {
        this.povBearing = headingDeg;
      } else if (target && target.targetX != null && target.targetY != null) {
        this.povBearing = (Math.atan2(target.targetX - target.x, -(target.targetY - target.y)) * 180) / Math.PI;
      } else if (target && this.lastRenderState.safezone) {
        const sz = this.lastRenderState.safezone;
        this.povBearing = (Math.atan2(sz.x - target.x, -(sz.y - target.y)) * 180) / Math.PI;
      }

      this._applyGroundSky(true);
      if (this.lastRenderState.streamers) {
        this.renderStreamers(this.lastRenderState.streamers, this.lastRenderState.factions || {});
      }

      const applyGroundLockConstraints = () => {
        if (this.cameraMode === 'ground' && this.groundLocked) {
          this.map.setMinZoom(8.8);
          this.map.setMinPitch(70);
        }
      };

      if (target && target.x != null && target.y != null) {
        const opts = {
          center: this.gridToLngLat(target.x, target.y),
          zoom: 10.2,
          pitch: 80,
          bearing: this.povBearing,
          padding: this._getGroundPadding()
        };
        if (immediate) {
          this._groundTransitionUntil = 0;
          this.map.jumpTo(opts);
          applyGroundLockConstraints();
        } else {
          this._groundTransitionUntil = Date.now() + 1000;
          this.map.flyTo({ ...opts, duration: 950, essential: true });
          if (this.groundLocked) {
            this.map.once('moveend', applyGroundLockConstraints);
          }
        }
      } else if (immediate && this.groundLocked) {
        applyGroundLockConstraints();
      }
      this._refreshPovCone();
      this._notifyCamera();
      return 'ground';
    }

    // Return to Satellite / Weather-Balloon Tactical Overview
    const wasGround = this.cameraMode === 'ground';
    this.cameraMode = 'birdseye';
    this.groundLocked = false;
    this._groundTransitionUntil = 0;
    this.povTargetId = null;
    this._lastPovPos = null;
    this.map.setMinZoom(1.5);
    this.map.setMinPitch(0);
    this._applyGroundSky(false);
    this._refreshPovCone();

    if (this.lastRenderState.streamers) {
      this.renderStreamers(this.lastRenderState.streamers, this.lastRenderState.factions || {});
    }

    if (wasGround) {
      const opts = {
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
        pitch: this.terrain3D ? 50 : 0,
        bearing: this.defaultView?.bearing || -8,
        zoom: Math.min(5.2, Math.max(3.8, this.defaultView?.zoom || 4.3))
      };
      if (immediate) this.map.jumpTo(opts);
      else this.map.easeTo({ ...opts, duration: 850 });
    }
    this._notifyCamera();
    return 'birdseye';
  }

  rotateGroundView(deltaDeg) {
    if (this.cameraMode !== 'ground') return;
    this.povUserLookUntil = Date.now() + 3500;
    this.povBearing = this.map.getBearing() + deltaDeg;
    this.map.easeTo({
      bearing: this.povBearing,
      duration: 180,
      easing: (t) => t
    });
    this._refreshPovCone();
    this._notifyCamera();
  }

  getForwardGridTarget(stepCells = 1.5) {
    const target = this._findPovTarget();
    if (!target || target.x == null || target.y == null) return null;
    const bearingRad = (this.map.getBearing() * Math.PI) / 180;
    const fx = Math.max(1, Math.min(this.W - 2, Number((target.x + Math.sin(bearingRad) * stepCells).toFixed(4))));
    const fy = Math.max(1, Math.min(this.H - 2, Number((target.y - Math.cos(bearingRad) * stepCells).toFixed(4))));
    const [lng, lat] = this.gridToLngLat(fx, fy);
    return { x: fx, y: fy, lat, lng };
  }

  // --- 3D Camera & View Controls ---
  toggle3D() {
    if (this.cameraMode === 'ground') {
      // Ground POV always stays in 3D
      return true;
    }
    this.terrain3D = !this.terrain3D;
    const vis = this.terrain3D ? 'visible' : 'none';
    for (const id of LAYER_IDS_3D) {
      if (this.ready && this.map.getLayer(id)) {
        this.map.setLayoutProperty(id, 'visibility', vis);
      }
    }
    if (this.terrain3D) {
      this._rebuildOoze3D(true);
    }
    this.map.easeTo({ pitch: this.terrain3D ? 56 : 0, bearing: this.terrain3D ? -10 : 0, duration: 550 });
    return this.terrain3D;
  }

  toggleSatellite() {
    this.satelliteOn = !this.satelliteOn;
    if (this.ready && this.map.getLayer('sat-layer')) {
      this.map.setLayoutProperty('sat-layer', 'visibility', this.satelliteOn ? 'visible' : 'none');
    }
    return this.satelliteOn;
  }

  flyToGrid(gx, gy, zoom = 6.2) {
    if (gx == null || gy == null) return;
    if (this.cameraMode === 'ground') this.setCameraMode('birdseye', { immediate: true });
    this.map.flyTo({
      center: this.gridToLngLat(gx, gy),
      zoom,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      pitch: this.terrain3D ? 52 : 0,
      duration: 950
    });
  }

  flyToCenter(centerLngLat, zoom = 4.5) {
    if (!centerLngLat) return;
    if (this.cameraMode === 'ground') this.setCameraMode('birdseye', { immediate: true });
    const center = Array.isArray(centerLngLat)
      ? centerLngLat
      : [centerLngLat.lng, centerLngLat.lat];
    this.map.flyTo({
      center,
      zoom,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      pitch: this.terrain3D ? 48 : 0,
      duration: 900
    });
  }

  flyToFrontier() {
    if (this.cameraMode === 'ground') this.setCameraMode('birdseye', { immediate: true });
    const ring = this._frontierRingLngLat;
    if (ring && ring.length >= 3) {
      let minLng = Infinity;
      let maxLng = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const [lng, lat] of ring) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      this.map.fitBounds(
        [
          [minLng, minLat],
          [maxLng, maxLat]
        ],
        {
          padding: 64,
          pitch: this.terrain3D ? 48 : 0,
          bearing: this.terrain3D ? -8 : 0,
          duration: 950,
          maxZoom: 6.5
        }
      );
      return;
    }

    if (this.defaultView) {
      this.map.flyTo({
        center: this.defaultView.center,
        zoom: this.defaultView.zoom,
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
        pitch: this.terrain3D ? this.defaultView.pitch : 0,
        bearing: this.defaultView.bearing || 0,
        duration: 900
      });
      return;
    }

    const cLng = (this.bounds.minLng + this.bounds.maxLng) * 0.5;
    const cLat = (this.bounds.minLat + this.bounds.maxLat) * 0.5;
    this.flyToCenter([cLng, cLat], 2.4);
  }

  flyToRegion(region) {
    if (this.cameraMode === 'ground') this.setCameraMode('birdseye', { immediate: true });
    const views = {
      americas: { center: [-79, 12], zoom: 2.15, pitch: this.terrain3D ? 38 : 0 },
      na: { center: [-96, 38], zoom: 3.6, pitch: this.terrain3D ? 44 : 0 },
      sa: { center: [-60, -18], zoom: 3.1, pitch: this.terrain3D ? 44 : 0 }
    };
    const v = views[region] || views.americas;
    this.map.flyTo({ ...v, padding: { top: 0, bottom: 0, left: 0, right: 0 }, bearing: 0, duration: 900 });
  }
}
