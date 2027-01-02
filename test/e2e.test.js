import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function startServer({ port, dataDir, extraEnv = {} }) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      DEV_ADMIN: 'true',
      NODE_ENV: 'test',
      MAP_PRESET: 'us',
      CHAT_INGEST_SECRET: 'e2e_test_secret_123',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  return {
    child,
    getLogs: () => logs,
    async stop() {
      if (child.exitCode !== null) return;
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([done, new Promise((r) => setTimeout(r, 4000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

/**
 * Minimal zero-dependency Socket.IO v4 / Engine.IO v4 client over Node native WebSocket.
 */
class MiniSocketClient {
  constructor(baseUrl, query = {}) {
    this.baseUrl = baseUrl;
    this.query = query;
    this.ws = null;
    this.ackSeq = 1;
    this.pendingAcks = new Map();
    this.events = [];
    this.waiters = [];
    this.connected = false;
  }

  async connect(timeoutMs = 5000) {
    const qs = new URLSearchParams({ EIO: '4', transport: 'websocket', ...this.query });
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + `/socket.io/?${qs.toString()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket connect timeout')), timeoutMs);
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`WS error: ${err?.message || 'failed'}`));
      });
      ws.addEventListener('message', (msg) => {
        if (typeof msg.data !== 'string') return;
        const raw = msg.data;
        if (raw === '2') {
          ws.send('3');
          return;
        }
        if (raw.startsWith('0')) {
          ws.send('40');
          return;
        }
        if (raw.startsWith('40')) {
          this.connected = true;
          clearTimeout(timer);
          resolve(this);
          return;
        }
        if (raw.startsWith('43')) {
          const m = raw.match(/^43(\d+)([\s\S]*)$/);
          if (m) {
            const id = Number(m[1]);
            const args = JSON.parse(m[2] || '[]');
            const fn = this.pendingAcks.get(id);
            if (fn) {
              this.pendingAcks.delete(id);
              fn(args[0]);
            }
          }
          return;
        }
        if (raw.startsWith('42') || raw.startsWith('45')) {
          const m = raw.startsWith('45')
            ? raw.match(/^45\d+-(\d+)?([\s\S]*)$/)
            : raw.match(/^42(\d+)?([\s\S]*)$/);
          if (m) {
            const arr = JSON.parse(m[2] || '[]');
            const [name, payload] = arr;
            this.events.push({ name, payload, ts: Date.now() });
            if (this.events.length > 200) this.events.shift();
            for (let i = this.waiters.length - 1; i >= 0; i--) {
              const w = this.waiters[i];
              if (w.name === name && (!w.predicate || w.predicate(payload))) {
                this.waiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(payload);
              }
            }
          }
        }
      });
    });
  }

  emit(event, payload) {
    const body = payload === undefined ? JSON.stringify([event]) : JSON.stringify([event, payload]);
    this.ws.send(`42${body}`);
  }

  emitWithAck(event, payload, timeoutMs = 4000) {
    const id = this.ackSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(id);
        reject(new Error(`Ack timeout for ${event}`));
      }, timeoutMs);
      this.pendingAcks.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.ws.send(`42${id}${JSON.stringify([event, payload])}`);
    });
  }

  waitFor(name, predicate = null, timeoutMs = 4000, includePast = false) {
    if (includePast) {
      for (let i = this.events.length - 1; i >= 0; i--) {
        const ev = this.events[i];
        if (ev.name === name && (!predicate || predicate(ev.payload))) {
          return Promise.resolve(ev.payload);
        }
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for event "${name}"`));
      }, timeoutMs);
      this.waiters.push({ name, predicate, resolve, timer });
    });
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

test('End-to-End live server: HTTP routes, crash guards, fog-of-war, sleepers, shop acks, demo battle & restart persistence', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwar-e2e-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = startServer({ port, dataDir });
  const clients = [];

  const connectClient = async (query = {}) => {
    const c = new MiniSocketClient(baseUrl, query);
    await c.connect();
    clients.push(c);
    return c;
  };

  try {
    const health = await waitForHealth(baseUrl);
    assert.equal(health.ok, true);
    assert.equal(health.map, 'us');

    // 1. Verify all HTTP pages & API endpoints return 200
    for (const route of ['/', '/shop', '/overlay/Alice', '/irl/Alice', '/timelapse', '/api/maps', '/api/timelapse']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
    }

    // Verify /api/chat-ingest secret enforcement
    const badIngest = await fetch(`${baseUrl}/api/chat-ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chat-secret': 'wrong' },
      body: JSON.stringify({ handle: 'Alice', username: 'viewer1', text: 'hi' }),
    });
    assert.equal(badIngest.status, 401);

    // 2. Connect Spectator, Overlay, Streamer A (Alice), Streamer B (Bob), Mod (ModRed), Trooper Viewer
    const spectator = await connectClient();
    const initSpec = await spectator.waitFor('init', null, 4000, true);
    assert.equal(initSpec.map.id, 'us');
    assert.ok(Object.keys(initSpec.factions).length >= 3);

    const overlaySock = await connectClient({ role: 'overlay' });
    await overlaySock.waitFor('init', null, 4000, true);

    const aliceSock = await connectClient();
    await aliceSock.waitFor('init', null, 4000, true);
    const toastText = (t) => (typeof t === 'string' ? t : String(t?.message || t?.msg || ''));

    // Test Bot_ prefix rejection for human logins
    const botRejectP = aliceSock.waitFor('toast', (t) => /bot_/i.test(toastText(t)));
    aliceSock.emit('login', { handle: 'Bot_Hacker', role: 'streamer', factionId: 1 });
    await botRejectP;

    await new Promise((r) => setTimeout(r, 1100)); // respect login 1/s rate limit
    const aliceLoginP = aliceSock.waitFor('loggedIn');
    aliceSock.emit('login', { handle: 'Alice', role: 'streamer', factionId: 1 });
    const aliceLogin = await aliceLoginP;
    assert.equal(aliceLogin.handle, 'Alice');
    assert.equal(aliceLogin.faction_id, 1);

    const bobSock = await connectClient();
    await bobSock.waitFor('init', null, 4000, true);
    const bobLoginP = bobSock.waitFor('loggedIn');
    bobSock.emit('login', { handle: 'Bob', role: 'streamer', factionId: 2 });
    const bobLogin = await bobLoginP;
    assert.equal(bobLogin.faction_id, 2);

    // 3. Crash-proofing: send null payloads, NaN wall coordinates, bad array types
    aliceSock.emit('login', null);
    aliceSock.emit('setPresence', null);
    aliceSock.emit('mapAction', { tool: 'wall', x: 150, y: 90, x2: 'NaN', y2: 'NaN' });
    aliceSock.emit('moveTrooper', { x: NaN, y: Infinity });
    aliceSock.emit('proposeSplit', { splinterNames: 'not-an-array' });
    const stillHealthy = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(stillHealthy.ok, true, 'Server must stay alive after malformed/NaN socket payloads');

    // 4. Offline protection: Resting Alice cannot be woken by $0 Free Goo Cheer (sendTestChat)
    const restMetaP = aliceSock.waitFor('metaUpdate', (m) => {
      const a = m.players?.find((p) => p.handle === 'Alice');
      return a && a.presence === 'resting';
    });
    aliceSock.emit('setPresence', { mode: 'resting' });
    await restMetaP;

    bobSock.emit('sendTestChat', { targetHandle: 'Alice', username: 'troll', text: 'wake up!' });
    const tickAfterCheer = await spectator.waitFor('tick');
    const aliceInTick = tickAfterCheer.streamers.find((s) => s.handle === 'Alice');
    assert.equal(aliceInTick?.presence, 'resting', 'Free Goo Cheer must NOT wake a resting streamer');

    // Wake Alice back up & test IRL GPS slow-march ack with marchingDistanceMiles
    aliceSock.emit('setPresence', { mode: 'live' });
    const irlAckP = aliceSock.waitFor('irlAck');
    aliceSock.emit('irlLocation', { handle: 'Alice', lat: 34.0522, lng: -118.2437, hybrid: true });
    const irlAck = await irlAckP;
    assert.equal(irlAck.ok, true);
    assert.ok(Number.isFinite(irlAck.x) && Number.isFinite(irlAck.y));
    assert.ok(Number.isFinite(irlAck.marchingDistanceMiles));

    // 5. Mod War Chest + EW Signal Jammer Fog-of-War Verification
    const modSock = await connectClient();
    await modSock.waitFor('init', null, 4000, true);
    const modLoginP = modSock.waitFor('loggedIn');
    modSock.emit('login', { handle: 'ModRed', role: 'mod', factionId: 1 });
    await modLoginP;

    // Give Faction 1 enough War Chest funds and drop a Jammer right on Alice
    modSock.emit('donateWarChest', { factionId: 1, amount: 250 });
    await new Promise((r) => setTimeout(r, 150));
    const aliceLatestTick = await spectator.waitFor('tick');
    const alicePos = aliceLatestTick.streamers.find((s) => s.handle === 'Alice');
    assert.ok(alicePos, 'Spectator must see Alice');

    const jammerToastP = modSock.waitFor('toast', (t) => /Jammer/i.test(toastText(t)));
    modSock.emit('mapAction', { tool: 'jammer', x: Math.round(alicePos.x), y: Math.round(alicePos.y) });
    await jammerToastP;

    // Verify Bob (Faction 2) CANNOT see jammed Alice, while Spectator & Overlay & Admin God Mode CAN!
    const bobTickJammed = await bobSock.waitFor('tick');
    assert.equal(
      bobTickJammed.streamers.some((s) => s.handle === 'Alice' && !s.isDecoy),
      false,
      'Enemy Bob must NOT see jammed Alice in tick.streamers'
    );
    const specTickJammed = await spectator.waitFor('tick');
    assert.equal(
      specTickJammed.streamers.some((s) => s.handle === 'Alice' && !s.isDecoy),
      true,
      'Spectator must still see jammed Alice'
    );
    const overlayTick = await overlaySock.waitFor('tick');
    assert.equal(
      overlayTick.streamers.some((s) => s.handle === 'Alice' && !s.isDecoy),
      true,
      'Overlay socket must see jammed Alice'
    );

    // Enable Admin God Mode on Bob's socket (DEV_ADMIN=true) -> Bob now sees jammed Alice!
    bobSock.emit('setAdminGodMode', { enabled: true });
    await new Promise((r) => setTimeout(r, 100));
    const bobGodTick = await bobSock.waitFor('tick');
    assert.equal(
      bobGodTick.streamers.some((s) => s.handle === 'Alice' && !s.isDecoy),
      true,
      'Admin God Mode must bypass fog-of-war'
    );
    // Turn Admin God Mode back off on Bob for subsequent fog-of-war tests
    bobSock.emit('setAdminGodMode', { enabled: false });
    await new Promise((r) => setTimeout(r, 100));

    // 6. Viewer Ground Trooper + Sleeper Cell (server-authoritative enemy hiding)
    const trooperSock = await connectClient();
    await trooperSock.waitFor('init', null, 4000, true);
    const enlistedP = trooperSock.waitFor('trooperJoined');
    trooperSock.emit('joinTrooper', { factionId: 1, handle: 'GhostAnt' });
    const enlisted = await enlistedP;
    assert.equal(enlisted.faction_id, 1);

    const darkP = trooperSock.waitFor('trooperStealthState', (u) => u?.stealth === true);
    trooperSock.emit('toggleTrooperStealth', { stealth: true });
    await darkP;

    const bobSleeperTick = await bobSock.waitFor('tick');
    assert.equal(
      bobSleeperTick.troopers.some((t) => t.id === enlisted.id),
      false,
      'Enemy Bob must NOT receive undetected Dark Sleeper in tick.troopers'
    );
    const specSleeperTick = await spectator.waitFor('tick');
    assert.equal(
      specSleeperTick.troopers.some((t) => t.id === enlisted.id && t.stealth === true),
      true,
      'Spectator must see Dark Sleeper'
    );

    // 7. Viewer Shop ack & Bunker Buster knocking out Signal Jammer
    const buyFail = await spectator.emitWithAck('viewerPurchase', {
      itemId: 'bunker_buster',
      targetHandle: 'ModRed',
      buyerName: '   ',
    });
    assert.equal(buyFail.ok, false, 'Map-targeted purchase on a Mod must be rejected');
    assert.match(buyFail.reason || '', /deployed streamer/i);

    const buyOk = await bobSock.emitWithAck('viewerPurchase', {
      itemId: 'bunker_buster',
      targetHandle: 'Alice',
      buyerName: 'ShopTester',
    });
    assert.equal(buyOk.ok, true, `Bunker Buster on live Alice must succeed (got: ${buyOk.reason})`);

    // Verify Signal Jammer was destroyed by Bunker Buster
    const tickAfterBuster = await spectator.waitFor('tick');
    assert.equal(tickAfterBuster.jammers.length, 0, 'Bunker Buster must destroy nearby enemy Signal Jammer');

    // 7b. Season 1 Economy: Swarm Pass referral earnings, Hit Contract Bounty, Checkout 503 in beta, Admin Payouts CSV
    const passBuyer = await connectClient();
    await passBuyer.waitFor('init', null, 4000, true);
    const passRes = await passBuyer.emitWithAck('viewerPurchase', {
      itemId: 'swarm_pass',
      buyerName: 'PassFan',
      refHandle: 'Alice',
    });
    assert.equal(passRes.ok, true, `Swarm Pass purchase must succeed (got: ${passRes.reason})`);

    const bountyRes = await passBuyer.emitWithAck('postBounty', {
      targetHandle: 'Bob',
      amount: 50,
      posterName: 'HitmanFan',
    });
    assert.equal(bountyRes.ok, true, `Posting $50 bounty on Bob must succeed (got: ${bountyRes.reason})`);

    const checkoutRes = await fetch(`${baseUrl}/api/checkout/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'swarm_pass' }),
    });
    assert.equal(checkoutRes.status, 503, 'Checkout route returns 503 when Stripe keys are unset');

    const csvRes = await fetch(`${baseUrl}/api/admin/payouts.csv`);
    assert.equal(csvRes.status, 200, 'Admin payouts CSV must return 200');
    const csvText = await csvRes.text();
    assert.match(csvText, /Alice/, 'Payouts CSV must include Alice (earned Hazard Pay + Swarm Pass referral)');

    // 8. Streamer-only diplomacy + 24h Coalition Pact persistence across server restart
    const modDeniedP = modSock.waitFor('toast', (t) => /streamer/i.test(toastText(t)));
    modSock.emit('proposePact', { targetFactionId: 2 });
    await modDeniedP;

    const carolSock = await connectClient();
    await carolSock.waitFor('init', null, 4000, true);
    const carolLoginP = carolSock.waitFor('loggedIn');
    carolSock.emit('login', { handle: 'Carol', role: 'streamer', factionId: 3 });
    await carolLoginP;

    // Dynamically pick the two non-Crown factions so both are valid Coalition Pact underdogs
    const healthNow = await fetch(`${baseUrl}/health`).then((r) => r.json());
    const sockByFac = { 1: aliceSock, 2: bobSock, 3: carolSock };
    const underdogs = [1, 2, 3].filter((fid) => fid !== Number(healthNow.crownFactionId));
    const [pactA, pactB] = underdogs;
    assert.ok(pactA && pactB, 'Must have two underdog factions to form a Coalition Pact');

    const pactOfferP = sockByFac[pactA].waitFor('toast', (t) => /Pact/i.test(toastText(t)));
    sockByFac[pactA].emit('proposePact', { targetFactionId: pactB });
    await pactOfferP;

    const pactActiveP = spectator.waitFor('metaUpdate', (m) => Array.isArray(m.pacts?.active) && m.pacts.active.length >= 1);
    sockByFac[pactB].emit('proposePact', { targetFactionId: pactA });
    const pactMeta = await pactActiveP;
    assert.ok(
      pactMeta.pacts.active.some((p) => (p.facA === pactA && p.facB === pactB) || (p.facA === pactB && p.facB === pactA)),
      'Coalition Pact between underdog factions must activate'
    );

    // 9. Spawn Epic Demo Battle and verify bots, structures, crate, jammer, and demo troopers appear!
    const demoToastP = spectator.waitFor('toast', (t) => /DEMO BATTLE/i.test(toastText(t)));
    spectator.emit('spawnDemoBattle');
    await demoToastP;

    const demoTick = await spectator.waitFor('tick');
    assert.ok(demoTick.streamers.filter((s) => !s.isDecoy).length >= 6, 'Demo battle must spawn rival streamers');
    assert.ok(demoTick.crates.length >= 1, 'Demo battle must drop a contested Supply Crate');
    assert.ok(demoTick.jammers.length >= 1, 'Demo battle must deploy an EW Signal Jammer');
    assert.ok(demoTick.troopers.length >= 6, 'Demo battle must spawn simulated Viewer Troopers');

    // 10. Graceful SIGTERM shutdown -> Restart on same DATA_DIR -> Verify Coalition Pact persisted!
    for (const c of clients) c.close();
    clients.length = 0;
    await srv.stop();

    srv = startServer({ port, dataDir });
    await waitForHealth(baseUrl);

    const postRestartSpec = await connectClient();
    const postInit = await postRestartSpec.waitFor('init', null, 4000, true);
    assert.ok(
      Array.isArray(postInit.pacts?.active) && postInit.pacts.active.some((p) => (p.facA === pactA && p.facB === pactB) || (p.facA === pactB && p.facB === pactA)),
      'Active 24h Coalition Pact MUST persist across server restart!'
    );
    assert.ok(
      postInit.players.some((p) => p.handle === 'Alice'),
      'Registered players MUST persist across server restart!'
    );
  } finally {
    for (const c of clients) c.close();
    await srv.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
