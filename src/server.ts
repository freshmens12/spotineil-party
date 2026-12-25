import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { bannedFields, callerOf, getBan, hasApiKey, rateLimited, type Caller } from "./auth";
import { closePool, findPartyTables, REQUIRED_PARTY_TABLES } from "./db";
import {
  appendPartyTrack,
  createPartyRoom,
  decidePartyRequest,
  endParty,
  getPartyRecap,
  joinPartyRoom,
  leavePartyRoom,
  listPublicParties,
  onPartyChange,
  partySnapshot,
  partySocketSnapshot,
  pushPartyState,
  replacePartyQueue,
  requestPartyTrack,
  sendPartyMessage,
  togglePartyVote,
  touchPartyMember,
  updatePartySettings,
  type PartyFail,
} from "./party";

/**
 * Standalone Listen Party HTTP service. The route bodies below intentionally mirror the
 * Next.js route files in spotineil-web one-for-one (same validation order, status codes
 * and error strings) so installed apps see no behaviour change when Vercel proxies here.
 */

// A 500-track queue of 4000-char songs is ~2 MB of JSON; leave generous headroom.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TRACKS = 500;

type Body = any;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

const badKey = (res: ServerResponse) => sendJson(res, 401, { error: "bad api key" });
const tooFast = (res: ServerResponse) => sendJson(res, 429, { error: "slow down" });
const badBody = (res: ServerResponse, message: string) => sendJson(res, 400, { error: message });
const notFound = (res: ServerResponse) => sendJson(res, 404, { error: "not found" });

function fail(res: ServerResponse, result: PartyFail): void {
  sendJson(res, result.status, { error: result.error });
}

/** Reads the request body as JSON, or null when it is missing, malformed or oversized. */
function readJson(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge || total === 0) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

/**
 * The caller for this device, or null after answering with the banned payload.
 * Banned responses are HTTP 200 with additive fields on every party route.
 */
async function resolveCaller(res: ServerResponse, deviceId: string): Promise<Caller | null> {
  const caller = await callerOf(deviceId);
  const ban = await getBan({ deviceId, userId: caller.userId, email: caller.email });
  if (ban) {
    sendJson(res, 200, { ...bannedFields(ban) });
    return null;
  }
  return caller;
}

/** True when the caller was rate limited (and the 429 has been sent). */
function limited(res: ServerResponse, key: string, max: number): boolean {
  if (rateLimited(key, max)) {
    tooFast(res);
    return true;
  }
  return false;
}

function tracksOf(value: unknown): string[] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_TRACKS) return null;
  return value.map((t) => String(t)).filter((t) => t.length > 0 && t.length <= 4000);
}

/** A non-negative whole number, or null when the value is not a usable number. */
function nonNegInt(value: unknown, fallback = 0): number | null {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

/** GET snapshot (also joins), POST create or join, DELETE end. */
async function partyRoot(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";

  if (method === "GET") {
    const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
    const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
    if (!deviceId) return badBody(res, "device_id is required");
    if (!code) return badBody(res, "code is required");
    if (limited(res, "party:" + deviceId, 120)) return;

    const caller = await resolveCaller(res, deviceId);
    if (!caller) return;
    // Polling this route also joins (see partySnapshot), so it is gated like create/join.
    if (!caller.email?.trim()) return sendJson(res, 403, { error: "google_required" });

    const snapshot = await partySnapshot(code, caller);
    if (!snapshot) return sendJson(res, 404, { error: "not found" });
    return sendJson(res, 200, snapshot);
  }

  if (method === "POST") {
    const b: Body = await readJson(req);
    const deviceId = String(b?.device_id ?? "").trim();
    if (!deviceId) return badBody(res, "device_id is required");
    if (limited(res, "party:" + deviceId, 30)) return;

    const caller = await resolveCaller(res, deviceId);
    if (!caller) return;

    const code = String(b?.code ?? "").trim().toUpperCase();
    if (code) {
      const memberName = String(b?.name ?? "").trim().slice(0, 120) || null;
      const joined = await joinPartyRoom(code, caller, memberName);
      if (joined.status === "not_found") return sendJson(res, 404, { error: "not found" });
      if (joined.status === "full") return sendJson(res, 409, { error: "full" });
      if (joined.status === "google_required") return sendJson(res, 403, { error: "google_required" });
      return sendJson(res, 200, joined.snapshot);
    }

    const tracks = tracksOf(b?.tracks);
    if (tracks == null) return badBody(res, "tracks must be a list of songs");
    const positionMs = nonNegInt(b?.position_ms, 0);
    if (positionMs == null) return badBody(res, "position_ms must be a number");
    const name = String(b?.name ?? "").trim() || "My party";
    const isPlaying = b?.is_playing === true || b?.is_playing === 1;
    const isPublic = b?.is_public === true || b?.is_public === 1 || b?.is_public === "true";
    const hostName = String(b?.member_name ?? "").trim().slice(0, 120) || null;
    const created = await createPartyRoom(name, tracks, caller, isPlaying, positionMs, isPublic, hostName);
    if ("ok" in created) return fail(res, created);
    return sendJson(res, 200, created);
  }

  if (method === "DELETE") {
    const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
    const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
    if (!deviceId) return badBody(res, "device_id is required");
    if (!code) return badBody(res, "code is required");
    if (limited(res, "party:" + deviceId, 30)) return;

    const caller = await resolveCaller(res, deviceId);
    if (!caller) return;

    const result = await endParty(code, caller);
    if (!result.ok) return fail(res, result);
    return sendJson(res, 200, { ok: true });
  }

  return notFound(res);
}

/** Playback heartbeat: which song, whether it plays, and where in the song it is. */
async function partyState(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (limited(res, "party-state:" + deviceId, 120)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const currentIndex = nonNegInt(b?.current_index, 0);
  const positionMs = nonNegInt(b?.position_ms, 0);
  if (currentIndex == null || positionMs == null) {
    return badBody(res, "current_index and position_ms must be numbers");
  }
  const isPlaying = b?.is_playing === true || b?.is_playing === 1;

  const result = await pushPartyState(code, caller, currentIndex, isPlaying, positionMs);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, { ok: true, server_time: result.server_time });
}

/** Queue edits: a `track` appends one song, a `tracks` list replaces the whole queue. */
async function partyTracks(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  if (!deviceId || !code) return badBody(res, "device_id and code are required");

  let tracks: string[] | null = null;
  if (Array.isArray(b?.tracks)) {
    tracks = tracksOf(b.tracks);
    if (tracks == null) return badBody(res, "tracks must be a list of songs");
  } else if (typeof b?.track !== "string" || !b.track || b.track.length > 4000) {
    return badBody(res, "track is required");
  }
  if (limited(res, "party-tracks:" + deviceId, 30)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  if (tracks != null) {
    const result = await replacePartyQueue(code, caller, tracks);
    if (!result.ok) return fail(res, result);
    return sendJson(res, 200, result.snapshot);
  }

  const snapshot = await appendPartyTrack(code, caller, b.track as string);
  if (!snapshot.ok) return fail(res, snapshot);
  return sendJson(res, 200, snapshot.snapshot);
}

/** A chat message in the room. Member only; retries with the same client_id do not duplicate. */
async function partyChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  const text = typeof b?.text === "string" ? b.text : "";
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (!text.trim() || text.trim().length > 300) return badBody(res, "text must be 1-300 characters");
  if (limited(res, "party-chat:" + deviceId, 20)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const clientId = typeof b?.client_id === "string" ? b.client_id : null;
  const replyTo = typeof b?.reply_to === "string" ? b.reply_to : null;
  const result = await sendPartyMessage(code, caller, text, clientId, replyTo);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, result.snapshot);
}

/** A guest asks for a song (`track`), or for a room look change (`kind: "theme"` + `theme`). */
async function partyRequests(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  const isTheme = String(b?.kind ?? "").trim() === "theme";
  const track = typeof b?.track === "string" ? b.track : "";
  const theme = typeof b?.theme === "string" ? b.theme : "";
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (!isTheme && (!track.trim() || track.length > 4000)) return badBody(res, "track is required");
  if (limited(res, "party-requests:" + deviceId, 20)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const result = await requestPartyTrack(code, caller, track, isTheme ? theme : null);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, result.snapshot);
}

/** Host approves or declines a request (song or theme). Idempotent. */
async function partyDecide(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  const requestId = String(b?.request_id ?? "").trim();
  const approve = b?.approve === true || b?.approve === 1 ? true : b?.approve === false || b?.approve === 0 ? false : null;
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (!requestId) return badBody(res, "request_id is required");
  if (approve == null) return badBody(res, "approve must be true or false");
  if (limited(res, "party-decide:" + deviceId, 60)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const result = await decidePartyRequest(code, caller, requestId, approve);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, result.snapshot);
}

/** Host-only room settings: approval rule, theme, room name and visibility. */
async function partySettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  if (!deviceId || !code) return badBody(res, "device_id and code are required");

  const hasApproval = b?.require_approval !== undefined && b?.require_approval !== null;
  let approval: boolean | undefined;
  if (hasApproval) {
    if (b.require_approval === true || b.require_approval === 1) approval = true;
    else if (b.require_approval === false || b.require_approval === 0) approval = false;
    else return badBody(res, "require_approval must be true or false");
  }

  const hasTheme = typeof b?.theme === "string" && b.theme.trim().length > 0;
  const theme = hasTheme ? b.theme.trim() : undefined;

  const hasName = b?.name !== undefined && b?.name !== null;
  let partyName: string | undefined;
  if (hasName) {
    if (typeof b.name !== "string") return badBody(res, "name must be 1-120 characters");
    const trimmed = (b.name as string).trim();
    if (trimmed.length < 1 || trimmed.length > 120) return badBody(res, "name must be 1-120 characters");
    partyName = trimmed;
  }

  const hasPublic = b?.is_public !== undefined && b?.is_public !== null;
  let isPublic: boolean | undefined;
  if (hasPublic) {
    if (b.is_public === true || b.is_public === 1) isPublic = true;
    else if (b.is_public === false || b.is_public === 0) isPublic = false;
    else return badBody(res, "is_public must be true or false");
  }

  const hasVideo = b?.video !== undefined && b?.video !== null;
  let video: boolean | undefined;
  if (hasVideo) {
    if (b.video === true || b.video === 1) video = true;
    else if (b.video === false || b.video === 0) video = false;
    else return badBody(res, "video must be true or false");
  }

  if (!hasApproval && !hasTheme && !hasName && !hasPublic && !hasVideo) {
    return badBody(res, "set require_approval, theme, name, is_public or video");
  }

  if (limited(res, "party-settings:" + deviceId, 30)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const result = await updatePartySettings(code, caller, approval, theme, partyName, isPublic, video);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, result.snapshot);
}

/** "Want this next": a member votes for an upcoming song in the queue, or takes the vote back. */
async function partyVotes(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  const mediaId = String(b?.media_id ?? "").trim();
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (!mediaId) return badBody(res, "media_id is required");
  const vote = b?.vote === true || b?.vote === 1 ? true : b?.vote === false || b?.vote === 0 ? false : null;
  if (vote == null) return badBody(res, "vote must be true or false");
  if (limited(res, "party-votes:" + deviceId, 30)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  const result = await togglePartyVote(code, caller, mediaId, vote);
  if (!result.ok) return fail(res, result);
  return sendJson(res, 200, result.snapshot);
}

/** The stored recap of an ended party (kept 24 hours). Read-only: never joins or bumps revision. */
async function partyRecap(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== "GET") return notFound(res);
  const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
  const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
  if (!deviceId) return badBody(res, "device_id is required");
  if (!code) return badBody(res, "code is required");
  if (limited(res, "party-recap:" + deviceId, 60)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;
  // The recap lists track names, so it needs the same Google sign-in as the room snapshot.
  if (!caller.email?.trim()) return sendJson(res, 403, { error: "google_required" });

  const recap = await getPartyRecap(code);
  if (!recap) return notFound(res);
  return sendJson(res, 200, recap);
}

/** Leaves the room. The room, its queue, chat and requests all stay. */
async function partyLeave(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") return notFound(res);
  const b: Body = await readJson(req);
  const deviceId = String(b?.device_id ?? "").trim();
  const code = String(b?.code ?? "").trim().toUpperCase();
  if (!deviceId || !code) return badBody(res, "device_id and code are required");
  if (limited(res, "party-leave:" + deviceId, 10)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  await leavePartyRoom(code, caller);
  return sendJson(res, 200, { ok: true });
}

/** The public party list. Read-only: listing never joins the caller to a room. */
async function partyPublic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== "GET") return notFound(res);
  const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
  if (!deviceId) return badBody(res, "device_id is required");
  if (limited(res, "party-public:" + deviceId, 120)) return;

  const caller = await resolveCaller(res, deviceId);
  if (!caller) return;

  return sendJson(res, 200, { rooms: await listPublicParties(caller) });
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname;

  // Public probes: no API key, no database call. An external uptime monitor and the
  // app's wake call both rely on these staying cheap.
  if (req.method === "GET" && (path === "/health" || path === "/api/v1/party/wake")) {
    return sendJson(res, 200, { ok: true });
  }

  if (path !== "/api/v1/party" && !path.startsWith("/api/v1/party/")) {
    return notFound(res);
  }
  if (!hasApiKey(req.headers)) return badKey(res);

  switch (path) {
    case "/api/v1/party":
      return partyRoot(req, res, url);
    case "/api/v1/party/state":
      return partyState(req, res);
    case "/api/v1/party/tracks":
      return partyTracks(req, res);
    case "/api/v1/party/chat":
      return partyChat(req, res);
    case "/api/v1/party/requests":
      return partyRequests(req, res);
    case "/api/v1/party/requests/decide":
      return partyDecide(req, res);
    case "/api/v1/party/settings":
      return partySettings(req, res);
    case "/api/v1/party/leave":
      return partyLeave(req, res);
    case "/api/v1/party/votes":
      return partyVotes(req, res);
    case "/api/v1/party/recap":
      return partyRecap(req, res, url);
    case "/api/v1/party/public":
      return partyPublic(req, res, url);
    default:
      return notFound(res);
  }
}

const server = createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error("request failed:", err);
    if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    else res.end();
  });
});

// ---- Listen Party real-time sync (WebSocket) ----
//
// Phones connect directly to this service (wss://…/api/v1/party/ws), not through Vercel:
// the rewrite proxy is HTTP-only. Every accepted room change broadcasts a fresh snapshot
// built per socket, because parts of it differ per member (`mine`, `you_are_host`,
// `can_control`). REST stays exactly as before; a phone with no socket just polls.

type SocketEntry = { ws: WebSocket; code: string; caller: Caller; alive: boolean };

const roomSockets = new Map<string, Set<SocketEntry>>();
const allSockets = new Set<SocketEntry>();

async function broadcastRoom(code: string): Promise<void> {
  const set = roomSockets.get(code);
  if (!set || set.size === 0) return;
  for (const entry of [...set]) {
    if (entry.ws.readyState !== WebSocket.OPEN) continue;
    try {
      const snapshot = await partySocketSnapshot(code, entry.caller);
      // Room ended/swept, or this member left: close just that socket.
      if (!snapshot) {
        entry.ws.close(1000, "room gone");
        continue;
      }
      entry.ws.send(JSON.stringify(snapshot));
    } catch (err) {
      console.error("party broadcast failed:", err);
      entry.ws.terminate();
    }
  }
}

onPartyChange((code) => {
  void broadcastRoom(code);
});

const wss = new WebSocketServer({ noServer: true });

// Ping every 25 s; a socket that does not pong by the next round is dropped. A pong also
// refreshes the member's presence, so a connected phone stays in the member list and its
// room is never swept while it is listening.
const PING_MS = 25_000;
const pingTimer = setInterval(() => {
  for (const entry of [...allSockets]) {
    if (entry.ws.readyState !== WebSocket.OPEN) continue;
    if (!entry.alive) {
      entry.ws.terminate();
      continue;
    }
    entry.alive = false;
    try {
      entry.ws.ping();
    } catch {
      entry.ws.terminate();
    }
  }
}, PING_MS);
pingTimer.unref();

function rejectUpgrade(socket: { write: (data: string) => unknown; destroy: () => void }, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

server.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/v1/party/ws") {
      socket.destroy();
      return;
    }
    if (!hasApiKey(req.headers)) return rejectUpgrade(socket, 401, "Unauthorized");
    const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
    const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
    if (!deviceId || !code) return rejectUpgrade(socket, 400, "Bad Request");
    if (rateLimited("party-ws:" + deviceId, 30)) return rejectUpgrade(socket, 429, "Too Many Requests");

    const caller = await callerOf(deviceId);
    // Same gates as the REST snapshot: banned or signed-out callers never get a socket.
    if (await getBan({ deviceId, userId: caller.userId, email: caller.email })) {
      return rejectUpgrade(socket, 403, "Forbidden");
    }
    if (!caller.email?.trim()) return rejectUpgrade(socket, 403, "Forbidden");

    // Subscribing only: the caller must already be a member of a live room (joining is the
    // REST call's job). One 404 for both "no room" and "not a member".
    const snapshot = await partySocketSnapshot(code, caller);
    if (!snapshot) return rejectUpgrade(socket, 404, "Not Found");

    let set = roomSockets.get(code);
    if (!set) {
      set = new Set<SocketEntry>();
      roomSockets.set(code, set);
    }
    const roomSet = set;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const entry: SocketEntry = { ws, code, caller, alive: true };
      allSockets.add(entry);
      roomSet.add(entry);
      const drop = () => {
        allSockets.delete(entry);
        roomSet.delete(entry);
        if (roomSet.size === 0) roomSockets.delete(code);
      };
      const touch = () => {
        entry.alive = true;
        void touchPartyMember(code, caller).catch((e) => console.error("party presence touch failed:", e));
      };
      ws.on("pong", touch);
      ws.on("message", touch);
      ws.on("close", drop);
      ws.on("error", () => drop());
      ws.send(JSON.stringify(snapshot));
    });
  } catch (err) {
    console.error("party socket upgrade failed:", err);
    socket.destroy();
  }
});

const port = Number(process.env.PORT ?? 3000) || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log(`spotineil-party listening on port ${port}`);
});

// Startup sanity check: the schema belongs to spotineil-web, so just log what exists.
void (async () => {
  try {
    const found = await findPartyTables();
    const missing = REQUIRED_PARTY_TABLES.filter((t) => !found.includes(t));
    console.log(`party tables found: ${found.join(", ") || "none"}`);
    if (missing.length) console.warn(`party tables missing: ${missing.join(", ")}`);
  } catch (err) {
    console.error("party table check failed:", err);
  }
})();

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal}, shutting down`);
  clearInterval(pingTimer);
  for (const entry of [...allSockets]) entry.ws.close(1001, "shutting down");
  wss.close();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(() => {
    void closePool().finally(() => {
      clearTimeout(force);
      process.exit(0);
    });
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
