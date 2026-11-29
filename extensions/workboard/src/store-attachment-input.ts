import { randomUUID } from "node:crypto";
import type { WorkboardAttachment } from "@openclaw/workboard-contract";
import { definedFields } from "../record-fields.js";
import { MAX_ATTACHMENT_BYTES } from "./store-constants.js";
import type { WorkboardAttachmentInput } from "./store-inputs.js";
import { normalizeBoundedString } from "./store-normalizers.js";

export function normalizeAttachmentInput(
  cardId: string,
  input: WorkboardAttachmentInput,
  now: number,
): { attachment: WorkboardAttachment; contentBase64: string } {
  const fileName = normalizeBoundedString(input.fileName, undefined, 240, "attachment file name");
  if (!fileName) {
    throw new Error("attachment fileName is required.");
  }
  const contentBase64 =
    typeof input.contentBase64 === "string" && input.contentBase64
      ? input.contentBase64
      : undefined;
  if (!contentBase64) {
    throw new Error("attachment contentBase64 is required.");
  }
  if (
    !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) ||
    contentBase64.length % 4 !== 0 ||
    contentBase64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
  ) {
    throw new Error("attachment contentBase64 must be canonical base64.");
  }
  const decoded = Buffer.from(contentBase64, "base64");
  if (decoded.toString("base64") !== contentBase64) {
    throw new Error("attachment contentBase64 must be canonical base64.");
  }
  const byteSize = decoded.length;
  if (byteSize <= 0 || byteSize > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment must be between 1 and ${MAX_ATTACHMENT_BYTES} bytes.`);
  }
  const mimeType = normalizeBoundedString(input.mimeType, undefined, 160, "attachment MIME type");
  const note = normalizeBoundedString(input.note, undefined, 400, "attachment note");
  const attachment: WorkboardAttachment = definedFields({
    id: randomUUID(),
    cardId,
    createdAt: now,
    fileName,
    byteSize,
    mimeType,
    note,
  });
  return { attachment, contentBase64 };
}
