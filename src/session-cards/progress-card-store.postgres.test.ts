import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { createPostgresEngineTestFixture } from "../infra/database-engine/engine-store.test-support.js";
import { agentEngineSchema } from "../state/openclaw-agent-db-engine.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { readSessionProgressCard, writeSessionProgressCard } from "./progress-card-store.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const configured: unknown = getEnvironmentData("openclaw.test.workboard.connection");

it.skipIf(typeof configured !== "string")(
  "adds assignment progress to an existing sealed PostgreSQL agent on first use",
  () => {
    if (typeof configured !== "string") {
      throw new Error("PostgreSQL fixture unavailable");
    }
    withEngineStoreAdmission(() => {
      const sessionKey = "agent:main:coord";
      const sessionId = "coordinator";
      const table = "session_progress_assignment_checklists";
      const previous = { ...agentEngineSchema, postgresFragments: [] };
      const directory = tempDirs.make("progress-pg-");
      // Worker fixtures need an existing physical anchor for retained catalog facts.
      writeFileSync(path.join(directory, "anchor.sqlite"), "", { mode: 0o600, flag: "wx" });
      using fixture = createPostgresEngineTestFixture({
        directory,
        connection: configured,
        schemaPrefix: "progress_" + randomUUID().replaceAll("-", "").slice(0, 8),
        schema: previous,
      });
      const old = fixture.open();
      old
        .prepare(
          "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(sessionKey, sessionId, JSON.stringify({ sessionId }), 1);
      writeSessionProgressCard(old, sessionKey, { markdown: "Keep the handoff" });
      expect(old.query("SELECT markdown FROM session_progress_cards").rows).toEqual([
        { markdown: "Keep the handoff" },
      ]);
      expect(tableExists(old, table)).toBe(false);
      fixture.invalidate();
      const current = fixture.open(agentEngineSchema);
      expect(current.schema).toBe(old.schema);
      old.close();
      expect(current.query("SELECT markdown FROM session_progress_cards").rows).toEqual([
        { markdown: "Keep the handoff" },
      ]);
      expect(tableExists(current, "session_progress_cards")).toBe(true);
      expect(readSessionProgressCard(current, sessionKey)?.markdown).toBe("Keep the handoff");
      expect(tableExists(current, table)).toBe(false);
      const steps = [{ step: "Build", status: "in_progress" as const }];
      writeSessionProgressCard(current, sessionKey, {
        assignmentChecklist: { sessionId, steps, updatedAt: 2 },
      });
      expect(readSessionProgressCard(current, sessionKey)).toMatchObject({
        markdown: "Keep the handoff",
        steps,
      });
      fixture.invalidate();
      const reopened = fixture.open(agentEngineSchema);
      current.close();
      expect(readSessionProgressCard(reopened, sessionKey)).toMatchObject({
        markdown: "Keep the handoff",
        steps,
      });
      reopened.exec(
        "ALTER TABLE session_progress_assignment_checklists ADD COLUMN unexpected integer",
      );
      fixture.invalidate();
      expect(() => fixture.open(agentEngineSchema)).toThrow(/schema drift/);
    });
  },
  120_000,
);
