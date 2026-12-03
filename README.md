# ULTRA+ Watch Party Standalone Server

Independent **Node.js + TypeScript + Express + Socket.IO** backend for ULTRA+ Watch Party rooms, synchronized playback coordination, real-time chat, shared queue voting, waiting-room moderation, and WebRTC voice/video mesh signaling.

Designed for standalone deployment on **Railway** (`https://railway.com/`) with **zero mandatory Supabase SQL dependency**. Both authenticated ULTRA+ members and logged-out guests can create rooms, join rooms, chat, vote on queue items, sync playback, and use WebRTC audio/video.

---

## Architecture Overview

```text
+--------------------------+        HTTPS REST + Socket.IO        +-----------------------------------+
|  ULTRA+ React Frontend   | <----------------------------------> |  ultra-watch-party-server         |
|  - CreateWatchPartyPage  |   - /api/rooms (create/join/preview) |  - Express + Socket.IO            |
|  - WatchPartyPage        |   - /api/ice-servers (STUN + TURN)   |  - HMAC room tokens (wp_tok_v1)   |
|  - WatchPartyWebRTC      |   - playback/chat/queue/webrtc rooms |  - InMemoryStore or RedisStore    |
+--------------------------+                                      +-----------------------------------+
             ^                                                                      |
             |                     WebRTC P2P Mesh (Media)                          v (optional)
             +--------> Participant B Audio/Video Streams <-----------+   Railway Redis Add-on
                                                                          (@socket.io/redis-adapter)
```

### Provider Sync Registry Honesty

- **Watch-Party Enabled Adapters (`supported: true`)**:
  - `vidzen` (`VidZenWatchPartyAdapter`)
  - `moviesapi` (`MoviesApiWatchPartyAdapter`)
  - Both implement bidirectional `postMessage` playback commands (`play`, `pause`, `seek`, `requestStatus`) and echo-suppression guards, while noting `adapter_implemented_external_unverified` since external third-party embed behavior depends on the remote iframe origin in a live browser.
- **Not Watch-Party Enabled (`supported: false`)**:
  - `cinesrc` (`continue_watching_only_not_watch_party_verified`) — Continue Watching only
  - `cinezo` (`unsupported_for_watch_party`) — solo playback only

---

## Local Development

```bash
cd ultra-watch-party-server
cp .env.example .env
npm install
npm run dev
```

In a second terminal (in the ULTRA+ repository root), set or confirm your frontend environment:

```bash
# Root .env
VITE_WATCH_PARTY_SERVER_URL="http://localhost:4000"
```

When running the ULTRA+ frontend locally on `localhost` or `127.0.0.1`, `watchPartySocketClient.ts` automatically falls back to `http://127.0.0.1:4000` if `VITE_WATCH_PARTY_SERVER_URL` is unset. You can also test a live Railway URL at runtime via the **Endpoint** button on `/watch-party`.

### Verification & Test Commands

From the ULTRA+ root directory:

```bash
npm --prefix ultra-watch-party-server run lint
npm --prefix ultra-watch-party-server run build
npm --prefix ultra-watch-party-server test
```

---

## Environment Variables (`ultra-watch-party-server`)

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | Yes (Railway injects automatically) | `4000` | HTTP & Socket.IO listening port |
| `NODE_ENV` | Recommended | `development` | Set to `production` on Railway |
| `FRONTEND_ORIGINS` | **Recommended in production** | `https://ultraplus.ai.studio` (in prod) | Comma-separated allowed CORS origins (supports wildcard subdomains like `https://*.run.app`) |
| `ROOM_TOKEN_SECRET` | **Yes in production** | Ephemeral random in dev | Strong 32+ char secret for HMAC-SHA256 room session tokens (`wp_tok_v1`) |
| `REDIS_URL` | Optional (multi-instance) | *(empty)* | `redis://` or `rediss://` URL for shared room state & `@socket.io/redis-adapter` |
| `SUPABASE_JWT_SECRET` | Optional | *(empty)* | Enables optional verification of ULTRA+ member JWTs without querying Supabase SQL |
| `STUN_URLS` | Optional | Google public STUN | Comma-separated STUN ICE server URLs |
| `TURN_URLS` | Optional | *(empty)* | Comma-separated TURN server URLs for strict NAT / mobile networks |
| `TURN_USERNAME` | Optional | *(empty)* | Static TURN username (if not using ephemeral coturn REST secret) |
| `TURN_CREDENTIAL` | Optional | *(empty)* | Static TURN credential |
| `TURN_SHARED_SECRET` | Optional | *(empty)* | Ephemeral HMAC-SHA1 `coturn` REST API shared secret |
| `WEBRTC_MAX_MESH_PEERS` | Optional | `6` | Recommended client mesh peer cap returned by `/api/ice-servers` |
| `ROOM_TTL_MS` | Optional | `21600000` (6h) | Absolute room expiration TTL |
| `EMPTY_ROOM_GRACE_MS` | Optional | `300000` (5m) | Empty room cleanup grace period |
| `HOST_RECONNECT_GRACE_MS` | Optional | `30000` (30s) | Delay before promoting another connected viewer if the host disconnects |

---

## Deploying to Railway (GitHub UI — No CLI Required)

`ultra-watch-party-server/railway.json` pre-configures the Railway build command (`npm install --include=dev && npm run build`), start command (`npm start`), and healthcheck (`/health`).

1. **Create a New Service on Railway**
   - Push your ULTRA+ repository to GitHub.
   - Sign in at `https://railway.com/`, click **New Project → Deploy from GitHub repo**, and select your ULTRA+ repository.
   - Open **Service Settings → Source → Root Directory** and set it to:
     ```text
     ultra-watch-party-server
     ```

2. **Set Required Production Variables**
   In Railway **Variables**, add:
   - `NODE_ENV=production`
   - `ROOM_TOKEN_SECRET=<generate any random 32+ character string>`
   - `FRONTEND_ORIGINS=https://ultraplus.ai.studio,https://*.run.app` *(replace or append any custom domain or AI Studio preview origin you use)*
   - *(Optional)* `REDIS_URL=${{Redis.REDIS_URL}}` if you attach Railway's Redis plugin for multi-replica scaling.
   - *(Optional)* `TURN_URLS` + `TURN_SHARED_SECRET` (or `TURN_USERNAME` / `TURN_CREDENTIAL`) if you provision a TURN relay.

3. **Generate Public Domain**
   - In **Service Settings → Networking**, click **Generate Domain** to get `https://<your-service>.up.railway.app` (or attach a custom domain).
   - Visit `https://<your-service>.up.railway.app/health` and confirm it returns `{"status":"ok",...}`.

4. **Connect the ULTRA+ Frontend**
   - Set `VITE_WATCH_PARTY_SERVER_URL=https://<your-service>.up.railway.app` in your ULTRA+ frontend build/deployment environment (or paste it into the **Endpoint** dialog on `/#/party`) and republish/redeploy the frontend.
   - Open `/#/party` on ULTRA+ and confirm the status indicator shows **Watch Party Realtime Server Connected**.

---

## Scaling & NAT Traversal Notes

- **Single Instance (`InMemoryRoomStore`)**: Supports active rooms cleanly out of the box with zero external database setup.
- **Horizontal Scaling (`RedisRoomStore` + `@socket.io/redis-adapter`)**: Attach Railway Redis (`REDIS_URL`) to synchronize room state and Socket.IO broadcasts across multiple replicas.
- **WebRTC Beyond ~6 Participants**: The frontend implements a true peer-to-peer WebRTC mesh with STUN/TURN fetched dynamically from `/api/ice-servers`. Peer-to-peer mesh bandwidth scales as $O(N^2)$; rooms larger than 6 simultaneous cameras/microphones should upgrade signaling to an SFU (such as LiveKit).
