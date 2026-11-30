import { AsyncLocalStorage } from "node:async_hooks";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Value } from "typebox/value";
import {
  SessionTaskInputSchema,
  type SessionTaskInput,
} from "../../../../packages/gateway-protocol/src/schema/session-task.js";
import { applySessionEntryOperation } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import {
  HOST_SESSION_TASK_RUN_ID,
  type StoredSessionTask,
} from "../../../config/sessions/session-task.js";
import { stripInvisibleUnicode } from "../../../infra/unicode-visibility.js";
import { isPluginSessionEventSource } from "../../../sessions/input-provenance.js";
import { emitSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import type { RuntimeContextFragment } from "../../internal-runtime-context.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import type { ToolOutcomeObservation } from "../../tool-outcome-observation.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./internal-params.js";

export const SESSION_TASK_WAKE_TEXT =
  "Workboard noticed that this active task has paused. Check the current task and continue only the work already authorized. If you cannot advance it, record who needs to act next.";

export const SESSION_TASK_CHECK_TEXT =
  "Complete the Workboard task record for the turn that just finished. Use progress_card with only a task object (state and line). Record what is true and who moves next. Do not repeat work, send another answer, or use any other tool.";

const TASK_INSTRUCTION =
  "For substantive work, before you finish this turn call progress_card with a task object only. " +
  "Set state to active, waiting (the user moves next), parked (paused or an external dependency), done (ready for the user), or dropped. " +
  "Keep line to one sentence naming the task, what is true now, and who moves next. Carry forward the same task for this session. " +
  "Use suggest_task, when available, to propose a separate session for unrelated work. " +
  "For a greeting or a quick answer with no open task, skip the task update.";

type TaskTurn = {
  taskLineOnly?: true;
  sessionKey?: string;
  agentId?: string;
  save?: (task: SessionTaskInput) => Promise<StoredSessionTask>;
};

const taskTurn = new AsyncLocalStorage<TaskTurn>();

export function parseSessionTaskInput(input: unknown): SessionTaskInput {
  if (!Value.Check(SessionTaskInputSchema, input)) {
    throw new Error("task requires a valid state and a line of 1–240 characters");
  }
  const line = stripInvisibleUnicode(input.line).trim();
  if (!line || /[\r\n\p{Zl}\p{Zp}]/u.test(line)) {
    throw new Error("task.line must be a single nonempty line");
  }
  return { state: input.state, line };
}

export function isTaskLineOnly() {
  return taskTurn.getStore()?.taskLineOnly === true;
}

export function withTaskLineOnly<T>(run: () => T): T {
  return taskTurn.run({ ...taskTurn.getStore(), taskLineOnly: true }, run);
}

export function isWorkboardTaskWake(
  provenance: RunEmbeddedAgentParamsWithSessionFile["inputProvenance"],
) {
  return provenance?.kind === "internal_system" && provenance.sourceTool === "workboard_task";
}

export function saveCurrentSessionTask(
  sessionKey: string,
  task: SessionTaskInput,
  agentId?: string,
) {
  const turn = taskTurn.getStore();
  if (!turn?.save || turn.sessionKey !== sessionKey || (agentId && turn.agentId !== agentId)) {
    throw new Error("Task updates require the current admitted working turn");
  }
  return turn.save(task);
}

export async function prepareSessionTaskTurn(input: {
  params: RunEmbeddedAgentParamsWithSessionFile;
  target: () => AgentRunSessionTarget | undefined;
  assertCurrent: SessionSourceAssertion;
}) {
  const { params, assertCurrent } = input;
  const wake = isWorkboardTaskWake(params.inputProvenance);
  // Worker replies and plugin wakes advance a task the session already carries.
  const followUp =
    params.inputProvenance?.kind === "inter_session" ||
    (params.inputProvenance?.kind === "internal_system" &&
      isPluginSessionEventSource(params.inputProvenance.sourceTool));
  const interactive =
    params.trigger === "user" ||
    params.trigger === "manual" ||
    params.currentInboundEventKind === "user_request" ||
    params.inputProvenance?.kind === "external_user";
  const target = input.target();
  if (
    !target?.sessionKey ||
    !target.agentId ||
    !target.storePath ||
    params.sessionPersistence === "detached" ||
    params.modelRun ||
    params.promptMode === "none" ||
    params.spawnedBy ||
    params.trigger === "cron" ||
    params.trigger === "memory" ||
    (!wake &&
      !followUp &&
      (!interactive ||
        params.inputProvenance?.kind === "internal_system" ||
        params.inputProvenance?.kind === "inter_session"))
  ) {
    return undefined;
  }
  const { sessionKey } = target;
  const previousTask = (
    await readSessionEntryReadOnlyInWorker({ ...target, sessionKey }, assertCurrent)
  )?.task;
  if (followUp && (!previousTask || previousTask.state === "dropped")) {
    return undefined;
  }
  let workCount = 0;
  let lastLine =
    previousTask?.runId === params.runId ? { workCount, task: previousTask } : undefined;
  const hasOpenTask =
    previousTask?.state === "active" ||
    previousTask?.state === "waiting" ||
    previousTask?.state === "parked";
  let correction = false;
  const save = async (task: SessionTaskInput, inferred?: true, assertAttempt?: () => void) => {
    const assertCommit = composeSessionSourceAssertion([assertCurrent, assertAttempt]);
    assertCommit();
    const workCountAtCall = workCount;
    const bound = input.target();
    if (
      !bound?.sessionId ||
      bound.sessionKey !== sessionKey ||
      bound.storePath !== target.storePath
    ) {
      throw new Error("Session changed before the task line could be saved");
    }
    const result = await applySessionEntryOperation(
      { ...bound, sessionKey },
      {
        kind: "session-task",
        expected: {
          sessionId: bound.sessionId,
          ...(bound.expectedLifecycleRevision
            ? { lifecycleRevision: bound.expectedLifecycleRevision }
            : {}),
        },
        change: {
          kind: "line",
          task,
          runId: params.runId,
          now: Date.now(),
          inferred,
          staleRevision: inferred ? lastLine?.task.revision : undefined,
          wake,
        },
      },
      {
        signal: params.abortSignal,
        workerGuard: { source: assertCommit },
        preserveActivity: true,
        onCommitted: () =>
          emitSessionLifecycleEvent({
            agentId: bound.agentId,
            sessionKey,
            reason: "task",
            scope: "session-entry",
          }),
      },
    );
    if (result?.task?.runId !== params.runId) {
      throw new Error("Session changed before the task line could be saved");
    }
    lastLine = { workCount: workCountAtCall, task: result.task };
    return result.task;
  };
  return {
    context: [
      { kind: "runtime-instruction", text: TASK_INSTRUCTION },
      ...(previousTask
        ? [
            {
              kind: "conversation-data" as const,
              text: `Previous session task (${previousTask.state}): ${previousTask.line}`,
            },
          ]
        : []),
    ] satisfies RuntimeContextFragment[],
    run: async <T>(fn: () => Promise<T>) => {
      let active = true;
      try {
        return await taskTurn.run(
          {
            sessionKey,
            agentId: target.agentId,
            taskLineOnly: isTaskLineOnly() ? true : undefined,
            save: (task) =>
              save(task, undefined, () => {
                if (!active) {
                  throw new Error("Task update outlived its model attempt");
                }
              }),
          },
          fn,
        );
      } finally {
        active = false;
      }
    },
    observeTool: (observation: ToolOutcomeObservation) => {
      if (
        !observation.presentationOnly &&
        !observation.codeModeControl &&
        !observation.statusOnly &&
        !["progress_card", "session_status", "get_current_time", "tool_search"].includes(
          observation.toolName,
        )
      ) {
        workCount++;
      }
    },
    needsLine: () => lastLine?.workCount !== workCount && (workCount > 0 || wake || hasOpenTask),
    recordedByHost: async () => {
      const current = (
        await readSessionEntryReadOnlyInWorker({ ...target, sessionKey }, assertCurrent)
      )?.task;
      return (
        current?.runId === HOST_SESSION_TASK_RUN_ID &&
        current.revision > (lastLine?.task.revision ?? previousTask?.revision ?? 0)
      );
    },
    requestCorrection: () => {
      if (correction) {
        return false;
      }
      correction = true;
      return true;
    },
    infer: () =>
      save(
        {
          state:
            previousTask?.state === "waiting" || previousTask?.state === "parked"
              ? previousTask.state
              : "active",
          line:
            previousTask && ["active", "waiting", "parked"].includes(previousTask.state)
              ? `${truncateUtf16Safe(previousTask.line, 181)} · Latest turn supplied no update; review chat.`
              : "The agent finished a working turn without a task line. Review the session to establish the next step.",
        },
        true,
      ),
  };
}
