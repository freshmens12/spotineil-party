# Spotineil Party service — guide for future sessions

The long-lived Node service behind **Listen Party**. `spotineil-web` (Vercel,
`https://spotineil.vercel.app`) is the front door and proxies `/api/v1/party...`
here once `PARTY_BACKEND_URL` is set in Vercel; installed Android apps therefore
need no update. All room state is in the shared Supabase Postgres database.

## Stack

- Node 22 + TypeScript, plain `node:http` (no framework) + `ws` for the room socket,
  `pg` with one pool (`max: 5`).
- `src/server.ts` — HTTP routes plus the WebSocket broadcaster. HTTP handler bodies
  mirror the Next.js route files in `spotineil-web/src/app/api/v1/party/` one-for-one:
  same validation order, status codes and error strings. Keep them in step. Routes:
  create/join, snapshot, state, tracks, chat (optional `reply_to`), requests,
  requests/decide, settings, leave, end, public, wake, **`POST /api/v1/party/votes`**
  (toggle a "Want this next" vote on an upcoming song) and **`GET /api/v1/party/recap`**
  (read-only 24 h recap of an ended party, 404 when missing or old panel), plus
  `WS /api/v1/party/ws`.
- Snapshot additions (all trailing, old apps ignore them): `revision`, `server_now`,
  `video`, `messages[].kind/reply_to/reply_name/reply_text`, `votes`
  (`media_id, count, mine, voters`), `added_by` (names parallel to `tracks`).
  `party_messages.kind` (`chat`/`system`) marks join/leave notices; `party_votes`,
  `party_played` and `party_recaps` are written by the copy in `src/party.ts`.
- `src/party.ts` — ported party logic from `spotineil-web/src/lib/party.ts`. Same SQL.
  Additions the web copy also carries: the room `revision` counter (in every snapshot,
  +1 per accepted change) and room `video` mode (`party_rooms.video`, snapshot `video`,
  host `/settings` field). This copy alone adds `onPartyChange` notifications
  and `partySocketSnapshot()` (read-only snapshot for a connected member; never joins
  or sweeps) for the broadcaster.
- `src/auth.ts` — `x-api-key` check, rate limits, `callerOf`, ban check (`getBan`).
- `src/db.ts` — pool + query helpers only. This service **never migrates**: the
  schema is owned by `spotineil-web` (`migrate()` in its `src/lib/db.ts`).

## Commands

```bash
npm install
cp .env.example .env    # DATABASE_URL (session pooler, port 5432), SPOTINEIL_API_KEY
npm run build
npm start               # PORT from env (Render provides it), default 3000
```

## Rules

- Public probes `GET /health` and `GET /api/v1/party/wake` take no API key and make
  no database call. Keep them that way — Render health checks and the app's wake
  call depend on it.
- `WS /api/v1/party/ws?code=&device_id=`: same gates as the REST snapshot (API key,
  ban, Google) **plus existing membership** — subscribing never joins. Broadcasts are
  built per socket (`mine`/`you_are_host`/`can_control` differ); a socket whose member
  snapshot disappears (end, sweep, leave) is closed. Ping every 25 s; a pong refreshes
  member presence (`touchPartyMember`) so connected phones are never swept. Phones
  reach this socket **directly on Render**, not through the Vercel rewrite (HTTP-only).
- Deploy `spotineil-web`'s schema (`revision`, `video`, `party_messages.kind`/`reply_to`,
  tables `party_votes`, `party_played`, `party_recaps`) **before** a service build that
  reads them, or every party route fails on the missing column/table. This service still
  never migrates.
- Never commit secrets. `DATABASE_URL` and `SPOTINEIL_API_KEY` live only in Render
  env settings and the local git-ignored `.env`.
- Do not push or deploy until the owner says **go**.
- Panels never show track names or chat content; this service only serves the app
  contract, but keep error strings and JSON fields identical to the Vercel version.

## Deploy

Render Web Service, Node runtime, **Singapore**, free instance.
Build `npm ci && npm run build`, start `npm start`, health check `/health`.
See `README.md` for the full checklist and `render.yaml` for the blueprint form.
