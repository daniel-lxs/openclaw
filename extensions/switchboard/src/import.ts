import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { SWITCHBOARD_COLUMNS, type SwitchboardSnapshot } from "./contract.js";
import { openSwitchboardDatabase } from "./database.js";

function orderedJson(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b)));
  }
  return value;
}

/** For the source reader's historical projection only; active worker grants do not cross boards. */
function historicalJson(source: Record<string, unknown> | undefined): string | null {
  if (!source) {
    return null;
  }
  return JSON.stringify(source, (key, value: unknown) =>
    /^(token|accessToken|refreshToken|apiKey|clientSecret)$/i.test(key)
      ? undefined
      : orderedJson(key, value),
  );
}

/** Offline migration: call on the copy or under exclusive Gateway custody. No live Workboard dependency. */
export function importSwitchboardSnapshot(databasePath: string, input: SwitchboardSnapshot) {
  const records = new Map(input.sourceRecords?.map((entry) => [entry.id, entry.record]));
  const files = new Map(input.attachments.map((item) => [item.attachment.id, item]));
  const ids = new Set(input.cards.map((card) => card.id));
  if (
    ids.size !== input.cards.length ||
    files.size !== input.attachments.length ||
    records.size !== (input.sourceRecords?.length ?? 0) ||
    [...records.keys()].some((id) => !ids.has(id))
  ) {
    throw new Error("The snapshot contains duplicate or unknown record IDs.");
  }
  const board = openSwitchboardDatabase(databasePath);
  const { db, query } = board;
  try {
    return runSqliteImmediateTransactionSync(db, () => {
      let imported = 0;
      let existing = 0;
      const used = new Set<string>();
      for (const card of input.cards) {
        if (
          !card.id ||
          !card.title ||
          !SWITCHBOARD_COLUMNS.includes(card.column) ||
          !Number.isFinite(card.position) ||
          !Number.isFinite(card.createdAt) ||
          !Number.isFinite(card.updatedAt) ||
          !Array.isArray(card.sessionKeys) ||
          !card.sessionKeys.every((key) => typeof key === "string" && key.length > 0)
        ) {
          throw new Error(
            "A source card is missing its ID, title, placement, session list or timestamps.",
          );
        }
        const source = historicalJson(records.get(card.id));
        const digest = createHash("sha256")
          .update(JSON.stringify(card, orderedJson))
          .update("\0")
          .update(source ?? "");
        const attachments = (card.attachments ?? []).map((attachment) => {
          const payload = files.get(attachment.id);
          if (
            used.has(attachment.id) ||
            attachment.cardId !== card.id ||
            !payload ||
            !isDeepStrictEqual(attachment, payload.attachment)
          ) {
            throw new Error(`Attachment record mismatch for ${attachment.id}.`);
          }
          used.add(attachment.id);
          const bytes = Buffer.from(payload.contentBase64, "base64");
          if (
            bytes.byteLength !== attachment.byteSize ||
            bytes.toString("base64") !== payload.contentBase64
          ) {
            throw new Error(`Invalid attachment content for ${attachment.id}.`);
          }
          digest.update(createHash("sha256").update(bytes).digest());
          return { attachment, bytes };
        });
        const signature = digest.digest("hex");
        const previous = executeSqliteQueryTakeFirstSync(
          db,
          query
            .selectFrom("switchboard_cards")
            .select("import_signature")
            .where("id", "=", card.id),
        );
        if (previous) {
          if (previous.import_signature !== signature) {
            throw new Error(`A different card already uses ID ${card.id}.`);
          }
          existing++;
          continue;
        }
        executeSqliteQuerySync(
          db,
          query.insertInto("switchboard_cards").values({
            id: card.id,
            document: JSON.stringify(card),
            source_record: source,
            import_signature: signature,
          }),
        );
        for (const { attachment, bytes } of attachments) {
          board.storeBytes(attachment, bytes);
        }
        imported++;
      }
      if (used.size !== files.size) {
        throw new Error("The snapshot contains an attachment with no matching card.");
      }
      return { imported, existing, attachments: used.size };
    });
  } finally {
    board.close();
  }
}
