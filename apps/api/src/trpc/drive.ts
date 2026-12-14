import { newId, video } from "@capturecat/db";
import { canCreateMedia, driveCreateInput, isDriveVideoMime } from "@capturecat/shared";
import { and, eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db.js";
import { DriveError, getDriveFile, getDriveToken, isDriveConnected, videoFieldsFromMeta } from "../drive.js";
import { toViewer } from "../viewer.js";
import { emitVideoUpdated } from "./videos.js";
import { authed, badRequest, forbidden, router } from "./trpc.js";

function requireEnabled() {
  if (!config.drive.enabled) badRequest("Google Drive isn't enabled on this server.");
}

function rethrow(err: unknown): never {
  if (err instanceof DriveError) badRequest(err.message);
  throw err;
}

export const driveRouter = router({
  /** Whether the feature is on and whether the signed-in user has granted drive.file. */
  status: authed.query(async ({ ctx }) => ({
    enabled: config.drive.enabled,
    mock: config.drive.mock,
    connected: config.drive.enabled ? await isDriveConnected(ctx.user.id) : false,
  })),

  /**
   * The signed-in user's OWN access token, for Google Picker in their browser. It carries
   * only drive.file (+ sign-in scopes). A mutation, so the Origin check applies.
   */
  pickerToken: authed.mutation(async ({ ctx }) => {
    requireEnabled();
    if (config.drive.mock) badRequest("Google Picker isn't available with the Drive mock.");
    if (ctx.user.impersonatedBy) forbidden("Not available while impersonating.");
    try {
      return { accessToken: await getDriveToken(ctx.user.id) };
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * Register a picked Drive file as a video. The file is checked with the caller's own token
   * (so only files they can read, and with drive.file only files they picked); its mime type
   * must be browser-playable video. Nothing is downloaded and no quota is used.
   */
  addVideo: authed.input(driveCreateInput).mutation(async ({ ctx, input }) => {
    requireEnabled();
    if (!canCreateMedia(toViewer(ctx.user))) forbidden("Your account is suspended.");
    if (ctx.user.impersonatedBy) forbidden("Not available while impersonating.");

    const [existing] = await db
      .select({ id: video.id })
      .from(video)
      .where(and(eq(video.ownerId, ctx.user.id), eq(video.driveFileId, input.fileId)));
    if (existing) return { id: existing.id, existing: true };

    const meta = await getDriveFile(ctx.user.id, input.fileId).catch(rethrow);
    if (meta.trashed) badRequest("That file is in the Drive trash.");
    if (!isDriveVideoMime(meta.mimeType)) {
      badRequest("Only MP4, WebM or MOV videos can be added from Google Drive (they're played as-is, not converted).");
    }

    const id = newId();
    const title = (meta.name || "Untitled").replace(/\.[A-Za-z0-9]{2,4}$/, "").trim().slice(0, 200) || "Untitled";
    const [created] = await db
      .insert(video)
      .values({
        id,
        ownerId: ctx.user.id,
        title,
        source: "drive",
        status: "ready",
        visibility: "private",
        driveFileId: meta.id || input.fileId,
        driveMimeType: meta.mimeType,
        sizeBytes: 0,
        ...videoFieldsFromMeta(meta),
      })
      .returning();
    await emitVideoUpdated(created!);
    return { id, existing: false };
  }),
});
