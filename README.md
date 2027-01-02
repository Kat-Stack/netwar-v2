# Netwar Ground War — Season 1 (30-Day Campaign)

A browser-first 3D MapLibre livestream turf-war where streamers, mods, and live chat wage a 30-day fluid-territory & Capture-the-Flag campaign powered by conserved goo physics, asymmetric intelligence warfare, dam-break wall engineering, and TikTok-battle Live Clashes.

## Quick Start

```bash
npm install && npm start
```

Open `http://localhost:3000` — viewers drop straight into **Satellite Spectator Mode** (zero login wall), click any streamer to drop into Ground POV + live Kick/Twitch PiP, or join the front as a **Viewer Ground Trooper**, while Streamers & Mods click **Deploy Node** (or **Login with Kick**).

## Core Ground War Systems

- **30-Day Expanding Frontier ("The Stormwall") & 3 Map Presets:** Play starts compact so Day 1 is action-packed, then monotonically lifts the Stormwall outward across stages as campaign day and active player count climb — preserving 100% of existing goo and fortifications. Choose between 3 theater presets via `MAP_PRESET`:
  - `us` (`320×196`) — Continental United States (default)
  - `corridor` (`260×240`) — Northeast Corridor (DC → Philadelphia → NYC → Boston)
  - `americas` (`200×260`) — North & South America
- **3-Role Camera Asymmetry:**
  - **Satellite Spectators:** Full strategic overview with click-in **Ground POV** camera follow and live **Kick / Twitch Stream PiP** embeds.
  - **Ground-Locked Streamers:** Tactical street-level view with directional **Compass**, **18-cell Local Radar**, **WASD / Click** waypoints, and optional **Street-Level GPS Slow-March** (`~150m` privacy fuzz — smoothly marches to your GPS pin with zero teleporting).
  - **Satellite Faction Mods (Mission Control):** Invited via private 6-char `Mod Invite Code` to direct macro strategy, spot threats, and engineer fortifications from orbit.
- **Viewer Ground Troopers (`🪖 Join Swarm`) & Sleeper Cells:** Viewers can deploy directly onto the battlefield as Ground Troopers to bolster pushes or infiltrate behind enemy lines — press **`Go Dark [G]`** to slip off enemy radar as a hidden **Sleeper Cell**, then **`Go Hot`** to trigger an explosive **Ambush Surge**!
- **360° Swarm Encirclement:** Flanking a streamer or pack from multiple quadrants applies escalating encirclement pressure — **`⚠️ PINCER (1.35×)`** and **`⚡ SURROUNDED (1.75×)`** — amplifying clash damage and slowing escapes.
- **5 Mod War Chest Tools:** Faction Mods spend the shared War Chest on:
  - **Walls (`$30`)** — Dam conserved goo behind mountain passes and choke points until breached into a **Dam-Break Flood**.
  - **Turrets (`$60`)** — Automated perimeter defense with **Sleeper radar** detection.
  - **Beacons (`$80`)** — Territory amplifier & spawn anchor with **Sleeper radar** detection.
  - **EW Signal Jammers (`$45`)** — Electronic warfare dome that blanks hostile radar & blinds enemy intel (countered by Bunker Buster).
  - **Ghost Decoys (`$25`)** — Spoofed radar signature to bait rival squads and split defenses.
- **Diplomacy, Care Packages & Trojan Horse Hijacks:**
  - **24h Coalition Pacts:** Temporary cross-faction non-aggression & coordination pacts.
  - **Streamer-Only Diplomacy:** Dramatic **On-Stream Betrayals**, faction **Schism (Split)** votes, and **Merge** proposals.
  - **Contested Care Packages:** High-value air drops unlocked only by holding **`≥75%` turf control** in the drop zone.
  - **10m Infected Trojan Horse Flag Hijack:** Capturing a rival flag infects the carrier's victim for 10 minutes — forcing them to **bleed the hijacker's goo** across the map while pulsing a biohazard alert across the War Room and OBS overlay.
- **Anti-P2W Viewer Companion Shop (`$5–$40`), Hit Contract Bounties & Swarm Pass:** Unlimited **Free Goo Cheers (`$0`)** (paused when a target is `💤 RESTING` offline), 8 tactical drops with transparent 3-way revenue splits (*Help*: **50% Streamer / 30% Prize Pool / 20% Platform**; *Sabotage*: **25% Victim Hazard Pay / 50% Prize Pool / 25% Platform**), **Hit Contract Bounties (`$25/$50/$100`)** auto-paid **70% to the hunter** who steals the target's flag, and the zero-P2W **$5 Season 1 Swarm Pass** cosmetic badge (**20% to referring streamer**). Paid Clash swings are hard-capped at **±35 per side**; supports live **Stripe Checkout** or zero-config **Beta Credits**.
- **Escalating Weekly War Score, Late-Joiner Rebel Drops & #1 Crown Bounty:** Weekly multipliers ramp `1.0x` → `1.5x` → `2.0x` → `3.0x` → `5.0x` (**Final 72h Sudden Death**), Day 2+ joiners drop with a shielded **Rebel Surge**, and the #1 faction wears a **2.0x Crown Bounty**.

## Routes

| Route | Purpose |
| :--- | :--- |
| `/` | Live 3D War Map (Spectator, Ground Trooper, Streamer, Mod & Admin controls) |
| `/shop` | 2-Tab Anti-P2W Viewer Companion Shop (`?target=<handle>` pre-selects a streamer) |
| `/overlay/:handle` | Transparent OBS Broadcast HUD (`?pos=tl\|tr\|bl\|br&mode=full\|compact\|clash-only&scale=0.8..1.5`) |
| `/irl/:handle` | Mobile Street-Level IRL GPS Companion (`?token=<tok>`, `1.1x–1.35x` boost, Slow-March & Hybrid mode) |
| `/timelapse` | 30-Day Saga Replay & Video Exporter (`Map Native`, `16:9 Landscape`, & `9:16 Vertical Shorts`) |
| `/health` | Lightweight JSON healthcheck endpoint for hosting probes & uptime monitors |
| `/api/chat-ingest` | Authenticated webhook (`POST`) for external Kick/Twitch/YouTube chat bridges to feed live hype |
| `/api/checkout/create` | Creates a Stripe Checkout session (`POST`) for shop drops, bounties, or the Season 1 Swarm Pass |
| `/api/stripe-webhook` | Signed Stripe webhook receiver (`POST`, HMAC-SHA256 verified & idempotent) |
| `/api/admin/payouts.csv` | Admin-only RFC-4180 CSV export of streamer earnings, drop counts & claimed bounties |

## Hosting & Environment Variables

Deploy on **Render** (`render.yaml`), **Railway** (`Dockerfile`), or any Node 22+ VPS. Postgres tables auto-migrate on startup and fluid snapshots checkpoint every 60s across restarts.

| Variable | Description |
| :--- | :--- |
| `MAP_PRESET` | Theater preset: `us` (`320×196`, default), `corridor` (`260×240`), or `americas` (`200×260`) |
| `DATABASE_URL` | Postgres connection string (e.g. Neon); falls back to local JSON if unset |
| `SESSION_SECRET` | Express session signing secret (set a strong random string in production) |
| `CHAT_INGEST_SECRET` | Shared bearer/header secret protecting `POST /api/chat-ingest` |
| `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `KICK_REDIRECT_URI` | Kick.com OAuth 2.1 (PKCE) credentials (`https://<domain>/auth/kick/callback`) |
| `GAME_PACING` | `campaign` (30-day live season, default) or `blitz` (fast demo pacing) |
| `CAMPAIGN_DURATION_DAYS` | Season length in days (default: `30`) |
| `DEV_ADMIN`, `ADMIN_KICK_IDS`, `COOKIE_SECURE` | Production security flags (`DEV_ADMIN=false`, `COOKIE_SECURE=true` behind HTTPS, comma-separated Kick admin IDs) |
| `PUBLIC_URL` | Canonical public HTTPS origin used for Stripe Checkout redirect URLs (e.g. `https://netwar.gg`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Optional Stripe API + webhook signing keys; enables live Checkout (Beta Credits active when unset) |
