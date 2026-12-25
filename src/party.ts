import { randomInt } from "node:crypto";
import type { Caller } from "./auth";
import { id, nowIso, row, rows, run, transaction } from "./db";

/**
 * Listen parties: one host phone plays, everyone in the room follows the same queue and
 * position. Signed-in (Google) accounts only. Rooms can be public, carry chat, song and
 * theme requests and host settings, cap at 100 people, and end when the host ends them or
 * nobody checks in for 60 seconds. With approval off, member guests may drive playback.
 */

export type { Caller };

export type PartyFail = { ok: false; status: number; error: string };

export type PartyMemberView = { name: string; is_host: boolean; last_seen_at: string };

export type PartyMessageView = {
  id: string;
  client_id: string | null;
  name: string;
  text: string;
  mine: boolean;
  /** "chat" or "system" (join/leave notice). */
  kind: string;
  reply_to: string | null;
  reply_name: string | null;
  reply_text: string | null;
};

export type PartyVoteView = {
  media_id: string;
  count: number;
  mine: boolean;
  voters: string[];
};

export type PartyRecapTrack = { track: string; added_by: string | null; played_at: string };

export type PartyRecap = {
  code: string;
  name: string;
  ended_at: string;
  host: string;
  members: string[];
  played: PartyRecapTrack[];
};

export type PartyRequestView = {
  id: string;
  name: string;
  track: string;
  kind: string;
  theme: string | null;
  status: "pending" | "approved" | "declined";
  mine: boolean;
};

export type PartySnapshot = {
  code: string;
  name: string;
  host_user_id: string;
  you_are_host: boolean;
  can_control: boolean;
  tracks: string[];
  current_index: number;
  position_ms: number;
  is_playing: boolean;
  server_time: number;
  server_now: number;
  /** Goes up on every accepted room change; phones drop socket snapshots older than the last one they applied. */
  revision: number;
  member_count: number;
  host_present: boolean;
  require_approval: boolean;
  theme: string;
  is_public: boolean;
  /** Video mode: everyone in the room shows the current song's music video. */
  video: boolean;
  members: PartyMemberView[];
  messages: PartyMessageView[];
  requests: PartyRequestView[];
  /** "Want this next" votes on upcoming songs (only songs still in the queue). */
  votes: PartyVoteView[];
  /** The name of who added each queued song, parallel to `tracks` (null when unknown). */
  added_by: (string | null)[];
};

export type JoinPartyResult =
  | { status: "not_found" }
  | { status: "full" }
  | { status: "google_required" }
  | { status: "joined"; snapshot: PartySnapshot };

export type PublicPartyView = {
  code: string;
  name: string;
  member_count: number;
  theme: string;
  is_playing: boolean;
  track: string | null;
  current_index: number;
  position_ms: number;
  server_time: number;
  server_now: number;
};

type PartyRoomRow = {
  code: string;
  name: string;
  host_user_id: string;
  is_live: number;
  current_index: number;
  position_ms: number;
  is_playing: number;
  require_approval: number;
  theme: string;
  is_public: number;
  video: number;
  revision: number;
  state_at: string | null;
  state_user_id: string | null;
  created_at: string;
  updated_at: string;
  host_seen_at: string;
};

/** A member counts as present while this young. */
const MEMBER_WINDOW_MS = 45_000;
/** A room with nobody checked in for this long ends. */
const EMPTY_ROOM_MS = 60_000;
/** The host pushes every ~2 s, so 15 s of quiet means the phone is likely gone. */
const HOST_WINDOW_MS = 15_000;
/** After a controlling guest pushes state, host pushes are ignored for this long. */
const GUEST_CONTROL_WINDOW_MS = 10_000;
const MAX_MEMBERS = 100;
const MAX_QUEUE = 500;
const MAX_CHAT = 300;
const MAX_MESSAGES = 200;
const MAX_REQUESTS = 100;
const MAX_VOTERS = 100;
const RECAP_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_RECAP_TRACKS = 400;
const MAX_RECAP_BYTES = 2_000_000;

export const PARTY_THEMES = [
  "disco",
  "neon",
  "sunset",
  "retro",
  "chill",
  "mono",
  "ocean",
  "galaxy",
  "forest",
  "candy",
  "fire",
  "aurora",
] as const;
export type PartyTheme = (typeof PARTY_THEMES)[number];

/** Code alphabet without look-alikes (no O/0, I/1) — same as shared playlists, so codes never clash. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeCode(length = 6) {
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

async function freshCode(): Promise<string> {
  for (let tries = 0; tries < 8; tries += 1) {
    const code = makeCode();
    const room = await row<{ code: string }>("SELECT code FROM party_rooms WHERE code = $1", [code]);
    const playlist = await row<{ code: string }>("SELECT code FROM shared_playlists WHERE code = $1", [code]);
    if (!room && !playlist) return code;
  }
  return makeCode(8);
}

async function loadRoom(code: string): Promise<PartyRoomRow | undefined> {
  return row<PartyRoomRow>(
    `SELECT code, name, host_user_id, is_live, current_index, position_ms, is_playing,
            require_approval, theme, is_public, video, revision, state_at, state_user_id, created_at, updated_at, host_seen_at
     FROM party_rooms WHERE code = $1`,
    [code],
  );
}

/**
 * The room if it exists and was not ended. Rooms end on an explicit End party (DELETE)
 * or by the empty-room sweep once nobody has checked in for 60 seconds.
 */
async function loadLiveRoom(code: string): Promise<PartyRoomRow | null> {
  const room = await loadRoom(code);
  if (!room) return null;
  if (Number(room.is_live) === 0) return null;
  return room;
}

const isHost = (room: PartyRoomRow, caller: Caller) => room.host_user_id === caller.userId;

/** Parties are for signed-in accounts only; guest device rows have no email. */
const hasGoogleAccount = (caller: Caller) => Boolean(caller.email?.trim());
const GOOGLE_REQUIRED: PartyFail = { ok: false, status: 403, error: "google_required" };

async function memberRow(code: string, userId: string) {
  return row<{ name: string | null; is_host: number; last_seen_at: string }>(
    "SELECT name, is_host, last_seen_at FROM party_members WHERE code = $1 AND user_id = $2",
    [code, userId],
  );
}

/**
 * The playback anchor: when the host last reported playback (`state_at`, falling back to
 * `updated_at` for rooms created before the column existed). Queue edits bump `updated_at`
 * but never this, so guests' projected position does not jump backwards.
 */
function stateEpoch(room: { state_at: string | null; updated_at: string }): number {
  const parsed = Date.parse(room.state_at ?? room.updated_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Deletes everything a room owns, in end-party order. Runs inside the caller's transaction. */
async function deleteRoomRows(
  c: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  code: string,
) {
  await c.query("DELETE FROM party_messages WHERE code = $1", [code]);
  await c.query("DELETE FROM party_requests WHERE code = $1", [code]);
  await c.query("DELETE FROM party_queue WHERE code = $1", [code]);
  await c.query("DELETE FROM party_votes WHERE code = $1", [code]);
  await c.query("DELETE FROM party_played WHERE code = $1", [code]);
  await c.query("DELETE FROM party_members WHERE code = $1", [code]);
  await c.query("DELETE FROM party_rooms WHERE code = $1", [code]);
}

/**
 * Ends rooms nobody has checked into for 60 seconds (created more than 60 seconds ago, so
 * a just-created room is never raced). Lazy by design: party polls refresh the caller's
 * member row, so an active room is never swept. Returns how many rooms were ended.
 */
export async function sweepEmptyPartyRooms(): Promise<number> {
  const cutoff = new Date(Date.now() - EMPTY_ROOM_MS).toISOString();
  const stale = await rows<{ code: string }>(
    `SELECT r.code
     FROM party_rooms r
     WHERE r.is_live = 1 AND r.created_at < $1
       AND NOT EXISTS (
         SELECT 1 FROM party_members m
         WHERE m.code = r.code AND m.last_seen_at >= $1
       )
     ORDER BY r.created_at ASC`,
    [cutoff],
  );
  for (const room of stale) {
    await savePartyRecap(room.code);
    await transaction(async (c) => {
      await deleteRoomRows(c, room.code);
    });
    // Any socket still attached to the swept room is closed by the broadcaster.
    notifyPartyChange(room.code);
  }
  return stale.length;
}

/**
 * Inserts or refreshes a member. The host is always allowed; a new guest is refused once the
 * room has 100 rows. Returns "full" without inserting, so snapshot polls can quietly skip it.
 */
async function ensureMember(
  code: string,
  room: PartyRoomRow,
  caller: Caller,
  name?: string | null,
): Promise<"member" | "joined" | "full"> {
  const at = nowIso();
  const clean = name?.trim().slice(0, 120) || null;
  const host = isHost(room, caller);
  const existing = await memberRow(code, caller.userId);

  if (existing) {
    await run(
      `UPDATE party_members SET last_seen_at = $1, name = COALESCE($2, name), is_host = CASE WHEN $3 THEN 1 ELSE is_host END
       WHERE code = $4 AND user_id = $5`,
      [at, clean, host, code, caller.userId],
    );
    return "member";
  }

  if (!host) {
    // Stale rows must not lock anyone out: drop members unseen for the empty-room window
    // before counting seats.
    const pruneCutoff = new Date(Date.now() - EMPTY_ROOM_MS).toISOString();
    await run("DELETE FROM party_members WHERE code = $1 AND last_seen_at < $2", [code, pruneCutoff]);
    const count = await row<{ n: number }>("SELECT COUNT(*)::int AS n FROM party_members WHERE code = $1", [code]);
    if ((count?.n ?? 0) >= MAX_MEMBERS) return "full";
  }

  await run(
    `INSERT INTO party_members (code, user_id, name, is_host, joined_at, last_seen_at)
     VALUES ($1,$2,$3,$4,$5,$5)
     ON CONFLICT (code, user_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
    [code, caller.userId, clean ?? caller.name, host ? 1 : 0, at],
  );
  // A join notice for the room chat (the host's own row is inserted directly on create, so
  // creating a room never posts one).
  await insertSystemMessage(code, caller.userId, `${clean ?? caller.name ?? "Guest"} joined`, at);
  // A brand-new member changes the room for everyone else (the member list), so the
  // revision goes up here — every caller of ensureMember gets that for free.
  await bumpRevision(code);
  notifyPartyChange(code);
  return "joined";
}

async function refreshMember(code: string, userId: string) {
  await run("UPDATE party_members SET last_seen_at = $1 WHERE code = $2 AND user_id = $3", [
    nowIso(),
    code,
    userId,
  ]);
}

/** Appends a song at the end, refusing to go past 500. True when the row was added. */
async function appendToQueue(code: string, trackJson: string, addedBy: string): Promise<boolean> {
  const added = await run(
    `INSERT INTO party_queue (id, code, position, json, added_by, added_at)
     SELECT $1,$2,COALESCE(MAX(position), -1) + 1,$3,$4,$5
     FROM party_queue WHERE code = $2
     HAVING COUNT(*) < ${MAX_QUEUE}`,
    [id(), code, trackJson, addedBy, nowIso()],
  );
  return added > 0;
}

async function bumpRoom(code: string) {
  await run("UPDATE party_rooms SET updated_at = $1, revision = revision + 1 WHERE code = $2", [nowIso(), code]);
}

/** Revision only: for accepted changes that do not touch `updated_at` (chat, requests, leave). */
async function bumpRevision(code: string) {
  await run("UPDATE party_rooms SET revision = revision + 1 WHERE code = $1", [code]);
}

/** The media id inside one PlayableMedia JSON (same rule as collab.ts), or null. */
function mediaIdOfTrack(trackJson: string): string | null {
  try {
    const t = JSON.parse(trackJson) as { mediaId?: unknown; id?: unknown };
    const value = typeof t.mediaId === "string" ? t.mediaId : typeof t.id === "string" ? t.id : "";
    return value.trim() || null;
  } catch {
    return null;
  }
}

/** Display names for some user ids in a room: member name, then user name/email, then "Guest". */
async function memberNamesFor(code: string, userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(userIds.filter((u) => u && u.length > 0))];
  if (!ids.length) return out;
  const found = await rows<{ user_id: string; mname: string | null; display_name: string | null; email: string | null }>(
    `SELECT m.user_id, m.name AS mname, u.display_name, u.email
     FROM party_members m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.code = $1 AND m.user_id = ANY($2)`,
    [code, ids],
  );
  for (const f of found) out.set(f.user_id, f.mname ?? f.display_name ?? f.email ?? "Guest");
  const missing = ids.filter((userId) => !out.has(userId));
  if (missing.length) {
    const users = await rows<{ id: string; display_name: string | null; email: string | null }>(
      "SELECT id, display_name, email FROM users WHERE id = ANY($1)",
      [missing],
    );
    for (const u of users) out.set(u.id, u.display_name ?? u.email ?? "Guest");
  }
  return out;
}

/** The name of who added a song, or null when unknown. */
async function addedByName(code: string, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const map = await memberNamesFor(code, [userId]);
  return map.get(userId) ?? null;
}

/** The room's queue rows in order. */
async function queueRows(code: string): Promise<{ json: string; added_by: string | null }[]> {
  return rows<{ json: string; added_by: string | null }>(
    "SELECT json, added_by FROM party_queue WHERE code = $1 ORDER BY position ASC, added_at ASC",
    [code],
  );
}

/** Drops votes for songs that are no longer in the room's queue. */
async function pruneVotes(code: string): Promise<void> {
  const list = await queueRows(code);
  const ids = list.map((r) => mediaIdOfTrack(r.json)).filter((v): v is string => Boolean(v));
  if (!ids.length) {
    await run("DELETE FROM party_votes WHERE code = $1", [code]);
    return;
  }
  await run("DELETE FROM party_votes WHERE code = $1 AND NOT (media_id = ANY($2))", [code, ids]);
}

/** Records the song now at [currentIndex] in party_played unless it is the same as the last one. */
async function recordPartyPlayed(code: string, currentIndex: number, at: string): Promise<void> {
  const list = await queueRows(code);
  const current = list[currentIndex];
  if (!current) return;
  const mediaId = mediaIdOfTrack(current.json) ?? `idx:${currentIndex}`;
  const last = await row<{ media_id: string }>(
    "SELECT media_id FROM party_played WHERE code = $1 ORDER BY played_at DESC, id DESC LIMIT 1",
    [code],
  );
  if (last && last.media_id === mediaId) return;
  const who = await addedByName(code, current.added_by);
  await run(
    "INSERT INTO party_played (id, code, media_id, json, added_by, played_at) VALUES ($1,$2,$3,$4,$5,$6)",
    [id(), code, mediaId, current.json, who, at],
  );
}

/** Appends a join/leave notice to the room chat (kind = 'system'). */
async function insertSystemMessage(code: string, userId: string, text: string, at: string): Promise<void> {
  await run(
    `INSERT INTO party_messages (id, code, user_id, name, text, client_id, kind, reply_to, created_at)
     VALUES ($1,$2,$3,'',$4,NULL,'system',NULL,$5)`,
    [id(), code, userId, text, at],
  );
}

/** Saves the end-of-party recap for 24 hours. Called before a room's rows are deleted. */
async function savePartyRecap(code: string): Promise<void> {
  const room = await loadRoom(code);
  if (!room) return;
  const endedAt = nowIso();
  const list = await queueRows(code);
  const playedRows = await rows<{ json: string; added_by: string | null; played_at: string }>(
    "SELECT json, added_by, played_at FROM party_played WHERE code = $1 ORDER BY played_at ASC, id ASC",
    [code],
  );
  let played: PartyRecapTrack[];
  if (playedRows.length) {
    played = playedRows.map((p) => ({ track: p.json, added_by: p.added_by ?? null, played_at: p.played_at }));
  } else {
    // Nobody pushed a state yet: the queue up to the current song, stamped with updated_at.
    const upto = Math.max(0, Math.floor(Number(room.current_index) || 0));
    const names = await memberNamesFor(
      code,
      list.slice(0, upto + 1).map((r) => r.added_by ?? "").filter((v) => v.length > 0),
    );
    played = list.slice(0, upto + 1).map((r) => ({
      track: r.json,
      added_by: r.added_by ? names.get(r.added_by) ?? null : null,
      played_at: room.updated_at,
    }));
  }
  const since = new Date(Date.now() - MEMBER_WINDOW_MS).toISOString();
  const present = await rows<{ name: string | null; display_name: string | null; email: string | null }>(
    `SELECT m.name, u.display_name, u.email
     FROM party_members m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.code = $1 AND m.last_seen_at >= $2
     ORDER BY m.is_host DESC, m.joined_at ASC LIMIT ${MAX_MEMBERS}`,
    [code, since],
  );
  const recap: PartyRecap = {
    code,
    name: room.name,
    ended_at: endedAt,
    host: (await addedByName(code, room.host_user_id)) ?? "Guest",
    members: present.map((m) => m.name ?? m.display_name ?? m.email ?? "Guest"),
    played,
  };
  if (recap.played.length > MAX_RECAP_TRACKS) recap.played = recap.played.slice(recap.played.length - MAX_RECAP_TRACKS);
  while (recap.played.length > 1 && JSON.stringify(recap).length > MAX_RECAP_BYTES) recap.played.shift();
  const cutoff = new Date(Date.now() - RECAP_KEEP_MS).toISOString();
  await run("DELETE FROM party_recaps WHERE created_at < $1", [cutoff]);
  await run(
    `INSERT INTO party_recaps (code, json, created_at) VALUES ($1,$2,$3)
     ON CONFLICT (code) DO UPDATE SET json = EXCLUDED.json, created_at = EXCLUDED.created_at`,
    [code, JSON.stringify(recap), endedAt],
  );
}

/** The stored recap of an ended party, or null when missing or older than 24 hours. */
export async function getPartyRecap(code: string): Promise<PartyRecap | null> {
  const cutoff = new Date(Date.now() - RECAP_KEEP_MS).toISOString();
  await run("DELETE FROM party_recaps WHERE created_at < $1", [cutoff]);
  const saved = await row<{ json: string; created_at: string }>(
    "SELECT json, created_at FROM party_recaps WHERE code = $1",
    [code],
  );
  if (!saved || saved.created_at < cutoff) return null;
  try {
    return JSON.parse(saved.json) as PartyRecap;
  } catch {
    return null;
  }
}

/** A "Want this next" vote on an upcoming song. A repeat vote or unvote changes nothing. */
export async function togglePartyVote(
  code: string,
  caller: Caller,
  mediaId: string,
  vote: boolean,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const room = await loadLiveRoom(code);
  if (!room) return { ok: false, status: 404, error: "not found" };
  const member = await memberRow(code, caller.userId);
  if (!member) return { ok: false, status: 403, error: "join first" };
  await refreshMember(code, caller.userId);

  const list = await queueRows(code);
  const index = list.findIndex((r) => mediaIdOfTrack(r.json) === mediaId);
  const currentIndex = Number(room.current_index) || 0;
  if (index < 0 || index <= currentIndex) return { ok: false, status: 400, error: "not upcoming" };

  let changed = 0;
  if (vote) {
    changed = await run(
      `INSERT INTO party_votes (code, media_id, user_id, created_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`,
      [code, mediaId, caller.userId, nowIso()],
    );
  } else {
    changed = await run(
      "DELETE FROM party_votes WHERE code = $1 AND media_id = $2 AND user_id = $3",
      [code, mediaId, caller.userId],
    );
  }
  if (changed > 0) {
    await pruneVotes(code);
    await bumpRevision(code);
    notifyPartyChange(code);
  }
  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/**
 * Change notifications for the WebSocket broadcaster (server.ts): fired after a mutation has
 * been written, with the room code. Listeners must not throw (guarded anyway) and must not
 * call back into mutations — building a snapshot for broadcast is read-only.
 */
export type PartyChangeListener = (code: string) => void;
const changeListeners = new Set<PartyChangeListener>();

export function onPartyChange(listener: PartyChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyPartyChange(code: string) {
  for (const listener of changeListeners) {
    try {
      listener(code);
    } catch (e) {
      console.error("party change listener failed:", e);
    }
  }
}

type HostCheck = { room: PartyRoomRow } | { fail: PartyFail };

/** The room plus proof the caller hosts it, or the error the route should answer with. */
async function hostRoom(code: string, caller: Caller): Promise<HostCheck> {
  const room = await loadLiveRoom(code);
  if (!room) return { fail: { ok: false, status: 404, error: "not found" } };
  if (!isHost(room, caller)) return { fail: { ok: false, status: 403, error: "host only" } };
  return { room };
}

/**
 * Makes a room from the host's current queue and playback state. Retries if the code was taken.
 * Signed-in (Google) accounts only; `memberName` is the host's in-room display name.
 */
export async function createPartyRoom(
  name: string,
  tracks: string[],
  caller: Caller,
  isPlaying: boolean,
  positionMs: number,
  isPublic = false,
  memberName: string | null = null,
): Promise<PartySnapshot | PartyFail> {
  if (!hasGoogleAccount(caller)) return GOOGLE_REQUIRED;
  await sweepEmptyPartyRooms();
  const roomName = name.trim().slice(0, 120) || "My party";
  const hostName = memberName?.trim().slice(0, 120) || caller.name;
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = await freshCode();
    const at = nowIso();
    try {
      await transaction(async (c) => {
        await c.query(
          `INSERT INTO party_rooms (code, name, host_user_id, is_live, current_index, position_ms, is_playing, require_approval, theme, is_public, state_at, state_user_id, created_at, updated_at, host_seen_at)
           VALUES ($1,$2,$3,1,0,$4,$5,1,'disco',$7,$6,$3,$6,$6,$6)`,
          [code, roomName, caller.userId, positionMs, isPlaying ? 1 : 0, at, isPublic ? 1 : 0],
        );
        for (const [index, track] of tracks.slice(0, MAX_QUEUE).entries()) {
          await c.query(
            "INSERT INTO party_queue (id, code, position, json, added_by, added_at) VALUES ($1,$2,$3,$4,$5,$6)",
            [id(), code, index, track, caller.userId, at],
          );
        }
        await c.query(
          "INSERT INTO party_members (code, user_id, name, is_host, joined_at, last_seen_at) VALUES ($1,$2,$3,1,$4,$4)",
          [code, caller.userId, hostName, at],
        );
      });
      notifyPartyChange(code);
      const snapshot = await partySnapshot(code, caller);
      if (!snapshot) throw new Error("party room vanished right after create");
      return snapshot;
    } catch (e) {
      lastError = e;
      if ((e as { code?: string })?.code !== "23505") throw e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("could not create party room");
}

/** Joins (or refreshes) a member. Distinguishes a missing room from a full one. Signed-in only. */
export async function joinPartyRoom(code: string, caller: Caller, name: string | null): Promise<JoinPartyResult> {
  if (!hasGoogleAccount(caller)) return { status: "google_required" };
  await sweepEmptyPartyRooms();
  const room = await loadLiveRoom(code);
  if (!room) return { status: "not_found" };
  const joined = await ensureMember(code, room, caller, name);
  if (joined === "full") return { status: "full" };
  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { status: "not_found" };
  return { status: "joined", snapshot };
}

/**
 * The room as it is now, or null when it is missing or ended. Reading it marks the caller
 * present; a non-member polling a full room is not inserted and still gets the snapshot.
 */
export async function partySnapshot(code: string, caller: Caller): Promise<PartySnapshot | null> {
  await sweepEmptyPartyRooms();
  let room = await loadLiveRoom(code);
  if (!room) return null;

  const joined = await ensureMember(code, room, caller);
  // A new member bumped the revision inside ensureMember; reload so this answer carries it.
  if (joined === "joined") room = (await loadLiveRoom(code)) ?? room;
  return buildPartySnapshot(room, caller, joined !== "full");
}

/**
 * The snapshot for a connected WebSocket: the caller must already be a member (subscribing
 * never joins), presence is refreshed, and nothing sweeps or notifies — broadcasters call
 * this per socket, so it stays a pure read plus the caller's own presence touch.
 */
export async function partySocketSnapshot(code: string, caller: Caller): Promise<PartySnapshot | null> {
  const room = await loadLiveRoom(code);
  if (!room) return null;
  const member = await memberRow(code, caller.userId);
  if (!member) return null;
  await refreshMember(code, caller.userId);
  return buildPartySnapshot(room, caller, true);
}

/** Presence touch for a connected socket (its pong arrived), so the member stays listed. */
export async function touchPartyMember(code: string, caller: Caller): Promise<void> {
  await refreshMember(code, caller.userId);
}

async function buildPartySnapshot(room: PartyRoomRow, caller: Caller, isMember: boolean): Promise<PartySnapshot> {
  const code = room.code;

  const tracks = await rows<{ json: string; added_by: string | null }>(
    "SELECT json, added_by FROM party_queue WHERE code = $1 ORDER BY position ASC, added_at ASC",
    [code],
  );
  const queueMediaIds = tracks.map((t) => mediaIdOfTrack(t.json)).filter((v): v is string => Boolean(v));
  const adderNames = await memberNamesFor(
    code,
    tracks.map((t) => t.added_by ?? "").filter((v) => v.length > 0),
  );
  const addedBy = tracks.map((t) => (t.added_by ? adderNames.get(t.added_by) ?? null : null));
  const since = new Date(Date.now() - MEMBER_WINDOW_MS).toISOString();
  const members = await rows<{
    name: string | null;
    display_name: string | null;
    email: string | null;
    is_host: number;
    last_seen_at: string;
  }>(
    `SELECT m.name, u.display_name, u.email, m.is_host, m.last_seen_at
     FROM party_members m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.code = $1 AND m.last_seen_at >= $2
     ORDER BY m.is_host DESC, m.joined_at ASC`,
    [code, since],
  );

  const recentMessages = await rows<{
    id: string;
    user_id: string;
    name: string | null;
    text: string;
    client_id: string | null;
    kind: string | null;
    reply_to: string | null;
  }>(
    `SELECT id, user_id, name, text, client_id, kind, reply_to FROM party_messages
     WHERE code = $1 ORDER BY created_at DESC, id DESC LIMIT ${MAX_MESSAGES}`,
    [code],
  );
  const replyIds = [...new Set(recentMessages.map((m) => m.reply_to).filter((v): v is string => Boolean(v)))];
  const replyRows = replyIds.length
    ? await rows<{ id: string; name: string | null; text: string }>(
        "SELECT id, name, text FROM party_messages WHERE code = $1 AND id = ANY($2)",
        [code, replyIds],
      )
    : [];
  const replyById = new Map(replyRows.map((r) => [r.id, r]));
  const voteRows = await rows<{ media_id: string; user_id: string; created_at: string }>(
    "SELECT media_id, user_id, created_at FROM party_votes WHERE code = $1 ORDER BY created_at ASC, user_id ASC",
    [code],
  );
  const queueSet = new Set(queueMediaIds);
  const voterNames = await memberNamesFor(
    code,
    voteRows.filter((v) => queueSet.has(v.media_id)).map((v) => v.user_id),
  );
  const recentRequests = await rows<{
    id: string;
    user_id: string;
    name: string | null;
    track_json: string;
    kind: string | null;
    theme: string | null;
    status: string;
  }>(
    `SELECT id, user_id, name, track_json, kind, theme, status FROM party_requests
     WHERE code = $1 ORDER BY created_at DESC, id DESC LIMIT ${MAX_REQUESTS}`,
    [code],
  );

  const now = Date.now();
  const anchor = stateEpoch(room);
  const hostSeen = Date.parse(room.host_seen_at);
  return {
    code: room.code,
    name: room.name,
    host_user_id: room.host_user_id,
    you_are_host: isHost(room, caller),
    can_control: isMember && !isHost(room, caller) && Number(room.require_approval) === 0,
    tracks: tracks.map((t) => t.json),
    current_index: Number(room.current_index) || 0,
    position_ms: Number(room.position_ms) || 0,
    is_playing: Number(room.is_playing) !== 0,
    server_time: anchor,
    server_now: now,
    revision: Number(room.revision) || 1,
    member_count: members.length,
    host_present: Number.isFinite(hostSeen) && hostSeen >= now - HOST_WINDOW_MS,
    require_approval: Number(room.require_approval) !== 0,
    theme: room.theme || "disco",
    is_public: Number(room.is_public) !== 0,
    video: Number(room.video) !== 0,
    members: members.map((m) => ({
      name: m.name ?? m.display_name ?? m.email ?? "Guest",
      is_host: Number(m.is_host) !== 0,
      last_seen_at: m.last_seen_at,
    })),
    messages: recentMessages.reverse().map((m) => {
      const kind = m.kind === "system" ? "system" : "chat";
      if (kind === "system") {
        return {
          id: m.id,
          client_id: m.client_id,
          name: "",
          text: m.text,
          mine: false,
          kind,
          reply_to: null,
          reply_name: null,
          reply_text: null,
        };
      }
      const replied = m.reply_to ? replyById.get(m.reply_to) : undefined;
      return {
        id: m.id,
        client_id: m.client_id,
        name: m.name ?? "Guest",
        text: m.text,
        mine: m.user_id === caller.userId,
        kind,
        reply_to: replied ? m.reply_to : null,
        reply_name: replied ? replied.name ?? "Guest" : null,
        reply_text: replied ? replied.text.slice(0, 120) : null,
      };
    }),
    requests: recentRequests.reverse().map((r) => ({
      id: r.id,
      name: r.name ?? "Guest",
      track: r.track_json,
      kind: r.kind ?? "song",
      theme: r.theme ?? null,
      status: r.status === "approved" || r.status === "declined" ? r.status : "pending",
      mine: r.user_id === caller.userId,
    })),
    votes: (() => {
      const byMedia = new Map<string, PartyVoteView>();
      for (const v of voteRows) {
        if (!queueSet.has(v.media_id)) continue;
        let entry = byMedia.get(v.media_id);
        if (!entry) {
          entry = { media_id: v.media_id, count: 0, mine: false, voters: [] };
          byMedia.set(v.media_id, entry);
        }
        entry.count += 1;
        if (v.user_id === caller.userId) entry.mine = true;
        if (entry.voters.length < MAX_VOTERS) entry.voters.push(voterNames.get(v.user_id) ?? "Guest");
      }
      return queueMediaIds
        .filter((mid, i, all) => all.indexOf(mid) === i && byMedia.has(mid))
        .map((mid) => byMedia.get(mid)!);
    })(),
    added_by: addedBy,
  };
}

/**
 * A playback heartbeat: queue position and play state everyone else should follow.
 * The host pushes normally. A member guest may also push while the room has approval
 * off (open control); the last pusher is recorded in `state_user_id`. For 10 seconds
 * after a guest push, host pushes only refresh `host_seen_at`, so the host phone's
 * report loop cannot undo a guest's pause/next/seek before others see it.
 */
export async function pushPartyState(
  code: string,
  caller: Caller,
  currentIndex: number,
  isPlaying: boolean,
  positionMs: number,
): Promise<{ ok: true; server_time: number } | PartyFail> {
  const room = await loadLiveRoom(code);
  if (!room) return { ok: false, status: 404, error: "not found" };

  const at = nowIso();
  const parsedAt = Date.parse(at);
  const epoch = Number.isFinite(parsedAt) ? parsedAt : 0;

  if (!isHost(room, caller)) {
    if (Number(room.require_approval) !== 0) return { ok: false, status: 403, error: "host only" };
    const member = await memberRow(code, caller.userId);
    if (!member) return { ok: false, status: 403, error: "join first" };
    await run(
      "UPDATE party_rooms SET current_index = $1, is_playing = $2, position_ms = $3, is_live = 1, updated_at = $4, state_at = $4, state_user_id = $5, revision = revision + 1 WHERE code = $6",
      [currentIndex, isPlaying ? 1 : 0, positionMs, at, caller.userId, code],
    );
    await refreshMember(code, caller.userId);
    await recordPartyPlayed(code, currentIndex, at);
    notifyPartyChange(code);
    return { ok: true, server_time: epoch };
  }

  const lastStateAt = room.state_at ? Date.parse(room.state_at) : NaN;
  const guestPushedRecently =
    Boolean(room.state_user_id) &&
    room.state_user_id !== room.host_user_id &&
    Number.isFinite(lastStateAt) &&
    Date.now() - lastStateAt < GUEST_CONTROL_WINDOW_MS;
  if (guestPushedRecently) {
    await run("UPDATE party_rooms SET host_seen_at = $1 WHERE code = $2", [at, code]);
    await ensureMember(code, room, caller);
    return { ok: true, server_time: Number.isFinite(lastStateAt) ? lastStateAt : 0 };
  }

  await run(
    "UPDATE party_rooms SET current_index = $1, is_playing = $2, position_ms = $3, is_live = 1, updated_at = $4, host_seen_at = $4, state_at = $4, state_user_id = $5, revision = revision + 1 WHERE code = $6",
    [currentIndex, isPlaying ? 1 : 0, positionMs, at, caller.userId, code],
  );
  await ensureMember(code, room, caller);
  await recordPartyPlayed(code, currentIndex, at);
  notifyPartyChange(code);
  return { ok: true, server_time: epoch };
}

/** Takes the whole queue from the host. Host only. */
export async function replacePartyQueue(
  code: string,
  caller: Caller,
  tracks: string[],
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const check = await hostRoom(code, caller);
  if ("fail" in check) return check.fail;

  const at = nowIso();
  await transaction(async (c) => {
    await c.query("DELETE FROM party_queue WHERE code = $1", [code]);
    for (const [index, track] of tracks.slice(0, MAX_QUEUE).entries()) {
      await c.query(
        "INSERT INTO party_queue (id, code, position, json, added_by, added_at) VALUES ($1,$2,$3,$4,$5,$6)",
        [id(), code, index, track, caller.userId, at],
      );
    }
    const ids = tracks.slice(0, MAX_QUEUE).map((t) => mediaIdOfTrack(t)).filter((v): v is string => Boolean(v));
    if (ids.length) await c.query("DELETE FROM party_votes WHERE code = $1 AND NOT (media_id = ANY($2))", [code, ids]);
    else await c.query("DELETE FROM party_votes WHERE code = $1", [code]);
    await c.query("UPDATE party_rooms SET updated_at = $1, revision = revision + 1 WHERE code = $2", [at, code]);
  });
  notifyPartyChange(code);

  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/**
 * One song added at the end, by the host — or by a member guest while the room has
 * approval off (open control). Otherwise guests must use a request, so approval cannot
 * be bypassed; the host's own picks normally arrive through the full `tracks` replace.
 */
export async function appendPartyTrack(
  code: string,
  caller: Caller,
  trackJson: string,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const room = await loadLiveRoom(code);
  if (!room) return { ok: false, status: 404, error: "not found" };

  if (!isHost(room, caller)) {
    if (Number(room.require_approval) !== 0) return { ok: false, status: 403, error: "host only" };
    const member = await memberRow(code, caller.userId);
    if (!member) return { ok: false, status: 403, error: "join first" };
    await refreshMember(code, caller.userId);
  }

  const added = await appendToQueue(code, trackJson, caller.userId);
  if (!added) return { ok: false, status: 409, error: "queue full" };
  await bumpRoom(code);
  await pruneVotes(code);
  notifyPartyChange(code);
  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/** A chat message from a member. A repeated client_id is ignored, so retries do not duplicate. */
export async function sendPartyMessage(
  code: string,
  caller: Caller,
  text: string,
  clientId: string | null,
  replyTo: string | null = null,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const room = await loadLiveRoom(code);
  if (!room) return { ok: false, status: 404, error: "not found" };

  const clean = text.trim();
  if (!clean) return { ok: false, status: 400, error: "text is required" };
  if (clean.length > MAX_CHAT) return { ok: false, status: 400, error: "text too long" };

  const member = await memberRow(code, caller.userId);
  if (!member) return { ok: false, status: 403, error: "join first" };
  let reply: string | null = null;
  if (replyTo != null) {
    reply = replyTo.trim() || null;
    if (reply) {
      const target = await row<{ id: string }>(
        "SELECT id FROM party_messages WHERE id = $1 AND code = $2",
        [reply, code],
      );
      if (!target) return { ok: false, status: 400, error: "reply_to not found" };
    }
  }
  await refreshMember(code, caller.userId);

  const name = member.name ?? caller.name ?? null;
  const client = clientId?.trim().slice(0, 100) || null;
  const added = await run(
    `INSERT INTO party_messages (id, code, user_id, name, text, client_id, kind, reply_to, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'chat',$7,$8)
     ON CONFLICT DO NOTHING`,
    [id(), code, caller.userId, name, clean, client, reply, nowIso()],
  );
  // A retry with the same client_id inserts nothing and must not move the revision.
  if (added > 0) {
    await bumpRevision(code);
    notifyPartyChange(code);
  }

  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/**
 * A guest's request: a song (`trackJson`), or a room look change when `theme` is given.
 * The host (or a room with approval off) gets it applied right away; otherwise it waits
 * as pending until the host decides. Theme rows carry an empty `track_json` (the column
 * is NOT NULL) and the look key in `theme`.
 */
export async function requestPartyTrack(
  code: string,
  caller: Caller,
  trackJson: string,
  theme: string | null = null,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const room = await loadLiveRoom(code);
  if (!room) return { ok: false, status: 404, error: "not found" };

  let cleanTheme: string | null = null;
  if (theme != null) {
    cleanTheme = theme.trim();
    if (!PARTY_THEMES.includes(cleanTheme as PartyTheme)) {
      return { ok: false, status: 400, error: "theme must be one of " + PARTY_THEMES.join(", ") };
    }
  } else {
    const track = trackJson.trim();
    if (!track) return { ok: false, status: 400, error: "track is required" };
    if (track.length > 4000) return { ok: false, status: 400, error: "track too large" };
  }

  const member = await memberRow(code, caller.userId);
  if (!member) return { ok: false, status: 403, error: "join first" };
  await refreshMember(code, caller.userId);

  const name = member.name ?? caller.name ?? null;
  const at = nowIso();
  const autoApprove = isHost(room, caller) || Number(room.require_approval) === 0;

  if (cleanTheme) {
    if (autoApprove) {
      await run("UPDATE party_rooms SET theme = $1, updated_at = $2, revision = revision + 1 WHERE code = $3", [cleanTheme, at, code]);
      await run(
        `INSERT INTO party_requests (id, code, user_id, name, track_json, kind, theme, status, created_at, decided_at, decided_by)
         VALUES ($1,$2,$3,$4,'','theme',$5,'approved',$6,$6,$3)`,
        [id(), code, caller.userId, name, cleanTheme, at],
      );
    } else {
      await run(
        `INSERT INTO party_requests (id, code, user_id, name, track_json, kind, theme, status, created_at)
         VALUES ($1,$2,$3,$4,'','theme',$5,'pending',$6)`,
        [id(), code, caller.userId, name, cleanTheme, at],
      );
      await bumpRevision(code);
    }
    notifyPartyChange(code);
    const snapshot = await partySnapshot(code, caller);
    if (!snapshot) return { ok: false, status: 404, error: "not found" };
    return { ok: true, snapshot };
  }

  const track = trackJson.trim();
  if (autoApprove) {
    const added = await appendToQueue(code, track, caller.userId);
    if (!added) return { ok: false, status: 409, error: "queue full" };
    await run(
      `INSERT INTO party_requests (id, code, user_id, name, track_json, status, created_at, decided_at, decided_by)
       VALUES ($1,$2,$3,$4,$5,'approved',$6,$6,$3)`,
      [id(), code, caller.userId, name, track, at],
    );
    await bumpRoom(code);
  } else {
    await run(
      `INSERT INTO party_requests (id, code, user_id, name, track_json, status, created_at)
       VALUES ($1,$2,$3,$4,$5,'pending',$6)`,
      [id(), code, caller.userId, name, track, at],
    );
    await bumpRevision(code);
  }
  notifyPartyChange(code);

  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/** Host decision on a request. Deciding twice is a no-op, so a retry cannot append twice. */
export async function decidePartyRequest(
  code: string,
  caller: Caller,
  requestId: string,
  approve: boolean,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const check = await hostRoom(code, caller);
  if ("fail" in check) return check.fail;

  const request = await row<{
    id: string;
    user_id: string;
    status: string;
    track_json: string;
    kind: string | null;
    theme: string | null;
  }>(
    "SELECT id, user_id, status, track_json, kind, theme FROM party_requests WHERE id = $1 AND code = $2",
    [requestId, code],
  );
  if (!request) return { ok: false, status: 404, error: "not found" };

  const at = nowIso();
  if (request.status === "pending") {
    if (approve && (request.kind ?? "song") === "theme") {
      // A look change: update the room theme, never the queue. `state_at` stays put.
      if (request.theme) {
        await run("UPDATE party_rooms SET theme = $1, updated_at = $2, revision = revision + 1 WHERE code = $3", [request.theme, at, code]);
      }
      await run(
        "UPDATE party_requests SET status = 'approved', decided_at = $1, decided_by = $2 WHERE id = $3",
        [at, caller.userId, requestId],
      );
    } else if (approve) {
      const added = await appendToQueue(code, request.track_json, request.user_id || caller.userId);
      if (!added) return { ok: false, status: 409, error: "queue full" };
      await run(
        "UPDATE party_requests SET status = 'approved', decided_at = $1, decided_by = $2 WHERE id = $3",
        [at, caller.userId, requestId],
      );
      await bumpRoom(code);
    } else {
      await run(
        "UPDATE party_requests SET status = 'declined', decided_at = $1, decided_by = $2 WHERE id = $3",
        [at, caller.userId, requestId],
      );
      await bumpRevision(code);
    }
    // One broadcast for the decision (approve/decline, song/theme); a repeat decision
    // above changed nothing and stays silent.
    notifyPartyChange(code);
  }

  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/** Host-only settings. Only the fields provided change; pending requests stay pending. */
export async function updatePartySettings(
  code: string,
  caller: Caller,
  requireApproval?: boolean,
  theme?: string,
  name?: string,
  isPublic?: boolean,
  video?: boolean,
): Promise<{ ok: true; snapshot: PartySnapshot } | PartyFail> {
  const check = await hostRoom(code, caller);
  if ("fail" in check) return check.fail;

  if (theme != null && !PARTY_THEMES.includes(theme as PartyTheme)) {
    return { ok: false, status: 400, error: "theme must be one of " + PARTY_THEMES.join(", ") };
  }

  let cleanName: string | null = null;
  if (name != null) {
    cleanName = name.trim();
    if (cleanName.length < 1 || cleanName.length > 120) {
      return { ok: false, status: 400, error: "name must be 1-120 characters" };
    }
  }

  await run(
    `UPDATE party_rooms SET require_approval = COALESCE($1, require_approval),
            theme = COALESCE($2, theme), name = COALESCE($3, name),
            is_public = COALESCE($4, is_public), video = COALESCE($5, video),
            updated_at = $6, revision = revision + 1 WHERE code = $7`,
    [
      requireApproval == null ? null : requireApproval ? 1 : 0,
      theme ?? null,
      cleanName,
      isPublic == null ? null : isPublic ? 1 : 0,
      video == null ? null : video ? 1 : 0,
      nowIso(),
      code,
    ],
  );
  notifyPartyChange(code);

  const snapshot = await partySnapshot(code, caller);
  if (!snapshot) return { ok: false, status: 404, error: "not found" };
  return { ok: true, snapshot };
}

/** Leaves the room. The room, its queue, chat and requests all stay. */
export async function leavePartyRoom(code: string, caller: Caller): Promise<{ ok: true }> {
  const member = await memberRow(code, caller.userId);
  const removed = await run("DELETE FROM party_members WHERE code = $1 AND user_id = $2", [code, caller.userId]);
  if (removed > 0) {
    await insertSystemMessage(code, caller.userId, `${member?.name ?? caller.name ?? "Guest"} left`, nowIso());
    await bumpRevision(code);
    notifyPartyChange(code);
  }
  return { ok: true };
}

/** Ends the room for everyone. Host only; deletes chat and requests too. */
export async function endParty(code: string, caller: Caller): Promise<{ ok: true } | PartyFail> {
  const check = await hostRoom(code, caller);
  if ("fail" in check) return check.fail;

  await savePartyRecap(code);
  await transaction(async (c) => {
    await deleteRoomRows(c, code);
  });
  // The room is gone: the broadcaster finds no snapshot and closes every socket in it.
  notifyPartyChange(code);
  return { ok: true };
}

/** The song length inside one PlayableMedia JSON, or null when it carries none we can use. */
function trackDurationMs(trackJson: string): number | null {
  try {
    const parsed = JSON.parse(trackJson) as { durationMs?: unknown };
    const value = typeof parsed.durationMs === "string" ? Number(parsed.durationMs) : parsed.durationMs;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Where playback has reached right now: start from the host's last reported index/position
 * and, while playing, walk forward by elapsed time and each song's duration — the same
 * projection the app applies to a snapshot. A song with no usable duration stops the walk
 * (its length is unknown, so we cannot know it was skipped).
 */
function projectPublicTrack(
  tracks: string[],
  room: PartyRoomRow,
  now: number,
): { track: string | null; current_index: number; position_ms: number } {
  if (!tracks.length) return { track: null, current_index: 0, position_ms: 0 };

  let index = Math.floor(Number(room.current_index) || 0);
  if (index < 0) index = 0;
  if (index >= tracks.length) return { track: null, current_index: tracks.length, position_ms: 0 };

  let position = Number(room.position_ms) || 0;
  if (Number(room.is_playing) === 0) {
    return { track: tracks[index], current_index: index, position_ms: position };
  }

  const anchor = stateEpoch(room);
  const elapsed = anchor > 0 ? Math.max(0, now - anchor) : 0;
  position += elapsed;

  while (index < tracks.length) {
    const duration = trackDurationMs(tracks[index]);
    if (duration == null) return { track: tracks[index], current_index: index, position_ms: position };
    if (position < duration) return { track: tracks[index], current_index: index, position_ms: position };
    position -= duration;
    index += 1;
  }
  return { track: null, current_index: tracks.length, position_ms: 0 };
}

/**
 * The discoverable rooms: live and public, busiest first. Read-only — listing never joins
 * the caller to a room. Each entry carries the song playback reaches right now.
 */
export async function listPublicParties(caller: Caller): Promise<PublicPartyView[]> {
  void caller;
  await sweepEmptyPartyRooms();

  const now = Date.now();
  const activeSince = new Date(now - MEMBER_WINDOW_MS).toISOString();
  const rooms = await rows<PartyRoomRow & { member_count: number }>(
    `WITH counted AS (
       SELECT r.*,
              (SELECT COUNT(*)::int FROM party_members m
               WHERE m.code = r.code AND m.last_seen_at >= $1) AS member_count
       FROM party_rooms r
       WHERE r.is_live = 1 AND r.is_public = 1
     )
     SELECT * FROM counted
     WHERE member_count > 0 AND member_count < ${MAX_MEMBERS}
     ORDER BY member_count DESC, updated_at DESC
     LIMIT 50`,
    [activeSince],
  );
  if (!rooms.length) return [];

  const queue = await rows<{ code: string; json: string }>(
    "SELECT code, json FROM party_queue WHERE code = ANY($1) ORDER BY code ASC, position ASC, added_at ASC",
    [rooms.map((r) => r.code)],
  );
  const tracksByCode = new Map<string, string[]>();
  for (const row of queue) {
    const list = tracksByCode.get(row.code) ?? [];
    list.push(row.json);
    tracksByCode.set(row.code, list);
  }

  return rooms.map((room) => {
    const projected = projectPublicTrack(tracksByCode.get(room.code) ?? [], room, now);
    return {
      code: room.code,
      name: room.name,
      member_count: Number(room.member_count) || 0,
      theme: room.theme || "disco",
      is_playing: Number(room.is_playing) !== 0,
      track: projected.track,
      current_index: projected.current_index,
      position_ms: projected.position_ms,
      server_time: stateEpoch(room),
      server_now: now,
    };
  });
}
