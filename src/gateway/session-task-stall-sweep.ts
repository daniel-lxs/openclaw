import { getActiveNativeAttempt } from "../agents/embedded-agent-runner/run-state.js";
import { SESSION_TASK_WAKE_TEXT } from "../agents/embedded-agent-runner/run/session-task-turn.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isGatewayWorkAdmissionClosed } from "../process/gateway-work-admission.js";
import {
  hasSessionControllerQueuedWork,
  isSessionControllerWorkActive,
} from "../sessions/session-controller.lifecycle.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";

const STALL_MS = 5 * 60_000;
const MAX_WAKES_PER_SWEEP = 4;

export function isSessionTaskWakeEnabled(config: OpenClawConfig): boolean {
  const { plugins } = config;
  return (
    plugins?.enabled !== false &&
    plugins?.entries?.workboard?.enabled === true &&
    !plugins.deny?.includes("workboard") &&
    (!plugins.allow?.length || plugins.allow.includes("workboard"))
  );
}

export async function sweepStalledSessionTasks(input: {
  getConfig: () => OpenClawConfig;
  resolveContext: GatewayContextResolver;
  now: number;
  signal: AbortSignal;
  onError: (message: string) => void;
}) {
  const config = input.getConfig();
  const projection = getSessionRowProjection(input.resolveContext());
  if (!projection || !isSessionTaskWakeEnabled(config) || isGatewayWorkAdmissionClosed()) {
    return;
  }
  const assertCurrent = () => {
    input.signal.throwIfAborted();
    if (input.getConfig() !== config || isGatewayWorkAdmissionClosed()) {
      throw new Error("Workboard wake lost its Gateway configuration or lifetime");
    }
  };
  await projection.ensureMaterialized();
  assertCurrent();
  const wakes: Promise<unknown>[] = [];
  for (const { entry, key: sessionKey, agentId, storeTarget } of projection.selectEntries()) {
    const task = entry?.task;
    if (
      !entry ||
      !task ||
      task.state !== "active" ||
      task.wakeRevision === task.revision ||
      entry.archivedAt ||
      entry.incognito ||
      entry.visibility === "draft" ||
      input.now - Math.max(task.updatedAt, entry.updatedAt) < STALL_MS
    ) {
      continue;
    }
    const { sessionId, lifecycleRevision } = entry;
    const { storePath } = storeTarget;
    const identities = [sessionId, sessionKey];
    const busy = () =>
      Boolean(
        getActiveNativeAttempt(sessionId) ||
        isSessionControllerWorkActive(storePath, identities, agentId) ||
        hasSessionControllerQueuedWork(storePath, identities, agentId),
      );
    if (busy()) {
      continue;
    }
    wakes.push(
      (async () => {
        const expectedTarget = await captureSessionEventTargetForHost(agentId, sessionKey, {
          assertCaptureCurrent: assertCurrent,
          serviceCaller: true,
          producerPolicy: { toolsAllow: ["progress_card"] },
        });
        assertCurrent();
        if (
          expectedTarget.sessionId !== sessionId ||
          expectedTarget.lifecycleRevision !== lifecycleRevision ||
          busy()
        ) {
          return;
        }
        const receipt = enqueueSessionEventForHost(SESSION_TASK_WAKE_TEXT, {
          agentId,
          sessionKey,
          source: "workboard_task",
          contextKey: "workboard:stall",
          expectedTarget,
          abortSignal: input.signal,
          deliver: false,
          assertCurrent,
          onAdopted: async () => {
            const current = await applySessionEntryOperation(
              { agentId, sessionKey, storePath },
              {
                kind: "session-task",
                expected: { sessionId, lifecycleRevision },
                change: { kind: "wake", revision: task.revision, idleBefore: input.now - STALL_MS },
              },
              { assertCommitAllowed: assertCurrent, signal: input.signal, preserveActivity: true },
            );
            if (
              current?.task?.wakeRevision !== task.revision ||
              current.task.revision !== task.revision
            ) {
              throw new Error("Workboard task changed before the wake was adopted");
            }
          },
        });
        const outcome = await receipt.settled;
        if (outcome.status === "failed") {
          input.onError(outcome.error ?? "Workboard wake failed");
        }
      })().catch((error: unknown) => {
        if (!input.signal.aborted) {
          input.onError(formatErrorMessage(error));
        }
      }),
    );
    if (wakes.length >= MAX_WAKES_PER_SWEEP) {
      break;
    }
  }
  await Promise.all(wakes);
}
