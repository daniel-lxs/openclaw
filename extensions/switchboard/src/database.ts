import { randomUUID, createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { configureSqliteConnectionPragmas } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  admitSqliteSchema,
  assertTransactionUsable,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
  openNodeSqliteDatabase,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { SwitchboardAttachment, SwitchboardCard } from "./contract.js";
import type { CardMutation, ProofInput, SwitchboardOperations } from "./operations.js";
import { editReport } from "./report.js";

const schemaReady: SqliteDatabaseAdmissionKey<true> = {
  name: "switchboard.schema",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

type Tables = {
  switchboard_cards: {
    id: string;
    document: string;
    source_record: string | null;
    import_signature: string | null;
  };
  switchboard_attachments: { id: string; card_id: string; body: Uint8Array; sha256: string };
};

export function openSwitchboardDatabase(databasePath: string) {
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  closeSync(openSync(databasePath, "a", 0o600));
  const db = openNodeSqliteDatabase(databasePath);
  let maintenance: ReturnType<typeof configureSqliteConnectionPragmas> | undefined;
  try {
    maintenance = configureSqliteConnectionPragmas(db, {
      databasePath,
      databaseLabel: "Switchboard",
      foreignKeys: true,
      checkpointIntervalMs: 0,
    });
    admitSqliteSchema(db);
    if (!getSqliteDatabaseAdmission(db, schemaReady)) {
      runSqliteImmediateTransactionSync(db, () =>
        db.exec(`
      CREATE TABLE IF NOT EXISTS switchboard_cards (
        id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)),
        source_record TEXT, import_signature TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS switchboard_attachments (
        id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES switchboard_cards(id) ON DELETE CASCADE,
        body BLOB NOT NULL, sha256 TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS switchboard_card_attachments ON switchboard_attachments(card_id);
    `),
      );
      publishSqliteDatabaseAdmission(db, schemaReady, true);
    }
  } catch (error) {
    try {
      maintenance?.close();
    } finally {
      db.close();
    }
    throw error;
  }
  const query = getNodeSqliteKysely<Tables>(db);
  const cards = query.selectFrom("switchboard_cards");
  const read = (id: string): SwitchboardCard => {
    const row = executeSqliteQueryTakeFirstSync(db, cards.select("document").where("id", "=", id));
    if (!row) {
      throw new Error("Switchboard card not found.");
    }
    // This database's only writers serialize SwitchboardCard into document.
    return JSON.parse(row.document) as SwitchboardCard;
  };

  function storeBytes(attachment: SwitchboardAttachment, bytes: Uint8Array) {
    if (bytes.byteLength !== attachment.byteSize) {
      throw new Error("Attachment byte count does not match its record.");
    }
    executeSqliteQuerySync(
      db,
      query.insertInto("switchboard_attachments").values({
        id: attachment.id,
        card_id: attachment.cardId,
        body: bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      }),
    );
  }

  function addProof(card: SwitchboardCard, { proof, file }: ProofInput, now: number) {
    (card.proof ??= []).push({ id: randomUUID(), createdAt: now, ...proof });
    if (file) {
      const attachment: SwitchboardAttachment = {
        id: randomUUID(),
        cardId: card.id,
        createdAt: now,
        fileName: file.fileName,
        mimeType: file.mimeType,
        byteSize: file.bytes.byteLength,
        note: [proof.label, file.copyNote].filter(Boolean).join(" ") || undefined,
      };
      storeBytes(attachment, file.bytes);
      (card.attachments ??= []).push(attachment);
    }
  }

  function linkedCard(sessionKey: string) {
    const linked = list({}).filter((card) => card.linkedBy?.[sessionKey]);
    if (linked.length !== 1) {
      throw new Error(
        linked.length
          ? `This conversation works on several cards. Give the card ID: ${linked.map((card) => `${card.id} (${card.title})`).join(", ")}.`
          : "This conversation is not linked to a Switchboard card.",
      );
    }
    return linked[0]!;
  }

  function list({ includeArchived, column }: SwitchboardOperations["list"]["input"]) {
    const rows = executeSqliteQuerySync(db, cards.select("document")).rows;
    // Keep archived records for restore; placement and links are persisted card data.
    return rows
      .map((row) => JSON.parse(row.document) as SwitchboardCard)
      .filter(
        (card) => (includeArchived || !card.archivedAt) && (!column || column === card.column),
      )
      .toSorted(
        (a, b) => a.position - b.position || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
  }

  function mutate(input: CardMutation): SwitchboardCard {
    return runSqliteImmediateTransactionSync(db, () => {
      const now = Date.now();
      if (input.kind === "create") {
        const card: SwitchboardCard = {
          ...input.fields,
          id: randomUUID(),
          column: input.fields.column ?? "Parked",
          sessionKeys: [...new Set(input.fields.sessionKeys)],
          position: input.fields.position ?? now,
          createdAt: now,
          updatedAt: now,
        };
        executeSqliteQuerySync(
          db,
          query.insertInto("switchboard_cards").values({
            id: card.id,
            document: JSON.stringify(card),
            source_record: null,
            import_signature: null,
          }),
        );
        return card;
      }
      const card =
        input.kind === "result" && !input.id ? linkedCard(input.sessionKey) : read(input.id ?? "");
      const oldColumn = card.column;
      switch (input.kind) {
        case "update":
          Object.assign(card, input.fields);
          break;
        case "report": {
          const { column, sessionKeys } = input.fields;
          if (column !== undefined) {
            card.column = column;
          }
          if (sessionKeys !== undefined) {
            card.sessionKeys = sessionKeys;
          }
          card.report = editReport(card.report, input.fields, input.by, now);
          break;
        }
        case "answer":
          for (const { id, answer } of input.answers) {
            const ask = card.report?.asks?.find((item) => item.id === id);
            if (ask) {
              ask.answer = answer;
            }
          }
          break;
        case "assign": {
          const { worker } = input;
          const existing = card.workers?.find(
            (item) => item.agentId === worker.agentId && item.label === worker.label,
          );
          if (card.archivedAt && !(existing && worker.runId)) {
            throw new Error("Restore the card before assigning a worker.");
          }
          if (existing) {
            if (existing.runId && worker.runId && existing.runId !== worker.runId) {
              throw new Error("This assignment already has a different run.");
            }
            if (worker.runId && existing.sessionKey !== worker.sessionKey) {
              const prior = existing.sessionKey;
              card.sessionKeys = card.sessionKeys.filter((key) => key !== prior);
              if (card.linkedBy?.[prior]) {
                card.linkedBy[worker.sessionKey] = card.linkedBy[prior];
              }
            }
            if (worker.runId) {
              Object.assign(existing, worker);
            }
          } else {
            (card.workers ??= []).push(worker);
          }
          card.sessionKeys.push(existing?.sessionKey ?? worker.sessionKey);
          break;
        }
        case "archive":
          if (input.archived) {
            card.archivedAt = card.archivedAt ?? now;
          } else {
            delete card.archivedAt;
          }
          break;
        case "comment":
          (card.comments ??= []).push({ id: randomUUID(), createdAt: now, body: input.body });
          break;
        case "proof":
          addProof(card, input, now);
          break;
        case "result": {
          const to = card.linkedBy?.[input.sessionKey];
          if (!to) {
            throw new Error("Only a worker linked to this card can add to its result.");
          }
          if (!input.proof && card.comments?.at(-1)?.body === input.note) {
            return card;
          }
          (card.comments ??= []).push({ id: randomUUID(), createdAt: now, body: input.note });
          if (input.proof) {
            addProof(card, { proof: input.proof, file: input.file }, now);
          }
          card.followUp = {
            revision: (card.followUp?.revision ?? 0) + 1,
            heard: card.followUp?.heard ?? 0,
            to,
          };
          break;
        }
        case "heard":
          if (card.followUp) {
            card.followUp.heard = Math.max(
              card.followUp.heard,
              Math.min(input.revision, card.followUp.revision),
            );
          }
          break;
      }
      card.sessionKeys = [...new Set(card.sessionKeys)];
      const by = "by" in input ? input.by : undefined;
      const linkedBy = Object.fromEntries(
        card.sessionKeys.flatMap((key) => {
          const to = card.linkedBy?.[key] ?? (key !== by?.sessionKey ? by : undefined);
          return to ? [[key, to]] : [];
        }),
      );
      card.linkedBy = Object.keys(linkedBy).length ? linkedBy : undefined;
      if (card.column !== oldColumn) {
        (card.events ??= []).push({
          id: randomUUID(),
          kind: "placed",
          at: now,
          fromColumn: oldColumn,
          column: card.column,
        });
      }
      card.updatedAt = Math.max(now, card.updatedAt + 1);
      executeSqliteQuerySync(
        db,
        query
          .updateTable("switchboard_cards")
          .set({ document: JSON.stringify(card) })
          .where("id", "=", card.id),
      );
      return card;
    });
  }

  return {
    db,
    query,
    storeBytes,
    read,
    mutate,
    list,
    delete(id: string) {
      const result = executeSqliteQuerySync(
        db,
        query.deleteFrom("switchboard_cards").where("id", "=", id),
      );
      return { deleted: Boolean(result.numAffectedRows) };
    },
    attachment(id: string) {
      const row = executeSqliteQueryTakeFirstSync(
        db,
        query
          .selectFrom("switchboard_attachments")
          .innerJoin("switchboard_cards", "switchboard_cards.id", "switchboard_attachments.card_id")
          .select(["document", "body"])
          .where("switchboard_attachments.id", "=", id),
      );
      if (!row) {
        throw new Error("Switchboard attachment not found.");
      }
      const card = JSON.parse(row.document) as SwitchboardCard;
      const attachment = card.attachments?.find((item) => item.id === id);
      if (!attachment) {
        throw new Error("Switchboard attachment metadata is missing.");
      }
      return { attachment, contentBase64: Buffer.from(row.body).toString("base64") };
    },
    assertSettled() {
      assertTransactionUsable(db);
      if (db.isTransaction) {
        throw new Error("Switchboard transaction is still open.");
      }
    },
    close() {
      try {
        maintenance?.close();
      } finally {
        db.close();
      }
    },
  };
}
