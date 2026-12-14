import type { Video } from "@capturecat/db";
import { canAnnotate, canManageVideo, type VideoSource } from "@capturecat/shared";
import { toViewer, videoAccess, type RequestUser } from "../viewer.js";

export interface OwnerDto {
  id: string;
  name: string;
  image: string | null;
}

export function videoUrls(v: Video): { hls: string | null; file: string | null; poster: string | null; thumbnails: string | null } {
  const ready = v.status === "ready";
  if (v.source === "drive") {
    // Streamed from the owner's Google Drive through /media (progressive, Range requests).
    return {
      hls: null,
      file: ready ? `/media/${v.id}/file` : null,
      poster: ready ? `/media/${v.id}/poster` : null,
      thumbnails: null,
    };
  }
  return {
    file: null,
    hls:
      v.status === "live"
        ? `/live/${v.id}/index.m3u8`
        : ready
          ? `/media/${v.id}/hls/index.m3u8`
          : null,
    poster: ready ? `/media/${v.id}/poster.jpg` : null,
    thumbnails: ready && v.hasThumbnails ? `/media/${v.id}/thumbs.vtt` : null,
  };
}

export function toVideoDto(v: Video, owner: OwnerDto, me: RequestUser) {
  const viewer = toViewer(me);
  return {
    id: v.id,
    title: v.title,
    description: v.description,
    source: v.source as VideoSource,
    status: v.status as "live" | "processing" | "ready" | "failed",
    visibility: v.visibility as "private" | "public",
    publishedAt: v.publishedAt?.toISOString() ?? null,
    startedAt: v.startedAt?.toISOString() ?? null,
    endedAt: v.endedAt?.toISOString() ?? null,
    createdAt: v.createdAt.toISOString(),
    durationMs: v.durationMs,
    width: v.width,
    height: v.height,
    sizeBytes: v.sizeBytes,
    progress: v.progress,
    error: v.error,
    annotationCount: v.annotationCount,
    owner,
    urls: videoUrls(v),
    can: {
      manage: canManageVideo(viewer, videoAccess(v)),
      annotate: canAnnotate(viewer, videoAccess(v)) && (v.status === "live" || v.status === "ready"),
    },
  };
}

export type VideoDto = ReturnType<typeof toVideoDto>;
