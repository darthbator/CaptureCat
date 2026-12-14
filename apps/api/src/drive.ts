import { account } from "@capturecat/db";
import { hasDriveScope } from "@capturecat/shared";
import { and, eq } from "drizzle-orm";
import { auth } from "./auth.js";
import { config } from "./config.js";
import { db } from "./db.js";

/**
 * Google Drive client. Every call is made with ONE user's token: the video owner's for
 * playback, the signed-in user's for picking/registering. Callers never pass a token or a
 * URL in; file ids come from our DB (playback) or are validated by the owner's own
 * `files.get` (registration). Tokens never leave the server except the owner's own token
 * for Google Picker (see trpc/drive.ts).
 */

export type DriveErrorKind = "not_connected" | "not_found" | "forbidden" | "rate_limited" | "unavailable";

export class DriveError extends Error {
  constructor(
    public kind: DriveErrorKind,
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

const MESSAGES: Record<DriveErrorKind, string> = {
  not_connected: "Google Drive isn't connected for this video's owner.",
  not_found: "This file is no longer available in Google Drive.",
  forbidden: "Google Drive refused access to this file.",
  rate_limited: "Google Drive is limiting downloads of this file. Try again later.",
  unavailable: "Google Drive is unavailable right now.",
};

export function driveError(kind: DriveErrorKind, status = 502): DriveError {
  return new DriveError(kind, MESSAGES[kind], status);
}

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  trashed?: boolean;
  thumbnailLink?: string;
  videoMediaMetadata?: { width?: number; height?: number; durationMillis?: string };
}

const META_FIELDS = "id,name,mimeType,size,trashed,thumbnailLink,videoMediaMetadata(width,height,durationMillis)";

/* ------------------------------- tokens -------------------------------- */

const tokenCache = new Map<string, { token: string; until: number }>();

async function googleAccount(userId: string) {
  const [row] = await db
    .select({ id: account.id, scope: account.scope })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "google")));
  return row ?? null;
}

/** Whether this user has granted Drive (drive.file) access. */
export async function isDriveConnected(userId: string): Promise<boolean> {
  if (config.drive.mock) return true;
  const acct = await googleAccount(userId);
  return !!acct && hasDriveScope(acct.scope);
}

/** A valid access token for the user's Google account (refreshed by Better Auth if needed). */
export async function getDriveToken(userId: string): Promise<string> {
  if (config.drive.mock) return "mock-drive-token";
  const hit = tokenCache.get(userId);
  if (hit && hit.until > Date.now()) return hit.token;
  const acct = await googleAccount(userId);
  if (!acct || !hasDriveScope(acct.scope)) throw driveError("not_connected");
  let res: { accessToken?: string; accessTokenExpiresAt?: Date | string };
  try {
    res = await auth.api.getAccessToken({ body: { accountId: acct.id, userId } });
  } catch {
    // Refresh token revoked or expired: the user has to connect Drive again.
    throw driveError("not_connected");
  }
  if (!res.accessToken) throw driveError("not_connected");
  const exp = res.accessTokenExpiresAt ? new Date(res.accessTokenExpiresAt).getTime() : Date.now() + 5 * 60_000;
  tokenCache.set(userId, { token: res.accessToken, until: exp - 60_000 });
  if (tokenCache.size > 2000) tokenCache.clear();
  return res.accessToken;
}

function forgetToken(userId: string): void {
  tokenCache.delete(userId);
}

/* ------------------------------ requests ------------------------------- */

function fileUrl(fileId: string, query: Record<string, string>): string {
  const qs = new URLSearchParams({ supportsAllDrives: "true", ...query });
  return `${config.drive.apiBase}/drive/v3/files/${encodeURIComponent(fileId)}?${qs}`;
}

/** Fetch with the user's token; on 401 drop the cached token and try once more. */
async function driveFetch(userId: string, url: string, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}) {
  for (let attempt = 0; ; attempt++) {
    const token = await getDriveToken(userId);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { ...init.headers, authorization: `Bearer ${token}` },
        signal: init.signal,
        // Redirects are followed; fetch drops Authorization on cross-origin redirects.
      });
    } catch (err) {
      if (init.signal?.aborted) throw err;
      throw driveError("unavailable");
    }
    if (res.status === 401 && attempt === 0) {
      await res.body?.cancel();
      forgetToken(userId);
      continue;
    }
    return res;
  }
}

/** Map a non-OK Drive response to a DriveError (403 covers both "no access" and quota). */
async function toDriveError(res: Response): Promise<DriveError> {
  const text = await res.text().catch(() => "");
  if (res.status === 401) return driveError("not_connected");
  if (res.status === 404) return driveError("not_found", 404);
  if (res.status === 429 || /rateLimitExceeded|downloadQuotaExceeded|userRateLimitExceeded/.test(text)) {
    return driveError("rate_limited", 429);
  }
  if (res.status === 403) return driveError("forbidden", 403);
  return driveError("unavailable");
}

export async function getDriveFile(userId: string, fileId: string): Promise<DriveFileMeta> {
  const res = await driveFetch(userId, fileUrl(fileId, { fields: META_FIELDS }));
  if (!res.ok) throw await toDriveError(res);
  return (await res.json()) as DriveFileMeta;
}

/** Open the file's bytes, forwarding a single validated Range header. */
export async function openDriveMedia(userId: string, fileId: string, range: string | null, signal: AbortSignal) {
  const res = await driveFetch(userId, fileUrl(fileId, { alt: "media" }), {
    headers: range ? { range } : {},
    signal,
  });
  if (res.ok || res.status === 416) return res;
  throw await toDriveError(res);
}

/**
 * Thumbnail links come from Drive's own API response, but the owner's token is only ever
 * sent to Google's image host (or the dev mock), never to an arbitrary URL.
 */
export function isTrustedThumbnailUrl(link: string): boolean {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return false;
  }
  if (config.drive.mock) return link.startsWith(`${config.drive.apiBase}/`);
  return u.protocol === "https:" && (u.hostname === "googleusercontent.com" || u.hostname.endsWith(".googleusercontent.com"));
}

export async function openDriveThumbnail(userId: string, link: string, signal: AbortSignal) {
  if (!isTrustedThumbnailUrl(link)) throw driveError("unavailable");
  const res = await driveFetch(userId, link, { signal });
  if (!res.ok) throw await toDriveError(res);
  return res;
}

/** Duration and dimensions from Drive's metadata (absent while Drive is still processing). */
export function videoFieldsFromMeta(meta: DriveFileMeta) {
  const m = meta.videoMediaMetadata;
  const duration = m?.durationMillis ? Number(m.durationMillis) : NaN;
  return {
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
    width: m?.width ?? null,
    height: m?.height ?? null,
  };
}
