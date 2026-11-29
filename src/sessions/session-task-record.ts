import type { SessionTaskInput } from "../../packages/gateway-protocol/src/schema/session-task.js";
import { parseSessionTaskInput } from "../agents/embedded-agent-runner/run/session-task-turn.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  HOST_SESSION_TASK_RUN_ID,
  type SessionTaskChange,
} from "../config/sessions/session-task.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

export type HostSessionTaskRecord = { agentId: string; sessionKey: string; sessionId: string } & (
  | { task: SessionTaskInput }
  | { displayNote: string | null }
);

export async function recordSessionTaskForHost(
  params: HostSessionTaskRecord,
  assertCurrent: () => void,
): Promise<boolean> {
  const { agentId, sessionKey, sessionId } = params;
  const change: SessionTaskChange =
    "task" in params
      ? {
          kind: "line",
          task: parseSessionTaskInput(params.task),
          runId: HOST_SESSION_TASK_RUN_ID,
          now: Date.now(),
        }
      : {
          kind: "display-note",
          note:
            params.displayNote === null
              ? null
              : parseSessionTaskInput({ state: "active", line: params.displayNote }).line,
        };
  const storePath = resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId });
  assertCurrent();
  const entry = await applySessionEntryOperation(
    { agentId, sessionKey, storePath },
    {
      kind: "session-task",
      expected: { sessionId },
      change,
    },
    {
      assertCommitAllowed: assertCurrent,
      preserveActivity: true,
      onCommitted: () =>
        emitSessionLifecycleEvent({ agentId, sessionKey, reason: "task", scope: "session-entry" }),
    },
  );
  return (
    entry?.sessionId === sessionId &&
    (change.kind === "display-note"
      ? entry.task?.displayNote === (change.note ?? undefined)
      : entry.task?.runId === HOST_SESSION_TASK_RUN_ID)
  );
}
