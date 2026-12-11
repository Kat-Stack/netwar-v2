import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export class NetwarScene {
  constructor(onMapClick) {
    this.onMapClick = onMapClick;
    this.W = 140;
    this.H = 84;
    this.terrainData = [];
    this.landData = [];
    this.totalLandCells = 1;
    this.factionColors = {};
    this.clusters = [];
    this.activeBeams = [];
    this.hubVisuals = {};

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x070b12);

    this.camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 1000);
    this.camera.position.set(0, 105, 130);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    document.body.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2.05;

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.65));
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.1);
    dirLight.position.set(50, 140, 60);
    this.scene.add(dirLight);

    this.structGroup = new THREE.Group();
    this.streamerGroup = new THREE.Group();
    this.hubGroup = new THREE.Group();
    this.skyGroup = new THREE.Group();
    this.clipsGroup = new THREE.Group();
    this.beamsGroup = new THREE.Group();
    this.skyGroup.add(this.clipsGroup);
    this.scene.add(this.structGroup, this.streamerGroup, this.hubGroup, this.skyGroup, this.beamsGroup);

    this.setupInput();
    this.animate();
  }

  makeLabelSprite(title, subtitle = '', accent = '#38bdf8') {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = 'rgba(7, 11, 18, 0.78)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(6, 6, 308, 84, 14);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(title, 160, subtitle ? 42 : 56);

    if (subtitle) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 18px system-ui, sans-serif';
      ctx.fillText(subtitle, 160, 72);
    }

    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(16, 4.8, 1);
    return sprite;
  }

  syncColors(factions) {
    for (const id in factions) {
      this.factionColors[id] = new THREE.Color(factions[id].color);
    }
  }

  buildWorld({ W, H, terrain, land, clusters, hubs }) {
    if (this.terrainMesh) return;
    this.W = W;
    this.H = H;
    this.terrainData = terrain;
    this.landData = land;
    this.clusters = clusters || [];

    // 1. US Terrain
    const tGeo = new THREE.PlaneGeometry(W, H, W - 1, H - 1);
    const tPos = tGeo.attributes.position;
    const tCol = new Float32Array(W * H * 3);

    this.totalLandCells = 0;
    for (let i = 0; i < W * H; i++) {
      const h = terrain[i];
      tPos.setZ(i, h);
      const c = new THREE.Color();
      if (!land[i]) c.setHex(0x0b1324);
      else {
        this.totalLandCells++;
        if (h > 9) c.setHex(0x94a3b8);
        else if (h > 5) c.setHex(0x475569);
        else c.setHex(0x1e293b);
      }
      tCol[i * 3] = c.r; tCol[i * 3 + 1] = c.g; tCol[i * 3 + 2] = c.b;
    }

    tGeo.setAttribute('color', new THREE.BufferAttribute(tCol, 3));
    tGeo.computeVertexNormals();
    this.terrainMesh = new THREE.Mesh(
      tGeo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.1, flatShading: true })
    );
    this.terrainMesh.rotation.x = -Math.PI / 2;
    this.scene.add(this.terrainMesh);

    // 2. Ooze Mesh
    const oGeo = new THREE.PlaneGeometry(W, H, W - 1, H - 1);
    oGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(W * H * 3), 3));
    this.oozeMesh = new THREE.Mesh(
      oGeo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.25, metalness: 0.3, transparent: true, opacity: 0.88 })
    );
    this.oozeMesh.rotation.x = -Math.PI / 2;
    this.scene.add(this.oozeMesh);

    // 3. Strategic US City Hubs
    for (const hub of (hubs || [])) {
      const h = terrain[hub.y * W + hub.x] || 2;
      const wx = hub.x - W / 2;
      const wz = hub.y - H / 2;

      const ringMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide });
      const ring = new THREE.Mesh(new THREE.RingGeometry(1.8, 2.5, 24), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(wx, h + 0.4, wz);
      this.hubGroup.add(ring);

      const label = this.makeLabelSprite(hub.name, hub.desc, '#fbbf24');
      label.scale.set(11, 3.3, 1);
      label.position.set(wx, h + 5.5, wz);
      this.hubGroup.add(label);

      this.hubVisuals[hub.id] = { ringMat };
    }

    // 4. 3D Volumetric Noosphere Cloud + Floating Labels
    const boxEdges = new THREE.EdgesGeometry(new THREE.BoxGeometry(W * 0.92, 38, H * 0.92));
    const boxLine = new THREE.LineSegments(
      boxEdges,
      new THREE.LineBasicMaterial({ color: 0x1e3a8a, transparent: true, opacity: 0.22 })
    );
    boxLine.position.y = 48;
    this.skyGroup.add(boxLine);

    for (const cl of this.clusters) {
      const cloudSphere = new THREE.Mesh(
        new THREE.IcosahedronGeometry(9.5, 1),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, wireframe: true, transparent: true, opacity: 0.14 })
      );
      cloudSphere.position.set(cl.x, cl.y, cl.z);
      this.skyGroup.add(cloudSphere);

      const core = new THREE.Mesh(
        new THREE.SphereGeometry(1.1, 12, 12),
        new THREE.MeshBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.6 })
      );
      core.position.set(cl.x, cl.y, cl.z);
      this.skyGroup.add(core);

      const label = this.makeLabelSprite(cl.label, '', '#38bdf8');
      label.position.set(cl.x, cl.y + 11, cl.z);
      this.skyGroup.add(label);
    }
  }

  updateOoze(packedOoze, facArr) {
    if (!this.oozeMesh) return {};
    const pos = this.oozeMesh.geometry.attributes.position;
    const col = this.oozeMesh.geometry.attributes.color;
    const counts = {};

    for (let i = 0; i < this.W * this.H; i++) {
      const amt = (packedOoze[i] / 255) * 25;
      const fId = facArr[i];
      if (amt > 0.08 && fId > 0) {
        counts[fId] = (counts[fId] || 0) + 1;
        pos.setZ(i, this.terrainData[i] + Math.min(8, amt * 0.65) + 0.15);
        const c = this.factionColors[fId] || new THREE.Color('#ffffff');
        col.setXYZ(i, c.r, c.g, c.b);
      } else {
        pos.setZ(i, this.terrainData[i] - 0.6);
        col.setXYZ(i, 0, 0, 0);
      }
    }

    pos.needsUpdate = true;
    col.needsUpdate = true;
    this.oozeMesh.geometry.computeVertexNormals();
    return counts;
  }

  updateHubColors(hubs, factions) {
    for (const hub of hubs) {
      const vis = this.hubVisuals[hub.id];
      if (!vis) continue;
      const col = hub.ownerFactionId && factions[hub.ownerFactionId]
        ? factions[hub.ownerFactionId].color
        : '#fbbf24';
      vis.ringMat.color.set(col);
    }
  }

  renderStreamers(streamers, factions) {
    while (this.streamerGroup.children.length > 0) this.streamerGroup.remove(this.streamerGroup.children[0]);
    const now = Date.now();

    for (const p of streamers) {
      const gx = Math.max(0, Math.min(this.W - 1, Math.round(p.x)));
      const gy = Math.max(0, Math.min(this.H - 1, Math.round(p.y)));
      const h = this.terrainData[gy * this.W + gx] || 0;
      const col = factions[p.faction_id]?.color || '#ffffff';
      const wx = p.x - this.W / 2;
      const wz = p.y - this.H / 2;

      const pylon = new THREE.Mesh(
        new THREE.CylinderGeometry(0.45, 0.9, 6.5, 8),
        new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.85 })
      );
      pylon.position.set(wx, h + 3.25, wz);
      this.streamerGroup.add(pylon);

      // Halo turns cyan on Turbo Boost, crimson on EMP Snare
      let haloColor = '#ffffff';
      if (p.speedBoostUntil && now < p.speedBoostUntil) {
        haloColor = p.speedMult > 1 ? '#38bdf8' : '#ff2a6d';
      }
      const halo = new THREE.Mesh(
        new THREE.TorusGeometry(1.6, 0.2, 8, 20),
        new THREE.MeshBasicMaterial({ color: haloColor })
      );
      halo.rotation.x = Math.PI / 2;
      halo.position.set(wx, h + 6.8, wz);
      this.streamerGroup.add(halo);

      // Draw travel path & destination ring while moving
      if (p.targetX != null && p.targetY != null) {
        const tx = Math.max(0, Math.min(this.W - 1, Math.round(p.targetX)));
        const ty = Math.max(0, Math.min(this.H - 1, Math.round(p.targetY)));
        const th = this.terrainData[ty * this.W + tx] || 0;
        const twx = p.targetX - this.W / 2;
        const twz = p.targetY - this.H / 2;

        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(wx, h + 1.2, wz),
          new THREE.Vector3(twx, th + 1.2, twz)
        ]);
        const line = new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.65 })
        );
        this.streamerGroup.add(line);

        const marker = new THREE.Mesh(
          new THREE.RingGeometry(0.9, 1.35, 16),
          new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide, transparent: true, opacity: 0.8 })
        );
        marker.rotation.x = -Math.PI / 2;
        marker.position.set(twx, th + 0.5, twz);
        this.streamerGroup.add(marker);
      }
    }
  }

  renderStructures(structures, factions) {
    while (this.structGroup.children.length > 0) this.structGroup.remove(this.structGroup.children[0]);
    for (const s of structures) {
      const h = this.terrainData[s.y * this.W + s.x] || 0;
      const col = factions[s.factionId]?.color || '#ffffff';
      let mesh;

      if (s.type === 'nullifier') {
        mesh = new THREE.Mesh(
          new THREE.OctahedronGeometry(1.4),
          new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.5 })
        );
        mesh.position.set(s.x - this.W / 2, h + 2, s.y - this.H / 2);
      } else if (s.type === 'sprayer') {
        mesh = new THREE.Mesh(
          new THREE.ConeGeometry(1.1, 3.2, 6),
          new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.6 })
        );
        mesh.position.set(s.x - this.W / 2, h + 1.6, s.y - this.H / 2);
      } else if (s.type === 'shield') {
        mesh = new THREE.Mesh(
          new THREE.SphereGeometry(4.5, 16, 12, 0, Math.PI * 2, 0, Math.PI / 2),
          new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.28, wireframe: true })
        );
        mesh.position.set(s.x - this.W / 2, h + 0.2, s.y - this.H / 2);
      } else if (s.type === 'mesh_node') {
        mesh = new THREE.Mesh(
          new THREE.DodecahedronGeometry(1.6),
          new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.9, wireframe: true })
        );
        mesh.position.set(s.x - this.W / 2, h + 2.6, s.y - this.H / 2);
      }

      if (mesh) this.structGroup.add(mesh);
    }
  }

  renderClips(clips, factions) {
    while (this.clipsGroup.children.length > 0) this.clipsGroup.remove(this.clipsGroup.children[0]);
    for (const c of clips) {
      const col = factions[c.factionId]?.color || '#ffffff';
      const cy = c.y || 45;

      const star = new THREE.Mesh(
        new THREE.SphereGeometry(1.1, 10, 10),
        new THREE.MeshBasicMaterial({ color: col })
      );
      star.position.set(c.x, cy, c.z);
      this.clipsGroup.add(star);

      const cl = this.clusters.find(k => k.id === c.clusterId);
      if (cl) {
        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(c.x, cy, c.z),
          new THREE.Vector3(cl.x, cl.y, cl.z)
        ]);
        const line = new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.35 })
        );
        this.clipsGroup.add(line);
      }
    }
  }

  spawnBeam(clip, factions) {
    const col = factions[clip.factionId]?.color || '#38bdf8';
    const start = new THREE.Vector3(clip.originX, (clip.originY || 2) + 4, clip.originZ);
    const end = new THREE.Vector3(clip.x, clip.y || 45, clip.z);
    const dist = start.distanceTo(end);

    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.85, dist, 8),
      new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.9 })
    );
    beam.position.copy(start).lerp(end, 0.5);
    beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), end.clone().sub(start).normalize());
    this.beamsGroup.add(beam);
    this.activeBeams.push({ mesh: beam, createdAt: performance.now() });
  }

  setSkyVisible(visible) {
    this.skyGroup.visible = visible;
  }

  setupInput() {
    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    let downPos = { x: 0, y: 0 };

    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      downPos = { x: e.clientX, y: e.clientY };
    });

    this.renderer.domElement.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || !this.terrainMesh) return;
      if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;

      mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
      mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
      raycaster.setFromCamera(mouse, this.camera);

      const hits = raycaster.intersectObject(this.terrainMesh);
      if (hits.length > 0) {
        const pt = hits[0].point;
        this.onMapClick(Math.round(pt.x + this.W / 2), Math.round(pt.z + this.H / 2));
      }
    });

    window.addEventListener('resize', () => {
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    });
  }

  animate() {
    requestAnimationFrame(() => this.animate());
    const now = performance.now();

    this.skyGroup.position.y = Math.sin(now * 0.0006) * 0.8;

    for (let i = this.activeBeams.length - 1; i >= 0; i--) {
      const b = this.activeBeams[i];
      const age = (now - b.createdAt) / 2500;
      if (age >= 1) {
        this.beamsGroup.remove(b.mesh);
        b.mesh.geometry.dispose();
        b.mesh.material.dispose();
        this.activeBeams.splice(i, 1);
      } else {
        b.mesh.material.opacity = 0.9 * (1 - age);
      }
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}
