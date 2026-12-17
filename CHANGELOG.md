# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- Listen Party service extracted from `spotineil-web`: the full `/api/v1/party`
  contract (create/join, snapshot, state, queue, chat, requests, decisions,
  settings, leave, end, public list) on one long-lived Node process with Postgres
  storage, plus public `/health` and `/api/v1/party/wake` probes.

### Documentation
- Keep-awake notes: an external monitor can ping `/health` every 10–14 minutes to
  stop the free service spinning down, or it can be left to wake on demand.
