import { randomUUID } from "node:crypto";
import type {
  WorkboardCard,
  WorkboardExecution,
  WorkboardRunAttempt,
} from "@openclaw/workboard-contract";
import { cardSessionKey } from "./store-card-helpers.js";
import { MAX_CARD_ATTEMPTS } from "./store-constants.js";
import type { WorkboardCardPatch } from "./store-inputs.js";

export type AssignmentRunObservation = {
  sessionKey: string;
  runId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "stopped";
  at: number;
  startedAt?: number;
};

export function assignmentLifecycleObservation(
  runId: string,
  sessionKey: string,
  data: Record<string, unknown>,
  ts: number,
): AssignmentRunObservation | undefined {
  if (data.phase === "start") {
    return { runId, sessionKey, status: "running", at: ts };
  }
  if (data.executionSettled !== true || (data.phase !== "end" && data.phase !== "error")) {
    return undefined;
  }
  return {
    runId,
    sessionKey,
    at: typeof data.endedAt === "number" ? data.endedAt : ts,
    startedAt: typeof data.startedAt === "number" ? data.startedAt : undefined,
    status: data.aborted === true ? "stopped" : data.phase === "error" ? "failed" : "succeeded",
  };
}

function executionForAttempt(
  card: WorkboardCard,
  attempt: WorkboardRunAttempt,
  status: WorkboardExecution["status"],
  at: number,
): WorkboardExecution {
  return {
    id: attempt.id,
    kind: "agent-session",
    mode: card.execution?.mode ?? "autonomous",
    sessionKey: attempt.sessionKey,
    runId: attempt.runId,
    startedAt: attempt.startedAt,
    updatedAt: at,
    status,
    ...(card.execution?.engine ? { engine: card.execution.engine } : {}),
    ...(card.execution?.model ? { model: card.execution.model } : {}),
  };
}

/** A worker can start on a closed deliverable before the coordinator explicitly reopens it. */
export function reopenedAssignmentExecution(
  previous: WorkboardCard,
  card: WorkboardCard,
): WorkboardExecution | undefined {
  if (
    (previous.status !== "done" && previous.status !== "blocked") ||
    card.status === "done" ||
    card.status === "blocked" ||
    card.metadata?.archivedAt
  ) {
    return undefined;
  }
  const workerKey = card.metadata?.automation?.assignment?.workerSessionKey;
  if (!workerKey || cardSessionKey(card) !== workerKey) {
    return undefined;
  }
  let current: WorkboardRunAttempt | undefined;
  for (const run of card.metadata?.attempts ?? []) {
    if (
      run.status === "running" &&
      run.sessionKey === workerKey &&
      run.runId &&
      (!current || run.startedAt >= current.startedAt)
    ) {
      current = run;
    }
  }
  if (
    !current ||
    (card.runId === current.runId &&
      card.execution?.runId === current.runId &&
      card.execution?.status === "running")
  ) {
    return undefined;
  }
  return executionForAttempt(card, current, "running", current.startedAt);
}

/** Apply one host observation to the exact physical run. Card closure is a separate fact. */
export function assignmentRunPatch(
  card: WorkboardCard,
  observation: AssignmentRunObservation,
): WorkboardCardPatch | undefined {
  const { runId, sessionKey, status, at } = observation;
  const attempts = [...(card.metadata?.attempts ?? [])];
  const index = attempts.findIndex(
    (attempt) => attempt.sessionKey === sessionKey && attempt.runId === runId,
  );
  const old = attempts[index];
  if (
    card.metadata?.archivedAt ||
    card.metadata?.automation?.assignment?.workerSessionKey !== sessionKey ||
    cardSessionKey(card) !== sessionKey
  ) {
    return undefined;
  }
  if (status === "queued" && old) {
    if (
      card.events?.some(
        (event) =>
          event.kind === "attempt_accepted" &&
          event.runId === runId &&
          event.sessionKey === sessionKey,
      )
    ) {
      return undefined;
    }
    // A late admission observation adds the receipt without regressing the current run.
    return {};
  }
  if (old && (old.status === status || (old.status !== "queued" && old.status !== "running"))) {
    return undefined;
  }
  const terminal = status !== "queued" && status !== "running";
  const startedAt = old?.status === "running" ? old.startedAt : (observation.startedAt ?? at);
  const attempt: WorkboardRunAttempt = {
    id: old?.id ?? randomUUID(),
    sessionKey,
    runId,
    startedAt,
    status,
    ...(terminal ? { endedAt: at } : {}),
  };
  if (index < 0) {
    attempts.push(attempt);
  } else {
    attempts[index] = attempt;
  }
  const metadata = { attempts: attempts.slice(-MAX_CARD_ATTEMPTS) };
  // Acceptance alone does not make a writer. A delayed settlement must not
  // move the card away from a later run already active in the same session.
  const prior = card.execution;
  const manualBlock =
    card.status === "blocked" && card.metadata?.lifecycleStatusSourceUpdatedAt === undefined;
  if (
    status === "queued" ||
    (prior?.runId !== undefined && prior.runId !== runId && prior.startedAt > startedAt) ||
    ((card.status === "done" || manualBlock) && card.runId !== runId)
  ) {
    return { metadata };
  }
  const execution = executionForAttempt(
    card,
    attempt,
    (
      {
        running: "running",
        succeeded: card.status === "done" ? "done" : "review",
        failed: "blocked",
        stopped: "idle",
      } as const
    )[status],
    at,
  );
  const target = status === "running" ? "running" : status === "succeeded" ? "review" : "blocked";
  // Keep explicit deliverable decisions. A fresh run can resume an automatic
  // lifecycle block or review of the preceding run.
  const changeStatus = card.status !== "done" && !manualBlock && card.status !== target;
  // A manual block of this execution already charged the retry budget.
  const chargeFailure =
    status === "failed" && card.status !== "done" && !(manualBlock && card.runId === runId);
  const counters = chargeFailure
    ? { failureCount: (card.metadata?.failureCount ?? 0) + 1 }
    : status === "succeeded" && !manualBlock
      ? { failureCount: 0 }
      : {};
  return {
    sessionKey,
    runId,
    execution,
    ...(changeStatus ? { status: target } : {}),
    metadata: {
      ...metadata,
      ...counters,
      ...(changeStatus ? { lifecycleStatusSourceUpdatedAt: at } : {}),
    },
  };
}

/** Native stop returned only after the entire old session and its queue settled. */
export function stopAssignmentAttempts(card: WorkboardCard, sessionKey: string, at: number) {
  const attempts = card.metadata?.attempts;
  const isPending = (attempt: WorkboardRunAttempt) =>
    attempt.sessionKey === sessionKey &&
    (attempt.status === "queued" || attempt.status === "running");
  if (!attempts?.some(isPending)) {
    return undefined;
  }
  const retired = [...attempts];
  for (const [index, attempt] of retired.entries()) {
    if (isPending(attempt)) {
      retired[index] = { ...attempt, status: "stopped", endedAt: at };
    }
  }
  return retired;
}
