import { createHash } from "node:crypto";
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
import { createCardOperations } from "./card-operations.js";
import type { SwitchboardAttachment, SwitchboardCard } from "./contract.js";
import type { CardMutation } from "./operations.js";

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

  const operations = createCardOperations({
    read,
    all: () =>
      executeSqliteQuerySync(db, cards.select("document")).rows.map(
        (row) => JSON.parse(row.document) as SwitchboardCard,
      ),
    save(card, creating) {
      const document = JSON.stringify(card);
      if (creating) {
        executeSqliteQuerySync(
          db,
          query
            .insertInto("switchboard_cards")
            .values({ id: card.id, document, source_record: null, import_signature: null }),
        );
      } else {
        executeSqliteQuerySync(
          db,
          query.updateTable("switchboard_cards").set({ document }).where("id", "=", card.id),
        );
      }
    },
    storeBytes,
  });

  return {
    db,
    query,
    storeBytes,
    read,
    mutate(input: CardMutation) {
      return runSqliteImmediateTransactionSync(db, () => operations.mutate(input));
    },
    list: operations.list,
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
