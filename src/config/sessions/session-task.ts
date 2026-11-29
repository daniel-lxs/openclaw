import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import type {
  SessionTask,
  SessionTaskInput,
} from "../../../packages/gateway-protocol/src/schema/session-task.js";

export const HOST_SESSION_TASK_RUN_ID = "host:session-task";

export type StoredSessionTask = SessionTask & {
  runId: string;
  wakeRevision?: number;
  /** Temporary annotation on the displayed line. The authored line stays intact. */
  displayNote?: string;
};

export type SessionTaskChange =
  | {
      kind: "line";
      task: SessionTaskInput;
      runId: string;
      now: number;
      inferred?: true;
      staleRevision?: number;
      wake?: boolean;
    }
  | { kind: "display-note"; note: string | null }
  | { kind: "seen"; revision: number }
  | { kind: "wake"; revision: number; idleBefore: number };

export function projectSessionTask(
  current: StoredSessionTask | undefined,
  change: SessionTaskChange,
): StoredSessionTask | undefined {
  if (change.kind === "line") {
    if (
      change.inferred &&
      current?.runId === change.runId &&
      current.revision !== change.staleRevision
    ) {
      return undefined;
    }
    const revision = (current?.revision ?? 0) + 1;
    return {
      ...change.task,
      revision,
      updatedAt: change.now,
      runId: change.runId,
      ...(change.inferred ? { inferred: true } : {}),
      ...(change.wake ? { wakeRevision: revision } : {}),
    };
  }
  if (change.kind === "display-note") {
    if (
      !current ||
      (current.state !== "active" && current.state !== "parked") ||
      current.displayNote === (change.note ?? undefined)
    ) {
      return undefined;
    }
    const { displayNote: _previous, ...task } = current;
    return change.note ? { ...task, displayNote: change.note } : task;
  }
  if (current?.revision !== change.revision) {
    return undefined;
  }
  if (change.kind === "seen" && current.state === "done" && !current.seen) {
    return { ...current, seen: true };
  }
  if (
    change.kind === "wake" &&
    current.state === "active" &&
    current.updatedAt <= change.idleBefore &&
    current.wakeRevision !== current.revision
  ) {
    return { ...current, wakeRevision: current.revision };
  }
  return undefined;
}

export function presentSessionTask(task: StoredSessionTask): SessionTask {
  const { runId: _runId, wakeRevision: _wakeRevision, displayNote, ...visible } = task;
  if (!displayNote) {
    return visible;
  }
  const suffix = ` · ${displayNote}`;
  const room = 240 - suffix.length;
  const line =
    room > 1
      ? truncateWithMarker(visible.line, room, { marker: "…", reserve: 1, trimEnd: true }) + suffix
      : displayNote;
  return { ...visible, line };
}
