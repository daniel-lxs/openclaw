import type { PostgresSchemaFragment } from "../infra/database-engine/contract.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { agentPostgresRuntime } from "./postgres-schema.generated/agent-runtime.js";

export const ASSIGNMENT_CHECKLIST_TABLE = "session_progress_assignment_checklists";
export const assignmentChecklistSqlite = extractSqliteTableSchema(
  OPENCLAW_AGENT_SCHEMA_SQL,
  ASSIGNMENT_CHECKLIST_TABLE,
);

// The canonical generator separates tables from their foreign keys for bulk ports.
// Consume each generated statement and its separating blank line. An inactive fragment
// must preserve the previously installed eager DDL hash, including whitespace.
const statements =
  /^(?:CREATE TABLE "session_progress_assignment_checklists" \([\s\S]*?^\);|ALTER TABLE "session_progress_assignment_checklists" [^\n]+;)\n{0,2}/gmu;
let checklistDdl: string[] | undefined;
function getChecklistDdl(): string[] {
  return (checklistDdl ??= agentPostgresRuntime.sql.match(statements) ?? []);
}
export const assignmentChecklistPostgres: PostgresSchemaFragment = {
  id: ASSIGNMENT_CHECKLIST_TABLE,
  tables: [ASSIGNMENT_CHECKLIST_TABLE],
  activation: "first-use",
  dependencies: [],
  get sql() {
    return getChecklistDdl().join("\n");
  },
};
export function assignmentChecklistPortData() {
  const ddl = getChecklistDdl();
  return {
    preData: ddl.filter((sql) => sql.startsWith("CREATE TABLE")).join("\n"),
    postData: ddl.filter((sql) => sql.startsWith("ALTER TABLE")).join("\n"),
  };
}
export function withoutAssignmentChecklistPostgres(sql: string): string {
  return sql.replace(statements, "");
}
