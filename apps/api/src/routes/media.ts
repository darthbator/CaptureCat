import { Readable } from "node:stream";
import fastifyStatic from "@fastify/static";
import { video as videoTable, type Video } from "@capturecat/db";
import { canView, isDriveVideoMime, posterSizedThumbnail } from "@capturecat/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config, paths } from "../config.js";
import { db } from "../db.js";
import { DriveError, getDriveFile, openDriveMedia, openDriveThumbnail, videoFieldsFromMeta } from "../drive.js";
import { getRequestUser, getVideoCached, invalidateVideo, toViewer, videoAccess, type RequestUser } from "../viewer.js";

/** Only plain relative file paths: no "..", no backslashes, no absolute paths. */
const SAFE_PATH = /^(?!.*\.\.)[A-Za-z0-9_\-./]+$/;

export function mediamtxAuthHeader(): string {
  return `Basic ${Buffer.from(`capturecat:${config.mediamtx.secret}`).toString("base64")}`;
}

/**
 * Every media file and live playlist/segment goes through an auth check:
 * signed in AND (video is public OR requester is owner/admin).
 */
async function authorize(request: FastifyRequest<{ Params: { videoId: string; "*": string } }>, reply: FastifyReply) {
  const rest = request.params["*"];
  if (!SAFE_PATH.test(rest) || rest.startsWith("/")) {
    reply.code(400).send({ error: "Bad path" });
    return null;
  }
  const me = await getRequestUser(request.headers);
  if (!me) {
    reply.code(401).send({ error: "Sign in required" });
    return null;
  }
  const v = await getVideoCached(request.params.videoId);
  if (!v || !canView(toViewer(me), videoAccess(v))) {
    reply.code(404).send({ error: "Not found" });
    return null;
  }
  return { v, rest, me };
}

/* ------------------------- Google Drive source -------------------------- */

/** Only one simple range: "bytes=N-", "bytes=N-M" or "bytes=-N". */
const SINGLE_RANGE = /^bytes=(\d{1,15}-\d{0,15}|-\d{1,15})$/;
/** Headers copied from Drive's response; everything else (cookies, type, …) is dropped. */
const DRIVE_PASS_HEADERS = ["content-length", "content-range", "accept-ranges"];

/** Concurrent proxied Drive streams per viewer (seeking opens and aborts many requests). */
const openStreams = new Map<string, number>();

/** When Drive hadn't finished processing at registration, fill in duration/size later. */
const metaRefreshAt = new Map<string, number>();
function maybeRefreshDriveMeta(v: Video): void {
  if (v.durationMs != null || !v.driveFileId) return;
  const last = metaRefreshAt.get(v.id) ?? 0;
  if (Date.now() - last < 5 * 60_000) return;
  metaRefreshAt.set(v.id, Date.now());
  void getDriveFile(v.ownerId, v.driveFileId)
    .then(async (meta) => {
      const fields = videoFieldsFromMeta(meta);
      if (fields.durationMs == null) return;
      await db.update(videoTable).set({ ...fields, updatedAt: new Date() }).where(eq(videoTable.id, v.id));
      invalidateVideo(v.id);
    })
    .catch(() => {});
}

function sendDriveError(reply: FastifyReply, err: unknown) {
  if (err instanceof DriveError) {
    return reply.code(err.status).header("cache-control", "no-store").send({ error: err.message, kind: err.kind });
  }
  if ((err as Error)?.name === "AbortError") return reply;
  throw err;
}

/**
 * Drive-backed video: streamed through from the OWNER's Drive with the owner's token
 * (viewers never need Drive access; the usual canView check already ran). The file id comes
 * from our DB only. The response type is always the whitelisted mime type stored at
 * registration, never Drive's, with nosniff + a sandbox CSP, so nothing but video is ever
 * served from our origin.
 */
async function serveDrive(request: FastifyRequest, reply: FastifyReply, v: Video, rest: string, me: RequestUser) {
  if (!v.driveFileId || v.status !== "ready") return reply.code(404).send({ error: "Not found" });
  const controller = new AbortController();
  reply.raw.on("close", () => controller.abort());
  reply.header("x-content-type-options", "nosniff");
  reply.header("content-security-policy", "default-src 'none'; sandbox");

  if (rest === "poster") {
    try {
      const meta = await getDriveFile(v.ownerId, v.driveFileId);
      if (!meta.thumbnailLink) return reply.code(404).send({ error: "No thumbnail" });
      const res = await openDriveThumbnail(v.ownerId, posterSizedThumbnail(meta.thumbnailLink), controller.signal);
      reply.header("content-type", "image/jpeg").header("cache-control", "private, max-age=3600");
      if (!res.body) return reply.send();
      return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
    } catch (err) {
      return sendDriveError(reply, err);
    }
  }

  if (rest !== "file") return reply.code(404).send({ error: "Not found" });
  const mime = v.driveMimeType;
  if (!isDriveVideoMime(mime)) return reply.code(415).send({ error: "Unsupported file type" });
  const rawRange = request.headers.range;
  const range = typeof rawRange === "string" && rawRange ? rawRange.trim() : null;
  if (range && !SINGLE_RANGE.test(range)) return reply.code(416).send({ error: "Unsupported range" });

  const open = openStreams.get(me.id) ?? 0;
  if (open >= config.drive.maxStreamsPerUser) {
    return reply.code(429).header("retry-after", "2").send({ error: "Too many open video streams." });
  }
  openStreams.set(me.id, open + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const n = (openStreams.get(me.id) ?? 1) - 1;
    if (n <= 0) openStreams.delete(me.id);
    else openStreams.set(me.id, n);
  };
  reply.raw.on("close", release);

  maybeRefreshDriveMeta(v);
  let res: Response;
  try {
    res = await openDriveMedia(v.ownerId, v.driveFileId, range, controller.signal);
  } catch (err) {
    release();
    return sendDriveError(reply, err);
  }
  reply.code(res.status);
  for (const h of DRIVE_PASS_HEADERS) {
    const val = res.headers.get(h);
    if (val) reply.header(h, val);
  }
  reply.header("accept-ranges", "bytes");
  reply.header("content-type", mime);
  reply.header("content-disposition", "inline");
  reply.header("cache-control", "private, max-age=300");
  if (!res.body || res.status === 416) {
    await res.body?.cancel();
    return reply.send();
  }
  return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
}

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  await app.register(fastifyStatic, { root: paths.media, serve: false, decorateReply: true });

  app.get<{ Params: { videoId: string; "*": string } }>("/media/:videoId/*", async (request, reply) => {
    const ok = await authorize(request, reply);
    if (!ok) return reply;
    if (ok.v.source === "drive") return serveDrive(request, reply, ok.v, ok.rest, ok.me);
    reply.header("cache-control", ok.rest.endsWith(".m3u8") ? "private, no-cache" : "private, max-age=86400");
    return reply.sendFile(`${ok.v.id}/${ok.rest}`, paths.media);
  });

  /** Live HLS: proxied from MediaMTX (internal only), keyed by our video id. */
  app.get<{ Params: { videoId: string; "*": string } }>("/live/:videoId/*", async (request, reply) => {
    const ok = await authorize(request, reply);
    if (!ok) return reply;
    if (ok.v.status !== "live" || !ok.v.channelId) return reply.code(404).send({ error: "Not live" });
    const query = request.url.includes("?") ? request.url.slice(request.url.indexOf("?")) : "";
    const upstream = `${config.mediamtx.hlsUrl}/live/${ok.v.channelId}/${ok.rest}${query}`;
    const controller = new AbortController();
    request.raw.on("close", () => controller.abort());
    let res: Response;
    try {
      res = await fetch(upstream, { headers: { authorization: mediamtxAuthHeader() }, signal: controller.signal });
    } catch {
      return reply.code(502).send({ error: "Live server unavailable" });
    }
    reply.code(res.status);
    for (const h of ["content-type", "content-length", "cache-control"]) {
      const val = res.headers.get(h);
      if (val) reply.header(h, val);
    }
    reply.header("cache-control", "private, no-cache");
    if (!res.body) return reply.send();
    return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
  });
}
