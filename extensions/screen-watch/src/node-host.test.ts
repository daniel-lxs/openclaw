import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { countChangedTiles, removeLeftoverFrames } from "./node-host.js";

const tiles = (...values: number[]) => Uint8Array.from(values);

describe("countChangedTiles", () => {
  it("counts a tile whose mean colour moved", () => {
    expect(countChangedTiles(tiles(10, 10, 10, 200, 0, 0), tiles(10, 10, 10, 200, 90, 0))).toBe(1);
  });

  it("ignores rendering noise", () => {
    expect(countChangedTiles(tiles(10, 10, 10), tiles(13, 7, 16))).toBe(0);
  });

  it("treats a different grid as a full change", () => {
    expect(countChangedTiles(tiles(1, 2, 3), tiles(1, 2, 3, 4, 5, 6))).toBe(2);
  });
});

describe("removeLeftoverFrames", () => {
  it("removes frames a killed capture left behind, and keeps ones in use", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "screen-watch-frames-"));
    await writeFile(path.join(dir, "old.frame"), "x");
    await writeFile(path.join(dir, "new.frame"), "x");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(path.join(dir, "old.frame"), hourAgo, hourAgo);
    await removeLeftoverFrames(dir);
    await expect(readdir(dir)).resolves.toEqual(["new.frame"]);
    await rm(dir, { recursive: true });
  });
});
