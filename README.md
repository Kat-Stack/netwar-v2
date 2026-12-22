# Netwar Ground War (CTF + Safezone + Creeper World)

A browser-first 3D MapLibre livestream turf-war game blending **Creeper World** conserved fluid territory & **Wall** engineering, **Capture the Flag**, **Safezone** cycles, and **TikTok Battle-style Proximity Clashes** across **North & South America** or the **Continental US**.

## Quick Start (Local)

```bash
npm install
npm start
```

Open `http://localhost:3000` — viewers land directly in **Spectator Mode** (zero login wall), and Streamers/Mods click **Deploy Node** (or **Login with Kick**).

## Long-Term Campaign Hosting (Render / Railway / VPS)
1. Push this repo to GitHub.
2. Deploy via **Render** (auto-reads `render.yaml`), **Railway** (auto-reads `Dockerfile`), or any Node 22+ VPS.
3. Set `DATABASE_URL` (e.g. Neon Postgres) — tables auto-migrate on startup, and live goo territory snapshots persist across server restarts automatically!
4. Create a Kick Developer App (`https://kick.com/settings/developer`), set `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `KICK_REDIRECT_URI=https://<your-domain>/auth/kick/callback`, `ADMIN_KICK_IDS=<your-kick-user-id>`, `DEV_ADMIN=false`, and `COOKIE_SECURE=true`.

## Key Gameplay Systems
- **Conserved Goo & Wall Channels:** Goo never decays or leaks into oceans/storms — it spreads naturally slower as its radius grows and is only destroyed by rival goo, 6-stack Nullifiers (`30/55/75/90/99/100%`), Shields, or offensive blasts. Mods & viewers can build **Walls** (`+18` terrain barrier) to pair with mountain ranges (Andes, Rockies) and steer/channel goo across the continent.
- **Mod Invite Codes:** Every faction gets a private 6-character `Mod Invite Code` so streamers can invite trusted Mods without random chatters spending their War Chest.
- **Views:** `/` (3D Map), `/shop` (Viewer Companion Shop), `/overlay/:handle` (OBS Battle Overlay), `/irl/:handle` (Mobile IRL GPS Companion), `/timelapse` (Video Export).
