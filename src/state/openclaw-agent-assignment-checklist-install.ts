import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import {
  publishSqliteDatabaseSchemaChange,
  invalidateLocalSqliteSchemaAdmissions,
} from "../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import {
  ASSIGNMENT_CHECKLIST_TABLE,
  assignmentChecklistSqlite,
} from "./openclaw-agent-assignment-checklist-fragment.js";
import { ensureAgentAssignmentChecklistPostgres } from "./openclaw-agent-db-engine.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
/** Install optional assignment data only through its store's current writer transaction. */
export function ensureAssignmentChecklistTable(db: EngineConnection): void {
  if (!db.isTransaction) {
    throw new Error("Assignment checklist installation requires an active transaction");
  }
  if (isPostgresSqlConnection(db)) {
    ensureAgentAssignmentChecklistPostgres(db);
    return;
  }
  if (!tableExists(db, ASSIGNMENT_CHECKLIST_TABLE)) {
    db.exec(assignmentChecklistSqlite); // sqlite-allow-raw -- Canonical first-use table definition.
    invalidateLocalSqliteSchemaAdmissions(db);
    stageSqliteTransactionState(db, {
      commit: () => publishSqliteDatabaseSchemaChange(db),
      invalidate: () => publishSqliteDatabaseSchemaChange(db),
    });
  }
}
