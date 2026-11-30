import path from "node:path";
import { root as openRoot } from "openclaw/plugin-sdk/file-access-runtime";
import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import type { CardMutation } from "./operations.js";

// Keep the existing proof upload's byte budgets. Imported attachments never pass through this reader.
const SOURCE_BYTES = 20 * 1024 * 1024;
const STORED_BYTES = 256 * 1024;
const logExtensions = new Set([".log", ".txt", ".md", ".json"]);

export async function readSwitchboardProof(
  workspace: string,
  file: string,
): Promise<NonNullable<Extract<CardMutation, { kind: "proof" }>["file"]>> {
  const target = path.resolve(workspace, file);
  const relative = path.relative(workspace, target);
  const root = await openRoot(workspace);
  const { buffer } = await root.read(relative, {
    hardlinks: "reject",
    symlinks: "reject",
    maxBytes: SOURCE_BYTES,
  });
  const fileName = path.basename(target);
  const log = logExtensions.has(path.extname(fileName).toLowerCase());
  const mimeType = log
    ? "text/plain"
    : (mimeTypeFromFilePath(fileName) ?? "application/octet-stream");
  if (buffer.length <= STORED_BYTES) {
    return { fileName, mimeType, bytes: buffer };
  }
  if (log) {
    return {
      fileName,
      mimeType,
      bytes: buffer.subarray(-STORED_BYTES),
      copyNote: "Last 256 KiB of the source log.",
    };
  }
  if (!/^image\/(?:png|jpeg|gif|webp)$/.test(mimeType)) {
    throw new Error("Attach a file of 256 KiB or less, or link to it.");
  }
  const { optimizeImageToJpeg } = await import("openclaw/plugin-sdk/web-media");
  const image = await optimizeImageToJpeg(buffer, STORED_BYTES, {
    fileName,
    contentType: mimeType,
  });
  if (image.buffer.length > STORED_BYTES) {
    throw new Error(
      "The image is still larger than 256 KiB after resizing. Attach a smaller image or link to the original.",
    );
  }
  return {
    fileName: path.parse(fileName).name + ".jpg",
    mimeType: "image/jpeg",
    bytes: image.buffer,
    copyNote: "Resized JPEG copy of the source image.",
  };
}
