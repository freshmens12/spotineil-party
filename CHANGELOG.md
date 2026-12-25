# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- **Queue votes**: `POST /api/v1/party/votes` (`{device_id, code, media_id, vote}`) and a
  trailing `votes` array in snapshots; broadcasts on change. Needs `party_votes` from
  `spotineil-web` deployed first.
- **Party recap**: played songs are recorded on accepted state pushes and a recap is stored
  for 24 hours when a room ends or is swept; `GET /api/v1/party/recap?device_id=&code=`
  serves it. Snapshots gain trailing `added_by`. Needs `party_played` and `party_recaps`.
- **Chat replies and join/leave notices**: `reply_to` accepted on `/api/v1/party/chat`,
  trailing `kind, reply_to, reply_name, reply_text` on snapshot messages and `system`
  join/leave rows. Needs the `party_messages` `kind` and `reply_to` columns.
- Listen Party service extracted from `spotineil-web`: the full `/api/v1/party`
  contract (create/join, snapshot, state, queue, chat, requests, decisions,
  settings, leave, end, public list) on one long-lived Node process with Postgres
  storage, plus public `/health` and `/api/v1/party/wake` probes.
- Real-time sync: `WS /api/v1/party/ws` broadcasts a fresh per-member snapshot to the
  room on every accepted change, and snapshots carry a `revision` counter (+1 per
  accepted change) so phones can drop stale updates. REST routes are unchanged.
  Requires the `revision` column from `spotineil-web` to be deployed first.
- Room-wide **video mode**: the host can set `video` in `/api/v1/party/settings`
  (true/false/1/0), snapshots carry `video: boolean` (additive; old apps ignore it) and
  `party_rooms.video` defaults to 0. Requires the `video` column from `spotineil-web` to
  be deployed first.

### Documentation
- Keep-awake notes: an external monitor can ping `/health` every 10–14 minutes to
  stop the free service spinning down, or it can be left to wake on demand.
