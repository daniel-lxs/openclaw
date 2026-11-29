import type { SessionTaskInput } from "../../packages/gateway-protocol/src/schema/session-task.js";
import { parseSessionTaskInput } from "../agents/embedded-agent-runner/run/session-task-turn.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { HOST_SESSION_TASK_RUN_ID } from "../config/sessions/session-task.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

export async function recordSessionTaskForHost(
  params: { agentId: string; sessionKey: string; sessionId: string; task: SessionTaskInput },
  assertCurrent: () => void,
): Promise<boolean> {
  const { agentId, sessionKey, sessionId } = params;
  const task = parseSessionTaskInput(params.task);
  const storePath = resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId });
  assertCurrent();
  const entry = await applySessionEntryOperation(
    { agentId, sessionKey, storePath },
    {
      kind: "session-task",
      expected: { sessionId },
      change: { kind: "line", task, runId: HOST_SESSION_TASK_RUN_ID, now: Date.now() },
    },
    {
      assertCommitAllowed: assertCurrent,
      preserveActivity: true,
      onCommitted: () =>
        emitSessionLifecycleEvent({ agentId, sessionKey, reason: "task", scope: "session-entry" }),
    },
  );
  return entry?.sessionId === sessionId && entry.task?.runId === HOST_SESSION_TASK_RUN_ID;
}
