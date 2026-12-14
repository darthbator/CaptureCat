import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import ffmpegPath from "ffmpeg-static";

/**
 * Google Drive source against the dev mock (DRIVE_MOCK=1, the `pnpm dev` default):
 * add a "Drive" file by id, play it through the /media proxy (progressive MP4, Range
 * requests), seek, and pin an annotation on it.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const devDir = path.resolve(here, "../../../.dev");
const sample = path.join(devDir, "e2e", "drive-clip.mp4");
const driveDir = path.join(process.env.E2E_DATA_DIR ?? path.join(devDir, "data"), "mock-drive");
const fileId = "e2eDriveClip0001";

test.beforeAll(() => {
  if (!existsSync(sample)) {
    mkdirSync(path.dirname(sample), { recursive: true });
    const r = spawnSync(ffmpegPath as unknown as string, [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440",
      "-t", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "60", "-c:a", "aac", "-shortest",
      "-movflags", "+faststart", sample,
    ]);
    if (r.status !== 0) throw new Error("ffmpeg failed to make the sample clip");
  }
  mkdirSync(driveDir, { recursive: true });
  copyFileSync(sample, path.join(driveDir, `${fileId}.bin`));
  writeFileSync(
    path.join(driveDir, `${fileId}.json`),
    JSON.stringify({ name: "Drive E2E.mp4", mimeType: "video/mp4", videoMediaMetadata: { width: 1280, height: 720, durationMillis: "10000" } }),
  );
});

test("add a Drive video, play it through the proxy, and annotate it", async ({ page, context }) => {
  const cfg = await (await context.request.get("/api/public-config")).json();
  test.skip(!cfg.drive?.mock, "needs DRIVE_MOCK=1");
  expect((await context.request.post("/api/dev/login", { data: { userId: "dev-alice" } })).ok()).toBeTruthy();

  await page.goto("/library");
  const panel = page.getByTestId("drive-import");
  await expect(panel).toBeVisible();
  await panel.getByLabel("Mock Drive file id").fill(fileId);
  await panel.getByRole("button", { name: "Add" }).click();

  await expect(page).toHaveURL(/\/v\//);
  await expect(page.getByText("Google Drive", { exact: true })).toBeVisible();
  const stage = page.getByTestId("player-stage");
  await expect(stage).toBeVisible();

  // Plays as a progressive file (no hls.js) and seeks via Range requests.
  await page.locator("video").evaluate(async (v: HTMLVideoElement) => {
    if (v.readyState < 1) await new Promise((r) => v.addEventListener("loadedmetadata", r, { once: true }));
    v.currentTime = 4;
    await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
  });
  expect(await page.locator("video").evaluate((v: HTMLVideoElement) => [v.src.includes("/file"), Math.round(v.duration)])).toEqual([true, 10]);

  const box = (await stage.boundingBox())!;
  await stage.click({ position: { x: box.width * 0.6, y: box.height * 0.5 } });
  const composer = page.getByPlaceholder("What's happening here?");
  await expect(composer).toBeVisible();
  await composer.fill("Drive overlay works");
  await page.getByRole("button", { name: "Post" }).click();
  await expect(page.getByTestId("annotation-item")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /Annotation at 0:04/ })).toBeVisible();
  await expect(stage.getByText("Drive overlay works")).toBeVisible();

  // Cleanup: deleting the video leaves the Drive file alone.
  page.on("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Delete" }).last().click();
  await expect(page).toHaveURL(/\/library/);
  expect(existsSync(path.join(driveDir, `${fileId}.bin`))).toBe(true);
});
