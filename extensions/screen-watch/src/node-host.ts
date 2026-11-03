// Runs on the Mac being watched, inside `openclaw node run`. The tile comparison
// happens here, so a quiet check sends no pixels to the Gateway at all.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { runExec } from "openclaw/plugin-sdk/process-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import type {
  CaptureParams,
  CapturePayload,
  TileBaseline,
  UnavailablePayload,
  WindowRect,
  WindowsPayload,
} from "./protocol.js";

// node.invoke stops waiting after 30 seconds but cannot reap node-host children.
const HELPER_TIMEOUT_MS = 20_000;
// Means of 12x12 tiles: a change this size is a repaint, not antialiasing noise.
const TILE_CHANNEL_DELTA = 6;
const LEFTOVER_FRAME_MS = 5 * 60_000;

export function resolveHelperPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.OPENCLAW_SCREEN_WATCH_HELPER ||
    path.join(homedir(), ".openclaw", "tools", "screen-watch-capture")
  );
}

export function isCaptureHelperAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === "darwin" && existsSync(resolveHelperPath(env));
}

function preflight(): UnavailablePayload | undefined {
  if (process.platform !== "darwin") {
    return { status: "unavailable", reason: "unsupported_platform", detail: process.platform };
  }
  if (!isCaptureHelperAvailable()) {
    return { status: "unavailable", reason: "helper_missing", detail: resolveHelperPath() };
  }
  return undefined;
}

async function runHelper(args: string[]): Promise<unknown> {
  const { stdout } = await runExec(resolveHelperPath(), args, {
    logOutput: false,
    signal: AbortSignal.timeout(HELPER_TIMEOUT_MS),
  });
  return JSON.parse(stdout);
}

/** Tiles whose mean colour moved. Different grids mean the window was resized: all changed. */
export function countChangedTiles(
  previous: Uint8Array,
  current: Uint8Array,
  channelDelta = TILE_CHANNEL_DELTA,
): number {
  if (previous.length !== current.length) {
    return Math.ceil(current.length / 3);
  }
  let changed = 0;
  for (let offset = 0; offset < current.length; offset += 3) {
    if (
      Math.abs(previous[offset]! - current[offset]!) > channelDelta ||
      Math.abs(previous[offset + 1]! - current[offset + 1]!) > channelDelta ||
      Math.abs(previous[offset + 2]! - current[offset + 2]!) > channelDelta
    ) {
      changed += 1;
    }
  }
  return changed;
}

function compareToBaseline(
  baseline: TileBaseline | undefined,
  current: Uint8Array,
  tilesX: number,
  tilesY: number,
): number {
  if (!baseline) {
    return Math.ceil(current.length / 3);
  }
  if (baseline.tilesX !== tilesX || baseline.tilesY !== tilesY) {
    return tilesX * tilesY;
  }
  return countChangedTiles(Buffer.from(baseline.fingerprint, "base64"), current);
}

/** A node host killed mid-capture cannot run its finally; frames must not outlive that. */
export async function removeLeftoverFrames(captureDir: string): Promise<void> {
  const cutoff = Date.now() - LEFTOVER_FRAME_MS;
  for (const name of await readdir(captureDir)) {
    const file = path.join(captureDir, name);
    const info = await stat(file).catch(() => undefined);
    if (info && info.mtimeMs < cutoff) {
      await rm(file, { force: true });
    }
  }
}

const rectArgument = (rect: WindowRect) => `${rect.x},${rect.y},${rect.width},${rect.height}`;

export async function handleListWindows(): Promise<WindowsPayload> {
  const refused = preflight();
  if (refused) {
    return refused;
  }
  try {
    return (await runHelper(["list"])) as WindowsPayload;
  } catch (err) {
    return { status: "unavailable", reason: "capture_failed", detail: coerceErrorMessage(err) };
  }
}

export async function handleCapture(params: CaptureParams): Promise<CapturePayload> {
  const refused = preflight();
  if (refused) {
    return refused;
  }
  const captureDir = path.join(resolvePreferredOpenClawTmpDir(), "screen-watch");
  await mkdir(captureDir, { recursive: true, mode: 0o700 });
  await chmod(captureDir, 0o700);
  const stem = path.join(captureDir, randomUUID());
  const framePath = `${stem}.frame`;
  const fingerprintPath = `${stem}.tiles`;
  try {
    await removeLeftoverFrames(captureDir);
    await writeFile(framePath, "", { mode: 0o600 });
    await writeFile(fingerprintPath, "", { mode: 0o600 });
    const result = (await runHelper([
      "capture",
      "--window-id",
      String(params.windowId),
      "--expect-bundle",
      params.expectedBundleId,
      "--out",
      framePath,
      "--fingerprint-out",
      fingerprintPath,
      ...(params.captureHidden ? ["--allow-hidden"] : []),
      ...(params.crop ? ["--crop", rectArgument(params.crop)] : []),
      ...(params.masks ?? []).flatMap((mask) => ["--mask", rectArgument(mask)]),
    ])) as UnavailablePayload | { status: "ok"; mime: string; tilesX: number; tilesY: number };
    if (result.status !== "ok") {
      return result;
    }
    const fingerprint = await readFile(fingerprintPath);
    const changedTiles = compareToBaseline(
      params.baseline,
      fingerprint,
      result.tilesX,
      result.tilesY,
    );
    if (changedTiles === 0) {
      return { status: "ok", changed: false, changedTiles };
    }
    return {
      status: "ok",
      changed: true,
      changedTiles,
      next: {
        fingerprint: fingerprint.toString("base64"),
        tilesX: result.tilesX,
        tilesY: result.tilesY,
      },
      ...(params.includeImage
        ? {
            image: { mime: result.mime, base64: (await readFile(framePath)).toString("base64") },
          }
        : {}),
    };
  } catch (err) {
    return { status: "unavailable", reason: "capture_failed", detail: coerceErrorMessage(err) };
  } finally {
    await Promise.allSettled([
      rm(framePath, { force: true }),
      rm(fingerprintPath, { force: true }),
    ]);
  }
}
