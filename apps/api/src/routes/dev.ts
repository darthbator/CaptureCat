import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { newId, user } from "@capturecat/db";
import { asc } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { auth } from "../auth.js";
import { config, paths } from "../config.js";
import { db } from "../db.js";
import { sendFetchResponse } from "./auth.js";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLoopback(request: FastifyRequest): boolean {
  return LOOPBACK.has(request.socket.remoteAddress ?? "");
}

/**
 * Development-only login. Registered only when DEV_LOGIN=1 and NODE_ENV != production
 * (index.ts refuses to start otherwise), and only answers loopback connections.
 */
export async function devRoutes(app: FastifyInstance): Promise<void> {
  if (!config.devLogin || config.isProduction) return;

  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/api/dev/") && !isLoopback(request)) {
      return reply.code(404).send({ error: "Not found" });
    }
  });

  app.get("/api/dev/users", async () => {
    return db
      .select({ id: user.id, name: user.name, email: user.email, role: user.role, suspendedAt: user.suspendedAt })
      .from(user)
      .orderBy(asc(user.createdAt));
  });

  app.post("/api/dev/users", async () => {
    const id = newId(16);
    const n = Math.floor(Math.random() * 9000) + 1000;
    const [created] = await db
      .insert(user)
      .values({
        id,
        name: `User ${n}`,
        email: `user${n}@dev.capturecat.local`,
        emailVerified: true,
        quotaBytes: config.defaultQuotaBytes,
      })
      .returning({ id: user.id, name: user.name });
    return created;
  });

  app.post("/api/dev/login", async (request, reply) => {
    const body = z.object({ userId: z.string().min(1) }).parse(request.body);
    const url = new URL("/api/auth/dev/login", config.baseUrl);
    const response = await auth.handler(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: config.origin },
        body: JSON.stringify(body),
      }),
    );
    return sendFetchResponse(reply, response);
  });

  if (config.drive.mock) mockDriveRoutes(app);
}

/**
 * DRIVE_MOCK=1: a stand-in for the Drive v3 endpoints the proxy uses, backed by
 * <DATA_DIR>/mock-drive/<id>.json (metadata, as files.get returns it) and <id>.bin (bytes).
 * Its Content-Type is deliberately wrong (text/html) so tests prove the proxy never forwards it.
 */
function mockDriveRoutes(app: FastifyInstance): void {
  const ID = /^[A-Za-z0-9_-]{10,200}$/;
  const authorized = (request: FastifyRequest) => request.headers.authorization === "Bearer mock-drive-token";

  app.get<{ Params: { id: string }; Querystring: { alt?: string } }>(
    "/api/dev/mock-drive/drive/v3/files/:id",
    async (request, reply) => {
      if (!authorized(request)) return reply.code(401).send({ error: { code: 401 } });
      const { id } = request.params;
      if (!ID.test(id)) return reply.code(404).send({ error: { code: 404 } });
      const metaFile = path.join(paths.mockDrive, `${id}.json`);
      const meta = await readFile(metaFile, "utf8").then((t) => JSON.parse(t), () => null).catch(() => null);
      if (!meta) return reply.code(404).send({ error: { code: 404, message: "File not found" } });
      if (meta.forbidden) return reply.code(403).send({ error: { code: 403, errors: [{ reason: "insufficientFilePermissions" }] } });
      if (request.query.alt !== "media") {
        return { ...meta, id, thumbnailLink: `${config.drive.apiBase}/thumb/${id}=s220` };
      }
      const file = path.join(paths.mockDrive, `${id}.bin`);
      const size = (await stat(file)).size;
      reply.header("content-type", "text/html").header("set-cookie", "drive=leak").header("accept-ranges", "bytes");
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ""));
      if (!m) return reply.header("content-length", size).send(createReadStream(file));
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] ? (m[2] ? Math.min(Number(m[2]), size - 1) : size - 1) : size - 1;
      start = Math.max(0, start);
      if (start >= size || start > end) return reply.code(416).header("content-range", `bytes */${size}`).send();
      return reply
        .code(206)
        .header("content-range", `bytes ${start}-${end}/${size}`)
        .header("content-length", end - start + 1)
        .send(createReadStream(file, { start, end }));
    },
  );

  app.get<{ Params: { name: string } }>("/api/dev/mock-drive/thumb/:name", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send();
    const id = request.params.name.replace(/=s\d+$/, "");
    if (!ID.test(id)) return reply.code(404).send();
    const buf = await readFile(path.join(paths.mockDrive, `${id}.jpg`)).catch(() => null);
    if (!buf) return reply.code(404).send();
    return reply.header("content-type", "text/html").send(buf);
  });
}
