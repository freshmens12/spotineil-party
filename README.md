# Spotineil Party service

One small long-lived Node service for **Listen Party** only. It serves the same
`/api/v1/party...` HTTP contract that used to run as Vercel functions in
`spotineil-web`, against the same Supabase Postgres database, so installed
Spotineil Android apps keep working with no update while Vercel stays the front
door and proxies party calls here.

Room state lives in Postgres (`party_rooms`, `party_queue`, `party_members`,
`party_messages`, `party_requests`), never in memory. The schema is owned by
`spotineil-web` (`migrate()` in its `src/lib/db.ts`); this service never creates
or alters tables, and the admin panel's `/parties` page keeps reading the same
tables from `spotineil-web`.

## Routes

All party routes require the `x-api-key` header (same value as Vercel) except the
two probes below.

| Route | Purpose |
|---|---|
| `GET /health` | Public probe. No API key, no database. `200 {"ok":true}` |
| `GET /api/v1/party/wake` | Public wake probe. No API key, no database. `200 {"ok":true}` |
| `POST /api/v1/party` | Create a room, or join one when `code` is given |
| `GET /api/v1/party?device_id=&code=` | Room snapshot (also joins) |
| `DELETE /api/v1/party?device_id=&code=` | End the party (host only) |
| `POST /api/v1/party/state` | Playback state push (host, or member guest when approval is off) |
| `POST /api/v1/party/tracks` | Replace the queue (host) or append one track |
| `POST /api/v1/party/chat` | Chat message (member only) |
| `POST /api/v1/party/requests` | Song request, or theme request with `kind: "theme"` |
| `POST /api/v1/party/requests/decide` | Host approves/declines a request |
| `POST /api/v1/party/settings` | Host settings: approval, theme, name, visibility, `video` song/video mode |
| `POST /api/v1/party/leave` | Leave the room |
| `GET /api/v1/party/public?device_id=` | Public room list (never joins the caller) |
| `WS /api/v1/party/ws?code=&device_id=` | Room socket: live snapshots (see below); `x-api-key` header required |

Rules that must stay identical to the Vercel version: Google sign-in required for
create/join/snapshot (`403 {"error":"google_required"}`), ban check on every route,
6-character codes without O/0/I/1, public/private visibility, the 60-second
empty-room sweep, the 100-member cap, host-only rules and open-control guests.

## Real-time sync (WebSocket + revision)

Phones that have a socket URL connect **directly to this service** —
`wss://<service>.onrender.com/api/v1/party/ws?code=<code>&device_id=<device_id>` with
the same `x-api-key` header — because the Vercel rewrite proxy carries HTTP only.
The socket applies the same gates as the REST snapshot (API key, device ban, Google
sign-in) and additionally requires the caller to already be a member of a live room:
subscribing never joins. A successful connect immediately receives one snapshot.

Every room snapshot (REST and socket alike) carries a `revision` integer that starts
at 1 and goes up by exactly one on every accepted change: host/guest state push
(except a host push inside the 10-second guest-control window, which changes
nothing), queue replace/append, a new chat message (a duplicate `client_id` retry
does not count), a song/theme request, a host decision, settings, a member leaving,
and a member joining. Phones drop snapshots whose revision is older than the last one
they applied; older apps simply ignore the field.

On every change the service broadcasts a fresh snapshot to every socket in the room,
built per socket because parts of it differ per member (`mine`, `you_are_host`,
`can_control`). The party logic reports changes through `onPartyChange` in
`src/party.ts`; the broadcaster in `src/server.ts` closes a socket whose snapshot can
no longer be built (room ended or swept, member left). The service pings every 25 s
and drops sockets that do not pong; a pong also refreshes the member's presence, so
connected phones stay in the member list and their room is never swept while they
listen. Receiving socket traffic also keeps the free service awake.

Deploy order matters: the `revision` column is owned by `spotineil-web`
(`migrate()`), so deploy the web schema **before** a service build that reads it
(loading any signed-in admin page runs the migration). All REST routes are unchanged;
host state pushes still use REST.

## Run locally

```bash
npm install
cp .env.example .env   # fill DATABASE_URL and SPOTINEIL_API_KEY
npm run build
npm start              # listens on PORT (default 3000)
```

`DATABASE_URL`: this is a long-lived process, so prefer the Supabase **Session
pooler** string (port 5432). Vercel keeps using the transaction pooler (port
6543); a long-lived pool through transaction pooling can lose session state, so
the session pooler is the stable choice here.

## Deploy on Render (owner does this in the dashboard)

1. Push this repo to GitHub (`freshmens12/spotineil-party`).
2. In Render: **New → Web Service**, connect the repo.
3. Settings:
   - Runtime: **Node**
   - Region: **Singapore** (same as Vercel's `sin1`, closest to Supabase)
   - Instance type: **Free**
   - Build command: `npm ci && npm run build`
   - Start command: `npm start`
   - Health check path: `/health`
4. Environment variables:
   - `DATABASE_URL` — the Supabase session-pooler string (port 5432)
   - `SPOTINEIL_API_KEY` — the same value as in Vercel

   `PORT` is provided by Render; do not set it yourself.

A `render.yaml` blueprint with the same settings is included if you prefer
**New → Blueprint**.

Free services spin down after 15 minutes without traffic and take about a minute
to wake. Rooms survive restarts because all state is in Postgres.

### Keeping the free service awake (optional, no code)

Render free web services spin down after **15 minutes** with no inbound HTTP
request or WebSocket message, and take about a minute to wake. The free workspace
has **750 instance hours per month**, so one service kept awake 24/7 nearly uses
all of it. Two no-code options:

- **External uptime monitor (keeps it warm):** use any free uptime monitor (for
  example UptimeRobot or Better Stack) to ping
  `GET https://<party-service>.onrender.com/health` every **10–14 minutes**. The
  health route needs no API key and makes no database call, so the pings are cheap
  and still count as inbound traffic that resets the spin-down timer.
- **Run nothing:** accept a roughly one-minute wake the first time someone opens
  or joins a party after the service has been idle.

Do not use a Vercel cron job for this (Hobby cron runs at most once per day), and
do not ping every few seconds.

## Smoke checks

```bash
KEY=<the SPOTINEIL_API_KEY value>

curl -s https://<service>.onrender.com/health
# {"ok":true}

curl -s https://<service>.onrender.com/api/v1/party/wake
# {"ok":true}

curl -s -X POST https://<service>.onrender.com/api/v1/party \
  -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"device_id":"<signed-in device>","name":"Test party","tracks":[],"is_playing":false}'
# room snapshot with a 6-character code

curl -s "https://<service>.onrender.com/api/v1/party/public?device_id=<signed-in device>" \
  -H "x-api-key: $KEY"
# {"rooms":[...]}
```
