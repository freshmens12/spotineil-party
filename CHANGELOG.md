# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- Listen Party service extracted from `spotineil-web`: the full `/api/v1/party`
  contract (create/join, snapshot, state, queue, chat, requests, decisions,
  settings, leave, end, public list) on one long-lived Node process with Postgres
  storage, plus public `/health` and `/api/v1/party/wake` probes.
- Real-time sync: `WS /api/v1/party/ws` broadcasts a fresh per-member snapshot to the
  room on every accepted change, and snapshots carry a `revision` counter (+1 per
  accepted change) so phones can drop stale updates. REST routes are unchanged.
  Requires the `revision` column from `spotineil-web` to be deployed first.

### Documentation
- Keep-awake notes: an external monitor can ping `/health` every 10–14 minutes to
  stop the free service spinning down, or it can be left to wake on demand.
