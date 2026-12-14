import { z } from "zod";

/**
 * Google Drive as a video source: the file stays in the owner's Drive and the API streams it
 * through (Range passthrough) using the owner's token. Nothing is copied to our disk.
 */

/** Per-file scope: only files the user picked with Google Picker, never the whole Drive. */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

/**
 * Drive videos are never transcoded, so only containers browsers can play are accepted.
 * The proxy always answers with this mime type (never Drive's), so nothing but video is
 * served from our origin.
 */
export const DRIVE_VIDEO_MIME_TYPES = ["video/mp4", "video/webm", "video/quicktime"] as const;
export type DriveVideoMime = (typeof DRIVE_VIDEO_MIME_TYPES)[number];

export function isDriveVideoMime(m: string | null | undefined): m is DriveVideoMime {
  return (DRIVE_VIDEO_MIME_TYPES as readonly string[]).includes(m ?? "");
}

/** Drive file ids are URL-safe base64-ish; reject anything else before it reaches a URL. */
export const driveFileId = z.string().regex(/^[A-Za-z0-9_-]{10,200}$/, "Invalid Drive file id");

export const driveCreateInput = z.object({ fileId: driveFileId });
export type DriveCreateInput = z.infer<typeof driveCreateInput>;

/** Whether a stored OAuth scope string (comma or space separated) includes Drive access. */
export function hasDriveScope(scope: string | null | undefined): boolean {
  return (scope ?? "").split(/[\s,]+/).includes(DRIVE_SCOPE);
}

/**
 * Drive thumbnail links end in a size suffix like `=s220`; ask for a poster-sized one.
 * Only rewrites a trailing `=s<digits>`; anything else is returned unchanged.
 */
export function posterSizedThumbnail(link: string, size = 1280): string {
  return link.replace(/=s\d+$/, `=s${size}`);
}
