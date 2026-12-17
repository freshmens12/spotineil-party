import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { id, nowIso, row, run } from "./db";

/** Public support page sent back inside a banned response. */
const SUPPORT_URL = "https://spotineil.vercel.app/support";

export type Caller = { userId: string; email: string | null; name: string | null };

/** True when the request carries the shared secret the app must send. */
export function hasApiKey(headers: IncomingHttpHeaders): boolean {
  const want = process.env.SPOTINEIL_API_KEY;
  if (!want) return false;
  const raw = headers["x-api-key"];
  const got = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const hits = new Map<string, { count: number; resetAt: number }>();

/** Very small in-memory limit. Enough to stop a broken app from flooding. */
export function rateLimited(key: string, max = 120, windowMs = 60_000): boolean {
  const now = Date.now();
  const current = hits.get(key);
  if (!current || current.resetAt < now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  current.count += 1;
  return current.count > max;
}

/** Who is calling: the device's account, or a guest row made on first use. */
export async function callerOf(deviceId: string): Promise<Caller> {
  const device = await row<{ user_id: string }>("SELECT user_id FROM devices WHERE id = $1", [deviceId]);
  if (device) {
    const user = await row<{ id: string; email: string | null; display_name: string | null }>(
      "SELECT id, email, display_name FROM users WHERE id = $1",
      [device.user_id],
    );
    if (user) return { userId: user.id, email: user.email, name: user.display_name ?? user.email ?? null };
  }
  // A phone the panel has not seen yet (or an account deleted by an admin): a guest row, so a
  // person can still share a playlist before signing in. Device/register replaces it on sign in.
  const userId = id();
  const at = nowIso();
  await run("INSERT INTO users (id, created_at, last_seen_at, platform) VALUES ($1,$2,$3,'android')", [userId, at, at]);
  await run(
    `INSERT INTO devices (id, user_id, last_seen_at) VALUES ($1,$2,$3)
     ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, last_seen_at = EXCLUDED.last_seen_at`,
    [deviceId, userId, at],
  );
  return { userId, email: null, name: null };
}

export type BanInfo = {
  banned: true;
  reason: string | null;
  expires_at: string | null;
  support_url: string;
  message: string;
};

type BanRow = {
  reason: string | null;
  expires_at: string | null;
  lifted_at: string | null;
  created_at: string;
};

const isActive = (r: BanRow | undefined, now: string) =>
  Boolean(r && !r.lifted_at && (!r.expires_at || r.expires_at > now));

/** The payload fields every /api/v1 response adds when the caller is banned. */
export function bannedFields(info: BanInfo) {
  return {
    banned: true as const,
    reason: info.reason,
    expires_at: info.expires_at,
    support_url: info.support_url,
    message: info.message,
  };
}

function toInfo(r: BanRow): BanInfo {
  return {
    banned: true,
    reason: r.reason,
    expires_at: r.expires_at,
    support_url: SUPPORT_URL,
    message:
      "Your access to Spotineil has been suspended. All Spotineil features, including music playback, are disabled on this device. If you believe this was a mistake, or you wish to request access again, please contact the developer through Spotineil Support.",
  };
}

/**
 * Active hard ban for a device, email and/or user, or null. Device bans cover guests with no
 * Google sign in; email bans cover the same account on a new phone. Expired and lifted bans
 * do not count. Falls back to the legacy users.is_banned flag only when no ban rows exist.
 */
export async function getBan(opts: {
  deviceId?: string | null;
  email?: string | null;
  userId?: string | null;
}): Promise<BanInfo | null> {
  const now = new Date().toISOString();
  let deviceId = opts.deviceId ?? null;
  let email = opts.email ?? null;
  let userId = opts.userId ?? null;

  // Fill in what we can from the device link (guest devices have no email until sign in).
  if (deviceId && (!userId || !email)) {
    const linked = await row<{ user_id: string; email: string | null }>(
      `SELECT d.user_id, u.email FROM devices d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = $1`,
      [deviceId],
    );
    if (linked) {
      userId = userId ?? linked.user_id;
      email = email ?? linked.email;
    }
  }

  const byDevice = deviceId
    ? await row<BanRow>("SELECT reason, expires_at, lifted_at, created_at FROM banned_devices WHERE device_id = $1", [deviceId])
    : undefined;
  const byEmail = email
    ? await row<BanRow>("SELECT reason, expires_at, lifted_at, created_at FROM banned_emails WHERE email = $1", [
        email.toLowerCase(),
      ])
    : undefined;
  const byUser = userId
    ? await row<BanRow>(
        "SELECT reason, expires_at, lifted_at, created_at FROM banned_devices WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
        [userId],
      )
    : undefined;

  const active = [byDevice, byEmail, byUser].find((r) => isActive(r, now));
  if (active) return toInfo(active);
  // A ban row exists but is expired or lifted: not banned, and the legacy flag must not revive it.
  if (byDevice || byEmail || byUser) return null;

  if (userId) {
    const u = await row<{ is_banned: number }>("SELECT is_banned FROM users WHERE id = $1", [userId]);
    if (u?.is_banned) {
      return toInfo({ reason: null, expires_at: null, lifted_at: null, created_at: now });
    }
  }
  return null;
}
