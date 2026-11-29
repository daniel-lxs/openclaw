import path from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isPathInside, root as openRoot } from "openclaw/plugin-sdk/file-access-runtime";
import { resizeToJpeg } from "openclaw/plugin-sdk/media-runtime";
import { MAX_ATTACHMENT_BYTES } from "./store-constants.js";

const MIME_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const SIZES = [
  [1600, 82],
  [1280, 70],
  [960, 60],
] as const;

const LOG_EXTENSIONS = new Set([".json", ".log", ".md", ".txt"]);

export const isProofFilePath = (file: string) => {
  const extension = path.extname(file).toLowerCase();
  return extension in MIME_TYPES || LOG_EXTENSIONS.has(extension);
};

/** Copy a screenshot or log out of the worker's own folders so it outlives them. */
export async function readProofFile(folders: Array<string | undefined>, file: string) {
  const roots = folders.filter((folder): folder is string => Boolean(folder));
  if (!roots[0]) {
    throw new Error("this session has no workspace directory");
  }
  // A relative path means the folder the worker works in, which is listed first.
  const target = path.resolve(roots[0], file);
  const root = roots.find((folder) => isPathInside(folder, target));
  if (!root) {
    throw new Error(`save it inside your workspace: ${roots.join(" or ")}`);
  }
  const workspace = await openRoot(root);
  const { buffer } = await workspace.read(path.relative(root, target), {
    hardlinks: "reject",
    symlinks: "reject",
    maxBytes: MAX_SOURCE_BYTES,
  });
  const name = path.basename(target);
  if (LOG_EXTENSIONS.has(path.extname(name).toLowerCase())) {
    // The end of a long log is where the result is.
    return {
      fileName: name,
      mimeType: "text/plain",
      contentBase64: buffer.subarray(-MAX_ATTACHMENT_BYTES).toString("base64"),
    };
  }
  if (buffer.length <= MAX_ATTACHMENT_BYTES) {
    return {
      fileName: name,
      mimeType: MIME_TYPES[path.extname(name).toLowerCase()]!,
      contentBase64: buffer.toString("base64"),
    };
  }
  let failure = "it is too large even when shrunk";
  for (const [maxSide, quality] of SIZES) {
    try {
      const jpeg = await resizeToJpeg({ buffer, maxSide, quality, withoutEnlargement: true });
      if (jpeg.length <= MAX_ATTACHMENT_BYTES) {
        return {
          fileName: `${path.parse(name).name}.jpg`,
          mimeType: "image/jpeg",
          contentBase64: jpeg.toString("base64"),
        };
      }
    } catch (error) {
      failure = formatErrorMessage(error);
      break;
    }
  }
  throw new Error(failure);
}
