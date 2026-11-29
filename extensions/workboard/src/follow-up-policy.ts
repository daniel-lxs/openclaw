import type { WorkboardCard, WorkboardFollow } from "@openclaw/workboard-contract";

/** Grace for a reply still in flight once the worker has finished or the card has closed. */
const SETTLED_GRACE_MS = 60_000;

export function decideWorkboardFollow(input: {
  follow: WorkboardFollow;
  closedAt?: number;
  resultRevision?: string;
  workerFinished?: boolean;
  now: number;
  followerActivityAt: number;
  worker?: { active: boolean; activityAt: number };
  /** Since when a running worker has completed no tool or model call. */
  quietSince?: number;
  /** The person marked the waiting session's finished task as seen. */
  seen?: boolean;
}): {
  wake?: { key: string; reason: "deadline" | "quiet" | "unheard" | "never-started" };
  settled?: true;
} {
  const { follow, closedAt, now, worker, quietSince } = input;
  const woke = follow.woke ?? [];
  // A wake now would rewrite the task line and put seen work back in front of them.
  if (input.seen) {
    return { settled: true };
  }
  if (closedAt === undefined && now >= follow.deadlineAt && !woke.includes("deadline")) {
    return { wake: { key: "deadline", reason: "deadline" } };
  }
  if ((!input.workerFinished && worker?.active) || (follow.watch && !follow.watch.firedAt)) {
    // Once per handoff: a slow build must not cost a wake for every long step.
    return closedAt === undefined &&
      quietSince !== undefined &&
      now - quietSince >= follow.silenceMinutes * 60_000 &&
      !woke.some((entry) => entry.startsWith("quiet:"))
      ? { wake: { key: `quiet:${quietSince}`, reason: "quiet" } }
      : {};
  }
  const workerAt = worker?.activityAt ?? 0;
  const started = workerAt > follow.startedAt;
  // A turn in the waiting session after the worker's last activity has seen the result.
  if (closedAt === undefined && started && input.followerActivityAt >= workerAt) {
    return {};
  }
  const key = input.resultRevision ? `result:${input.resultRevision}` : `unheard:${workerAt}`;
  if (
    woke.includes(key) ||
    (input.resultRevision &&
      follow.result?.revision === input.resultRevision &&
      follow.result.recovery === "deferred")
  ) {
    return {};
  }
  if (input.workerFinished && closedAt !== undefined) {
    return { wake: { key, reason: "unheard" } };
  }
  const grace =
    closedAt !== undefined || follow.watch?.firedAt
      ? SETTLED_GRACE_MS
      : follow.silenceMinutes * 60_000;
  return now - Math.max(workerAt, follow.startedAt, closedAt ?? 0) >= grace
    ? { wake: { key, reason: started ? "unheard" : "never-started" } }
    : {};
}

export function oneLine(value: string, max: number) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const clause = (value: string, max: number) => oneLine(value, max).replace(/[.!]+$/, "");

export function taskLine(card: WorkboardCard, follow: WorkboardFollow, stillOpen: number) {
  const title = `"${oneLine(card.title, 60)}"`;
  const others = stillOpen === 1 ? "1 other assignment" : `${stillOpen} other assignments`;
  const message = card.metadata?.notifications?.findLast(
    (event) => event.kind === (card.status === "done" ? "completed" : "failed"),
  )?.message;
  // The store fills in its own sentence when nobody gave a result or reason.
  const outcome = [
    "Workboard card completed.",
    "Workboard card blocked.",
    `Workboard card moved to ${card.status}.`,
  ].includes(message ?? "")
    ? undefined
    : message;
  if (card.status === "blocked") {
    return {
      state: "waiting" as const,
      line: oneLine(
        `${title} is blocked${outcome ? `: ${clause(outcome, 120)}` : ""}. You move next.`,
        240,
      ),
    };
  }
  if (card.status === "done") {
    const detail = card.metadata?.automation?.summary ?? outcome;
    const result = `${title} is done${detail ? `: ${clause(detail, 110)}` : ""}.`;
    return stillOpen
      ? {
          state: "parked" as const,
          line: oneLine(`${result} Still waiting on ${others}.`, 240),
        }
      : {
          state: "done" as const,
          line: oneLine(`${result} Ready for you.`, 240),
        };
  }
  const worker = follow.workerSessionKey.split(":")[1] ?? "worker";
  return {
    state: "parked" as const,
    line: oneLine(
      `${title} is with ${worker}${stillOpen ? `, alongside ${others}` : ""}. The worker moves next.`,
      240,
    ),
  };
}
