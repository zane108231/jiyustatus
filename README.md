# discord-status

A self-hosted clone of vyl-status-style custom Discord rich presence.
Uses Discord OAuth2 (`openid` + `sdk.social_layer_presence`) and the
`/users/@me/headless-sessions` API to show a custom "Playing" card on your
profile — server-side, works on desktop and mobile, no local client needed.

## setup

1. `npm install`
2. copy `.env.example` to `.env` and fill in values
3. create a Discord application (see below)
4. `npm start` → http://localhost:3000

For real use you need a public `BASE_URL` (Discord OAuth requires https in
production). Use a tunnel (cloudflared, ngrok) for local testing.

## creating the Discord application

1. go to https://discord.com/developers/applications → New Application
2. **OAuth2** page:
   - add redirect: `https://your-domain/callback` (must match BASE_URL exactly)
   - note the **Client ID** and **Client Secret**
3. the `sdk.social_layer_presence` scope may require the app to have Social SDK
   access — test the login flow first; if Discord rejects the scope you'll see
   an error on the authorize page
4. put client id/secret + BASE_URL + ENC_KEY into `.env`

## how it works

- `/api/login` → Discord authorize → `/callback` exchanges code for token
- token is AES-256-GCM encrypted in sqlite (`data/app.db`)
- "update now" / toggle-on → `POST discord.com/api/v10/users/@me/headless-sessions`
  with your activity → returns session token, presence goes live
- heartbeat every 15 min keeps the ~20 min session alive
- toggle-off / delete → `POST /users/@me/headless-sessions/delete`
- selecting the Streaming activity defaults its title to `Twitch` and its
  stream URL to `https://twitch.tv/twitch`. This publishes a type-1 activity;
  its title, details, state, image, and URL remain customizable. Discord's
  purple streaming marker comes from the streaming activity type and does not
  require that Twitch channel to be live. The URL is the destination for the
  Watch action.

## api

| endpoint | desc |
|---|---|
| GET /api/me | current user + saved card |
| POST /api/save | save card config (name/details/state/assets/buttons/timestamps) |
| POST /api/on | create/refresh headless presence session |
| POST /api/off | delete headless session |
| POST /api/upload | upload card image (raw body, content-type image/*) |
| POST /api/delete | wipe user data |
| POST /api/logout | logout |

## deploying on Render (free)

1. push this repo to GitHub (make sure `.env` and `data/` are NOT committed —
   they're gitignored)
2. Render dashboard → **New → Blueprint** → pick the repo → it reads `render.yaml`
3. fill in the env vars when prompted:
   - `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` — from the dev portal
   - `ENC_KEY` — `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   - `BASE_URL` — `https://<your-service>.onrender.com` (no trailing slash)
4. in the Discord dev portal → OAuth2 → add redirect:
   `https://<your-service>.onrender.com/callback`
5. keep it awake: UptimeRobot (free) → new HTTP monitor →
   `https://<your-service>.onrender.com/api/me` every 5 minutes.
   Without this the free instance sleeps after ~15min and presence dies.

### caveats on Render free

- **ephemeral disk**: sqlite db + uploaded images live in `data/` which is wiped
  on every redeploy/restart → users must re-login and re-upload images.
  (fine for personal use; a paid Render disk or Oracle Cloud fixes it)
- cold start: first request after a sleep takes ~30-60s; UptimeRobot ping
  hides this for presence purposes
