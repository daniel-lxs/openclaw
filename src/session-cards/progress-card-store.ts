import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { Selectable } from "kysely";
import type { ProgressCard, ProgressCardStep } from "../../packages/gateway-protocol/src/index.js";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { withSqliteDatabaseWriteScope } from "../infra/sqlite-database-admission.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { ensureAssignmentChecklistTable } from "../state/openclaw-agent-assignment-checklist-install.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import { ensureOpenClawAgentProgressCardSchemaInTransaction } from "../state/openclaw-agent-progress-card-schema.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import {
  assignmentChecklistSignature,
  normalizeProgressCardWrite,
  presentProgressCardContent,
  type ProgressCardWrite,
} from "./progress-card-values.js";

type ProgressCardDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "session_progress_cards" | "session_progress_assignment_checklists" | "session_nodes"
>;
const CHECKLIST = "session_progress_assignment_checklists";
type StoredProgressCardRow = Selectable<ProgressCardDatabase["session_progress_cards"]> & {
  assignment_steps?: string | null;
  assignment_dismissed?: number | null;
};

function selectProgressCard(
  db: EngineConnection,
  sessionKey: string,
): StoredProgressCardRow | null {
  const query = getNodeSqliteKysely<ProgressCardDatabase>(db)
    .selectFrom("session_progress_cards")
    .selectAll("session_progress_cards")
    .where("session_progress_cards.session_key", "=", sessionKey);
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      query.$if(tableExists(db, CHECKLIST), (q) =>
        q
          .leftJoin(
            CHECKLIST,
            "session_progress_assignment_checklists.session_key",
            "session_progress_cards.session_key",
          )
          .select([
            "session_progress_assignment_checklists.steps_json as assignment_steps",
            "session_progress_assignment_checklists.dismissed as assignment_dismissed",
          ]),
      ),
    ) ?? null
  );
}

function clearProgressCardInTransaction(
  db: EngineConnection,
  sessionKey: string,
  expectedRevision?: number,
): boolean {
  const kysely = getNodeSqliteKysely<ProgressCardDatabase>(db);
  const hasChecklist = tableExists(db, CHECKLIST);
  const query = kysely
    .updateTable("session_progress_cards")
    .set((eb) => ({
      markdown: null,
      steps_json: null,
      revision: eb("revision", "+", 1),
      updated_at: Date.now(),
    }))
    .where("session_key", "=", sessionKey);
  // Card payloads do not change session entries or transcripts, including during reset.
  return withSqliteDatabaseWriteScope(db, [], () => {
    const cleared =
      executeSqliteQueryTakeFirstSync(
        db,
        (expectedRevision === undefined
          ? query
          : query
              .where("revision", "=", expectedRevision)
              .where((eb) =>
                eb.or([
                  eb("markdown", "is not", null),
                  eb("steps_json", "is not", null),
                  ...(hasChecklist
                    ? [
                        eb.exists(
                          eb
                            .selectFrom(CHECKLIST)
                            .select("session_key")
                            .where("session_key", "=", sessionKey)
                            .where("dismissed", "=", 0)
                            .where("steps_json", "!=", "[]"),
                        ),
                      ]
                    : []),
                ]),
              )
        ).returning(["revision", "created_at"]),
      ) !== undefined;
    if (cleared && hasChecklist) {
      // Retain the dismissed execution signature. A later housekeeping write or restart
      // cannot redisplay it; a genuine change in the assignment facts can.
      executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .updateTable(CHECKLIST)
          .set({ dismissed: 1, steps_json: "[]" })
          .where("session_key", "=", sessionKey),
      );
    }
    return cleared;
  });
}

function rowToProgressCard(row: StoredProgressCardRow): ProgressCard | null {
  const steps = row.steps_json ? readStoredSteps(row.steps_json) : undefined;
  const checklist =
    row.assignment_steps && !row.assignment_dismissed
      ? readStoredSteps(row.assignment_steps)
      : undefined;
  if (!row.markdown && !steps?.length && !checklist?.length) {
    return null;
  }
  return {
    sessionKey: row.session_key,
    revision: row.revision,
    updatedAt: row.updated_at,
    ...presentProgressCardContent(row.markdown ?? undefined, steps, checklist),
  };
}

function readStoredSteps(value: string): ProgressCardStep[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    throw new Error("stored progress-card steps are not an array");
  }
  return parsed.map((entry, index) => {
    const record = asOptionalObjectRecord(entry);
    if (!record) {
      throw new Error(`stored progress-card step ${index} is invalid`);
    }
    const { step, status } = record;
    if (
      typeof step !== "string" ||
      (status !== "pending" && status !== "in_progress" && status !== "completed")
    ) {
      throw new Error(`stored progress-card step ${index} is invalid`);
    }
    return { step, status };
  });
}

export function readSessionProgressCard(
  db: EngineConnection,
  sessionKey: string,
): ProgressCard | null {
  if (!tableExists(db, "session_progress_cards")) {
    return null;
  }
  const row = selectProgressCard(db, sessionKey);
  return row ? rowToProgressCard(row) : null;
}

/** Retain revision tombstones, but keep never-used lazy storage dormant during reset. */
export function clearSessionProgressCardForReset(
  db: EngineConnection,
  sessionKey: string,
): boolean {
  if (!tableExists(db, "session_progress_cards")) {
    return false;
  }
  return db.isTransaction
    ? clearProgressCardInTransaction(db, sessionKey)
    : runSqliteImmediateTransactionSync(db, () => clearProgressCardInTransaction(db, sessionKey), {
        operationLabel: "progress-card.reset",
      });
}

export function writeSessionProgressCard(
  db: EngineConnection,
  sessionKey: string,
  input: ProgressCardWrite,
): { card: ProgressCard | null; changed?: boolean } | { cleared: true } {
  return writePreparedSessionProgressCard(db, sessionKey, prepareSessionProgressCardWrite(input));
}

export function prepareSessionProgressCardWrite(input: ProgressCardWrite) {
  const { markdown, steps } = normalizeProgressCardWrite(input);
  return {
    markdown,
    steps,
    stepsJson: steps ? JSON.stringify(steps) : null,
    expectedRevision: input.expectedRevision,
    assignmentChecklist: input.assignmentChecklist,
  };
}

/** The progress-card worker owns writes; native lifecycle reset uses the separate clearer. */
export function writePreparedSessionProgressCard(
  db: EngineConnection,
  sessionKey: string,
  input: ReturnType<typeof prepareSessionProgressCardWrite>,
): { card: ProgressCard | null; changed?: boolean } | { cleared: true } {
  const write = (): { card: ProgressCard | null; changed?: boolean } | { cleared: true } => {
    ensureOpenClawAgentProgressCardSchemaInTransaction(db);
    const kysely = getNodeSqliteKysely<ProgressCardDatabase>(db);
    if (input.assignmentChecklist) {
      const source = input.assignmentChecklist;
      const target = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("session_nodes")
          .select("current_session_id")
          .where("session_key", "=", sessionKey),
      );
      if (target?.current_session_id !== source.sessionId) {
        return { card: null, changed: false };
      }
      ensureAssignmentChecklistTable(db);
      const prior = executeSqliteQueryTakeFirstSync(
        db,
        kysely.selectFrom(CHECKLIST).selectAll().where("session_key", "=", sessionKey),
      );
      const json = JSON.stringify(source.steps);
      const signature = assignmentChecklistSignature(json);
      if (
        (!prior && !source.steps.length) ||
        (prior?.session_id === source.sessionId &&
          (prior.steps_hash === signature || prior.source_updated_at > source.updatedAt))
      ) {
        return { card: readSessionProgressCard(db, sessionKey), changed: false };
      }
      return withSqliteDatabaseWriteScope(db, [], () => {
        const now = Date.now();
        const row = executeSqliteQueryTakeFirstSync(
          db,
          kysely
            .insertInto("session_progress_cards")
            .values({ session_key: sessionKey, revision: 1, created_at: now, updated_at: now })
            .onConflict((c) =>
              c.column("session_key").doUpdateSet((eb) => ({
                updated_at: now,
                revision: eb("session_progress_cards.revision", "+", 1),
              })),
            )
            .returningAll(),
        );
        const content = {
          session_id: source.sessionId,
          steps_json: json,
          steps_hash: signature,
          dismissed: 0,
          source_updated_at: source.updatedAt,
        };
        executeSqliteQueryTakeFirstSync(
          db,
          kysely
            .insertInto(CHECKLIST)
            .values({ session_key: sessionKey, ...content })
            .onConflict((c) => c.column("session_key").doUpdateSet(content)),
        );
        return { card: rowToProgressCard({ ...row!, assignment_steps: json }) };
      });
    }
    const { markdown, steps, stepsJson } = input;
    if (!markdown && !steps) {
      if (
        !clearProgressCardInTransaction(db, sessionKey, input.expectedRevision) &&
        input.expectedRevision !== undefined
      ) {
        return { card: readSessionProgressCard(db, sessionKey) };
      }
      return { cleared: true };
    }
    const now = Date.now();
    const written = withSqliteDatabaseWriteScope(db, [], () =>
      executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .insertInto("session_progress_cards")
          .values({
            session_key: sessionKey,
            markdown: markdown ?? null,
            steps_json: stepsJson,
            revision: 1,
            created_at: now,
            updated_at: now,
          })
          .onConflict((conflict) =>
            conflict.column("session_key").doUpdateSet((eb) => ({
              markdown: markdown ?? null,
              steps_json: stepsJson,
              revision: eb("session_progress_cards.revision", "+", 1),
              updated_at: now,
            })),
          )
          .returning(["revision", "created_at"]),
      ),
    );
    const projected = tableExists(db, CHECKLIST)
      ? executeSqliteQueryTakeFirstSync(
          db,
          kysely
            .selectFrom(CHECKLIST)
            .select("steps_json")
            .where("session_key", "=", sessionKey)
            .where("dismissed", "=", 0),
        )
      : undefined;
    return {
      card: {
        sessionKey,
        revision: written!.revision,
        updatedAt: now,
        ...presentProgressCardContent(
          markdown,
          steps,
          projected?.steps_json ? readStoredSteps(projected.steps_json) : undefined,
        ),
      },
    };
  };
  return db.isTransaction
    ? write()
    : runSqliteImmediateTransactionSync(db, write, {
        operationLabel: "progress-card.write",
      });
}
