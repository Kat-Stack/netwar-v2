/* global maplibregl */

import { escapeHtml, safeColor } from './escape.js';

const DARK_STYLE_URL = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const SATELLITE_TILES = [
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
];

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

    this.factionRgb = {};
    this.factionColors = {};
    this.ready = false;
    this.terrain3D = true;
    this.satelliteOn = false;
    this.activePulses = [];
    this.lastRenderState = {};
    this.pendingView = null;
    this.activePopup = null;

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
      zoom: 2.2,
      pitch: 38,
      bearing: 0,
      maxPitch: 75,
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

    this.map.on('click', (e) => {
      if (this.ready && this.map.getLayer('streamers-core')) {
        const hits = this.map.queryRenderedFeatures(e.point, {
          layers: ['streamers-core', 'streamers-halo']
        });
        if (hits.length > 0) {
          const pId = hits[0].properties?.id;
          const streamer = (this.lastRenderState.streamers || []).find((s) => s.id === pId);
          if (streamer) {
            this._openStreamerPopup(streamer, hits[0].geometry.coordinates);
            return;
          }
        }
      }

      if (!this.onMapClick) return;
      const { lng, lat } = e.lngLat;
      const { x, y, inBounds } = this.lngLatToGrid(lng, lat);
      if (inBounds) {
        this.onMapClick({ x, y, lat, lng });
      }
    });

    this.map.on('mousemove', (e) => {
      if (!this.ready || !this.map.getLayer('streamers-core')) return;
      const hits = this.map.queryRenderedFeatures(e.point, {
        layers: ['streamers-core', 'streamers-halo']
      });
      this.map.getCanvas().style.cursor = hits.length ? 'pointer' : '';
    });

    this._animatePulses();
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

    // 0. Satellite raster underlay (toggled via bottom bar — sits beneath city labels & goo!)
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
          paint: { 'raster-opacity': 0.88, 'raster-saturation': -0.15, 'raster-brightness-max': 0.82 }
        },
        beforeLabelId
      );
    }

    // 1. Dynamic 3D-Shaded Goo Layer draped underneath city labels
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
          'raster-opacity': 0.86,
          'raster-resampling': 'linear',
          'raster-fade-duration': 0
        }
      },
      beforeLabelId
    );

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

    // 5b. Fortified Wall Barriers (linear levees/channels that steer goo!)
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
        'line-color': '#94a3b8',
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

    // Wall placement preview point (1st click of 2-click wall segment)
    this.map.addSource('wall-preview-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'wall-preview-dot',
      type: 'circle',
      source: 'wall-preview-src',
      paint: {
        'circle-radius': 6,
        'circle-color': '#38bdf8',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2
      }
    });

    // 6. Mod Structures
    this.map.addSource('structures-src', { type: 'geojson', data: emptyFC() });
    this.map.addLayer({
      id: 'structures-aura',
      type: 'circle',
      source: 'structures-src',
      filter: ['in', ['get', 'type'], ['literal', ['shield', 'nullifier']]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 6, 6, 16, 10, 34],
        'circle-color': ['get', 'color'],
        'circle-opacity': 0.14,
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 1,
        'circle-stroke-opacity': 0.45
      }
    });
    this.map.addLayer({
      id: 'structures-dot',
      type: 'circle',
      source: 'structures-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 2.8, 6, 5.2, 10, 8],
        'circle-color': ['get', 'color'],
        'circle-stroke-color': '#060a12',
        'circle-stroke-width': 1.4
      }
    });
    this.map.addLayer({
      id: 'structures-tag',
      type: 'symbol',
      source: 'structures-src',
      minzoom: 4.5,
      layout: {
        'text-field': ['get', 'tag'],
        'text-size': 9.5,
        'text-offset': [0, -1.25],
        'text-font': ['Open Sans Bold']
      },
      paint: {
        'text-color': '#e2e8f0',
        'text-halo-color': '#060a12',
        'text-halo-width': 1.3
      }
    });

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

    // 9. Streamer Nodes (Sleek & Zoom-Scaled)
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
        'circle-stroke-opacity': 0.95
      }
    });
    this.map.addLayer({
      id: 'streamers-core',
      type: 'circle',
      source: 'streamers-src',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 3.6, 5, 6, 9, 9.5],
        'circle-color': ['get', 'color'],
        'circle-stroke-color': '#060a12',
        'circle-stroke-width': 1.2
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
        'text-color': '#f8fafc',
        'text-halo-color': '#060a12',
        'text-halo-width': 1.6
      }
    });
  }

  _flushPendingState() {
    if (this.lastRenderState.hubs) this.renderHubs(this.lastRenderState.hubs, this.lastRenderState.factions || {});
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
    this._refreshOozeTexture();
  }

  _refreshOozeTexture() {
    if (!this.ready) return;
    const src = this.map.getSource('ooze-src');
    if (src) {
      src.play();
      src.pause();
    }
  }

  syncColors(factions) {
    for (const id in factions) {
      const col = factions[id].color;
      this.factionColors[id] = col;
      this.factionRgb[id] = colorToRgb(col);
    }
  }

  buildWorld({ W, H, bounds, defaultView, totalLandCells, hubs, factions }) {
    this.W = W;
    this.H = H;
    if (bounds) {
      this.bounds = bounds;
      this.minMercY = latToMercY(bounds.minLat);
      this.maxMercY = latToMercY(bounds.maxLat);
    }
    this.totalLandCells = totalLandCells || 1;

    if (this.oozeCanvas.width !== W || this.oozeCanvas.height !== H) {
      this.oozeCanvas.width = W;
      this.oozeCanvas.height = H;
      this.oozeImageData = this.oozeCtx.createImageData(W, H);
    }
    this.oozeCtx.clearRect(0, 0, W, H);

    if (this.ready && this.map.getSource('ooze-src')) {
      this.map.getSource('ooze-src').setCoordinates(this._getCanvasCorners());
      this._refreshOozeTexture();
    }

    if (defaultView) {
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
  }

  _openStreamerPopup(p, coords) {
    if (this.activePopup) this.activePopup.remove();
    const fac = (this.lastRenderState.factions || {})[p.faction_id];
    const col = safeColor(fac?.color, '#38bdf8');
    const flagTxt = p.hasFlag
      ? '🚩 Flag Active'
      : `⏳ Regen ${Math.max(0, Math.ceil(((p.flagRegenAt || 0) - Date.now()) / 1000))}s`;
    const trophyTxt = p.stolenFlags?.length ? ` • 🏆 +${p.stolenFlags.length} Stolen` : '';
    const irlTxt = p.irlLinked ? `📡 IRL ${p.irlBoost}x` : '🖥️ Virtual';

    let streamLink = '';
    if (p.chat_platform === 'kick' && p.chat_channel && !/^\d+$/.test(p.chat_channel)) {
      streamLink = `<a href="https://kick.com/${encodeURIComponent(p.chat_channel)}" target="_blank" rel="noopener" style="color:#4ade80;font-weight:700;text-decoration:none;">Watch Kick ↗</a>`;
    } else if (p.chat_platform === 'twitch' && p.chat_channel) {
      streamLink = `<a href="https://twitch.tv/${encodeURIComponent(p.chat_channel)}" target="_blank" rel="noopener" style="color:#c084fc;font-weight:700;text-decoration:none;">Watch Twitch ↗</a>`;
    }

    const shopUrl = `/shop?target=${encodeURIComponent(p.handle)}`;
    const html = `
      <div style="min-width:205px;color:#e2e8f0;font-family:system-ui,sans-serif;font-size:12px;line-height:1.45;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
          <strong style="font-size:14px;">${escapeHtml(p.handle)}</strong>
          <span style="background:${col};color:#060a12;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;">
            ${escapeHtml(fac?.name || 'Faction')}
          </span>
        </div>
        <div style="color:#94a3b8;font-size:11px;margin-bottom:6px;">
          ${irlTxt} &bull; Gang ${p.gangMult || 1}x &bull; Chat ${p.chatHype || 0}/s
        </div>
        <div style="margin-bottom:8px;font-weight:600;">${flagTxt}${trophyTxt}</div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <a href="${shopUrl}" target="_blank" style="background:#0284c7;color:#fff;padding:5px 9px;border-radius:6px;text-decoration:none;font-weight:700;font-size:11px;">
            Boost / Sabotage ↗
          </a>
          ${streamLink}
        </div>
      </div>
    `;

    this.activePopup = new maplibregl.Popup({ closeButton: true, offset: 14, className: 'netwar-popup' })
      .setLngLat(coords)
      .setHTML(html)
      .addTo(this.map);
  }

  updateOoze(packedOoze, facArr) {
    const counts = {};
    const img = this.oozeImageData.data;
    const W = this.W;
    const H = this.H;

    // 3D normal-mapped liquid shading + glossy ridges + glowing rival battlefront edges!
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
    return counts;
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
    const waypointFeatures = [];

    for (const p of streamers || []) {
      const col = factions[p.faction_id]?.color || '#ffffff';
      const coords = this.gridToLngLat(p.x, p.y);

      let haloColor = p.irlLinked ? '#fbbf24' : '#e2e8f0';
      if (p.stolenFlags?.length > 0) haloColor = '#f59e0b';
      if (p.speedBoostUntil && now < p.speedBoostUntil) {
        haloColor = p.speedMult > 1 ? '#38bdf8' : '#ff2a6d';
      }

      const flagMark = p.hasFlag ? '🚩' : '⏳';
      const trophyMark = p.stolenFlags?.length ? ` 🏆${p.stolenFlags.length}` : '';
      const irlMark = p.irlLinked ? ' 📡' : '';

      pointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords },
        properties: {
          id: p.id,
          color: col,
          haloColor,
          label: `${flagMark} ${p.handle}${trophyMark}${irlMark}`
        }
      });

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
      const a = streamers.find((s) => s.id === c.aId);
      const b = streamers.find((s) => s.id === c.bId);
      if (!a || !b) continue;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: this.gridToLngLat(mx, my) },
        properties: {
          color: c.isTrueIrl ? '#fbbf24' : '#ff2a6d',
          label: `${c.isTrueIrl ? '🔥 IRL' : '⚔️'} ${c.aHandle} vs ${c.bHandle}`
        }
      });
    }
    this.map.getSource('clashes-src').setData({ type: 'FeatureCollection', features });
  }

  setWallPreview(pt) {
    if (!this.ready || !this.map.getSource('wall-preview-src')) return;
    if (!pt) {
      this.map.getSource('wall-preview-src').setData(emptyFC());
      return;
    }
    const coords = Number.isFinite(pt.lng) && Number.isFinite(pt.lat)
      ? [pt.lng, pt.lat]
      : this.gridToLngLat(pt.x, pt.y);
    this.map.getSource('wall-preview-src').setData({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: coords }, properties: {} }]
    });
  }

  renderStructures(structures, factions) {
    this.lastRenderState.structures = structures;
    if (!this.ready || !this.map.getSource('structures-src')) return;

    const tagMap = {
      nullifier: 'NUL',
      shield: 'SHD',
      sprayer: 'SPR',
      relay: 'RLY',
      mesh_node: 'MESH'
    };

    const pointFeatures = [];
    const wallFeatures = [];

    for (const s of structures || []) {
      const col = factions[s.factionId]?.color || '#ffffff';
      if (s.type === 'wall') {
        const p1 = this.gridToLngLat(s.x, s.y);
        const p2 = this.gridToLngLat(s.x2 != null ? s.x2 : s.x + 1, s.y2 != null ? s.y2 : s.y);
        wallFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [p1, p2] },
          properties: { color: col }
        });
      } else {
        pointFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: this.gridToLngLat(s.x, s.y) },
          properties: {
            type: s.type,
            tag: tagMap[s.type] || s.type.toUpperCase(),
            color: col
          }
        });
      }
    }

    this.map.getSource('structures-src').setData({ type: 'FeatureCollection', features: pointFeatures });
    if (this.map.getSource('walls-src')) {
      this.map.getSource('walls-src').setData({ type: 'FeatureCollection', features: wallFeatures });
    }
  }

  spawnChatPulse(gx, gy, color) {
    if (gx == null || gy == null || this.activePulses.length > 24) return;
    this.activePulses.push({
      coords: this.gridToLngLat(gx, gy),
      color: color || '#38bdf8',
      createdAt: performance.now()
    });
  }

  _animatePulses() {
    const step = () => {
      requestAnimationFrame(step);
      if (!this.ready || !this.map.getSource('pulses-src')) return;
      if (!this.activePulses.length) return;

      const now = performance.now();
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
    };
    requestAnimationFrame(step);
  }

  // --- 3D Google Maps Camera & View Controls ---
  toggle3D() {
    this.terrain3D = !this.terrain3D;
    this.map.easeTo({ pitch: this.terrain3D ? 48 : 0, duration: 550 });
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
    this.map.flyTo({
      center: this.gridToLngLat(gx, gy),
      zoom,
      pitch: this.terrain3D ? 52 : 0,
      duration: 950
    });
  }

  flyToRegion(region) {
    const views = {
      americas: { center: [-79, 12], zoom: 2.15, pitch: this.terrain3D ? 38 : 0 },
      na: { center: [-96, 38], zoom: 3.6, pitch: this.terrain3D ? 44 : 0 },
      sa: { center: [-60, -18], zoom: 3.1, pitch: this.terrain3D ? 44 : 0 }
    };
    const v = views[region] || views.americas;
    this.map.flyTo({ ...v, bearing: 0, duration: 900 });
  }
}
