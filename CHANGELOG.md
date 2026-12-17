# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- Listen Party service extracted from `spotineil-web`: the full `/api/v1/party`
  contract (create/join, snapshot, state, queue, chat, requests, decisions,
  settings, leave, end, public list) on one long-lived Node process with Postgres
  storage, plus public `/health` and `/api/v1/party/wake` probes.
