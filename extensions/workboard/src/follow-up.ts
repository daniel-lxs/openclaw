import { AsyncResource } from "node:async_hooks";
import path from "node:path";
import type { WorkboardCard, WorkboardFollow } from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isPathInside, root as openRoot } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isSubagentSessionKey } from "openclaw/plugin-sdk/routing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import { WorkboardAssignments, type WorkboardAssignmentInput } from "./assignments.js";
import { cardRunId, cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const SWEEP_MS = 60_000;
/** Grace for a reply still in flight once the worker has finished or the card has closed. */
const SETTLED_GRACE_MS = 60_000;
export const DEFAULT_FOLLOW_SILENCE_MINUTES = 10;
export const DEFAULT_FOLLOW_DEADLINE_MINUTES = 60;
const FACTS_BATCH = 40;
const MAX_WATCH_BYTES = 64 * 1024;
export const MAX_SESSION_KEY_LENGTH = 512;
/** A running worker this long without a tool result or model reply is noted on the task line. */
const QUIET_NOTE_MS = 3 * 60_000;
/** Wake turns carry no owner authority and only what following up needs. */
const WAKE_TOOLS = [
  "progress_card",
  "read",
  "sessions_create",
  "sessions_history",
  "sessions_list",
  "sessions_send",
  "workboard_*",
];

type SessionFact = Awaited<
  ReturnType<OpenClawPluginApi["runtime"]["gateway"]["readSessionFacts"]>
>["sessions"][number];

export type WorkboardFollowCaller = {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  /** Host directory the caller's file tools are rooted in; absent for sandboxed callers. */
  workspaceRoot?: string;
};

export type WorkboardFollowInput = {
  workerSessionKey: string;
  runId?: string;
  silenceMinutes?: number;
  deadlineMinutes?: number;
  note?: string;
};

type ClosingCard = {
  startedAt: number;
  followerKey: string;
  reported?: true;
};
type Owner = Pick<Parameters<OpenClawPluginService["start"]>[0], "logger"> & {
  pending: Map<string, Map<string, ClosingCard>>;
  assignments: WorkboardAssignments;
};

function sharedState() {
  // Prepared tool closures do not start services; they reach the active scheduler through this.
  return resolveGlobalSingleton<{
    owner?: Owner;
    waking: Set<string>;
    /** Last completed tool or model call per worker; a runtime that reports none is never quiet. */
    progress: Map<string, number>;
    /** Last time each worker was seen not running, so a new run is not counted from an old one. */
    idle: Map<string, number>;
  }>(
    Symbol.for("openclaw.workboard.followUpState"),
    () => ({ waking: new Set(), progress: new Map(), idle: new Map() }),
    (state) => {
      state.owner?.assignments.close();
      state.owner = undefined;
      state.waking.clear();
      state.progress.clear();
      state.idle.clear();
    },
  );
}

const isClosed = (card: WorkboardCard) => card.status === "done" || card.status === "blocked";

export function decideWorkboardFollow(input: {
  follow: WorkboardFollow;
  closedAt?: number;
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
  if (started && input.followerActivityAt >= workerAt) {
    return closedAt === undefined ? {} : { settled: true };
  }
  const key = `unheard:${workerAt}`;
  if (woke.includes(key)) {
    return closedAt === undefined ? {} : { settled: true };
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

function oneLine(value: string, max: number) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const clause = (value: string, max: number) => oneLine(value, max).replace(/[.!]+$/, "");

function taskLine(card: WorkboardCard, follow: WorkboardFollow, stillOpen: number) {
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

export function createWorkboardFollowUps(params: {
  store: WorkboardStore;
  runtime: () => Pick<
    OpenClawPluginApi["runtime"],
    "agent" | "config" | "system" | "gateway" | "events"
  >;
}) {
  const { store } = params;
  const state = sharedState();
  const warn = (message: string) => state.owner?.logger.warn(`workboard follow-up: ${message}`);

  const isFollowed = (card: WorkboardCard) =>
    card.metadata?.automation?.follow && !card.metadata.archivedAt;

  const patchFollow = (
    id: string,
    startedAt: number,
    patch: (follow: WorkboardFollow) => WorkboardFollow | null,
  ) =>
    store.updateFollow(id, (card) => {
      const current = card.metadata?.automation?.follow;
      return current?.startedAt === startedAt ? patch(current) : undefined;
    });

  const recordLine = async (card: WorkboardCard) => {
    const follow = card.metadata?.automation?.follow;
    if (!follow) {
      return;
    }
    const line =
      card.status === "done" ? "done" : card.status === "blocked" ? "blocked" : "handoff";
    if (follow.line === line) {
      return;
    }
    const stillOpen = (await store.list()).filter(
      (other) =>
        other.id !== card.id &&
        !other.metadata?.archivedAt &&
        other.metadata?.automation?.follow?.sessionKey === follow.sessionKey &&
        !isClosed(other),
    ).length;
    const recorded = await params.runtime().system.recordSessionTask({
      agentId: follow.agentId,
      sessionKey: follow.sessionKey,
      sessionId: follow.sessionId,
      task: taskLine(card, follow, stillOpen),
    });
    await patchFollow(card.id, follow.startedAt, (current) =>
      recorded ? { ...current, line } : null,
    );
  };

  const followerTask = async (follow: WorkboardFollow) => {
    const { agent, config } = params.runtime();
    const { agentId, sessionKey, sessionId } = follow;
    const entry = await agent.session.getSessionEntryAsync({
      agentId,
      sessionKey,
      storePath: agent.session.resolveStorePath(config.current().session?.store, { agentId }),
    });
    return entry?.sessionId === sessionId ? entry.task : undefined;
  };

  /**
   * Add or remove one note after the words already on an unfinished line. Lines that
   * wait on a person or report a finish are left alone.
   */
  const noteQuiet = async (
    follow: WorkboardFollow,
    quiet: ReadonlyArray<{ title: string; since: number }>,
  ) => {
    const task = await followerTask(follow);
    if (!task || (task.state !== "active" && task.state !== "parked")) {
      return;
    }
    const note = quiet.length
      ? `No tool result or model reply since ${new Date(Math.min(...quiet.map((entry) => entry.since))).toISOString().slice(11, 16)} UTC: ${oneLine(quiet.map((entry) => `"${oneLine(entry.title, 40)}"`).join(", "), 90)}.`
      : null;
    if (task.displayNote === (note ?? undefined)) {
      return;
    }
    await params.runtime().system.recordSessionTask({
      agentId: follow.agentId,
      sessionKey: follow.sessionKey,
      sessionId: follow.sessionId,
      displayNote: note,
    });
  };

  /** Apply a card change now; the waiting session closing its own card ends the follow-up. */
  const sync = async (cardId: string, caller?: OpenClawPluginToolContext) => {
    const card = await store.get(cardId);
    const follow = card?.metadata?.automation?.follow;
    if (!card || !follow) {
      return;
    }
    // A task line that cannot be written must not cost the wake; the next sweep retries it.
    await recordLine(card).catch((error: unknown) =>
      warn(`task line for card ${cardId}: ${formatErrorMessage(error)}`),
    );
    if (!isClosed(card)) {
      return;
    }
    if (caller?.sessionKey === follow.sessionKey) {
      await patchFollow(cardId, follow.startedAt, () => null);
      return;
    }
    if (follow.watch) {
      await patchFollow(cardId, follow.startedAt, ({ watch: _watch, ...rest }) => rest);
    }
    // A peer request already owns its reply, and a supervised child owns its announcement.
    const owner = state.owner;
    if (
      owner &&
      caller?.runId &&
      caller.sessionKey === follow.workerSessionKey &&
      caller.runId !== card.runId &&
      !isSubagentSessionKey(caller.sessionKey) &&
      !(
        caller.inputProvenance?.kind === "inter_session" &&
        caller.inputProvenance.sourceTool === "sessions_send" &&
        caller.inputProvenance.sourceSessionKey === follow.sessionKey
      )
    ) {
      const cards = owner.pending.get(caller.runId) ?? new Map<string, ClosingCard>();
      if (cards.get(cardId)?.startedAt !== follow.startedAt) {
        cards.set(cardId, { startedAt: follow.startedAt, followerKey: follow.sessionKey });
      }
      owner.pending.set(caller.runId, cards);
    }
  };

  /** Deliver one wake; record it only once its turn has completed, so a restart retries it. */
  const wake = async (params_: {
    card: WorkboardCard;
    agentId: string;
    sessionKey: string;
    text: string[];
    delivered: (follow: WorkboardFollow) => WorkboardFollow | null;
  }) => {
    const { card, agentId, sessionKey } = params_;
    const { startedAt } = card.metadata!.automation!.follow!;
    const pending = `${card.id}:${sessionKey}`;
    if (state.waking.has(pending)) {
      return;
    }
    state.waking.add(pending);
    try {
      const { system } = params.runtime();
      const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey, {
        toolsAllow: WAKE_TOOLS,
      });
      const receipt = system.enqueueSessionEvent(
        [
          `Workboard follow-up for card "${oneLine(card.title, 120)}" (${card.id}), status ${card.status}.`,
          ...params_.text,
        ].join("\n"),
        { agentId, sessionKey, expectedTarget, contextKey: `workboard:follow:${card.id}` },
      );
      void receipt.settled
        .then(async (outcome) => {
          if (outcome.status !== "completed") {
            warn(`wake for card ${card.id} ${outcome.status}: ${outcome.error ?? "no detail"}`);
            // A turn that ran already spent model time: re-sending a failing one never ends.
            if (!outcome.executionStarted || outcome.interruptedByRestart) {
              return;
            }
          }
          await store.runOperation(() => patchFollow(card.id, startedAt, params_.delivered));
        })
        .catch((error: unknown) => warn(formatErrorMessage(error)))
        .finally(() => state.waking.delete(pending));
    } catch (error) {
      state.waking.delete(pending);
      throw error;
    }
  };

  const readWatched = async (root: string, file: string) => {
    const workspace = await openRoot(root);
    const { buffer } = await workspace.read(file, {
      hardlinks: "reject",
      symlinks: "reject",
      maxBytes: MAX_WATCH_BYTES,
    });
    return buffer.toString("utf8");
  };

  /** True once the receipt holds one of the awaited strings; a missing file keeps waiting. */
  const watchMatches = async (watch: NonNullable<WorkboardFollow["watch"]>) => {
    try {
      const text = await readWatched(watch.root, watch.path);
      return watch.contains.some((entry) => text.includes(entry));
    } catch (error) {
      warn(`cannot read watched file ${watch.path}: ${formatErrorMessage(error)}`);
      return false;
    }
  };

  const check = async (cards: WorkboardCard[], now: number, workerFinished = false) => {
    /** Per waiting session: its quiet workers, and whether any running one is still unknown. */
    const waiting = new Map<
      string,
      { follow: WorkboardFollow; quiet: { title: string; since: number }[]; unknown: boolean }
    >();
    if (!cards.length) {
      return;
    }
    const keys = [
      ...new Set(
        cards.flatMap((card) => {
          const follow = card.metadata!.automation!.follow!;
          return [follow.sessionKey, follow.workerSessionKey];
        }),
      ),
    ];
    const facts = new Map<string, SessionFact>();
    const readable = keys.filter((key) => key.length <= MAX_SESSION_KEY_LENGTH);
    for (let start = 0; start < readable.length; start += FACTS_BATCH) {
      const batch = await params
        .runtime()
        .gateway.readSessionFacts({ sessionKeys: readable.slice(start, start + FACTS_BATCH) });
      for (const session of batch.sessions) {
        facts.set(session.key, session);
      }
    }
    for (const card of cards) {
      try {
        await sync(card.id);
        const current = await store.get(card.id);
        const follow = current?.metadata?.automation?.follow;
        if (
          !current ||
          !follow ||
          follow.startedAt !== card.metadata?.automation?.follow?.startedAt ||
          (workerFinished && !isClosed(current))
        ) {
          continue;
        }
        const seen = facts.get(follow.workerSessionKey);
        if (!workerFinished && seen && seen.run !== "active") {
          state.idle.set(follow.workerSessionKey, now);
        }
        const follower = facts.get(follow.sessionKey);
        if (follower && (follower.sessionId !== follow.sessionId || follower.archived)) {
          await patchFollow(card.id, follow.startedAt, () => null);
          continue;
        }
        if (!follower || follower.run === "active") {
          continue;
        }
        const worker = facts.get(follow.workerSessionKey);
        if (workerFinished && !worker) {
          continue;
        }
        const watch = follow.watch;
        if (
          watch &&
          !watch.firedAt &&
          !isClosed(current) &&
          worker?.sessionId === watch.sessionId &&
          worker.run !== "active" &&
          (await watchMatches(watch))
        ) {
          await wake({
            card: current,
            agentId: watch.agentId,
            sessionKey: follow.workerSessionKey,
            text: [
              `The file you were waiting on, ${watch.path}, now has a final result.`,
              "Read it, report the outcome on the card, and close the card as done or blocked.",
            ],
            delivered: (latest) => ({
              ...latest,
              ...(latest.watch ? { watch: { ...latest.watch, firedAt: Date.now() } } : {}),
            }),
          });
        }
        const progressAt = state.progress.get(follow.workerSessionKey);
        const running =
          worker?.run === "active" && !isClosed(current) && !(watch && !watch.firedAt);
        const quietSince =
          running && progressAt !== undefined
            ? Math.max(progressAt, follow.startedAt, state.idle.get(follow.workerSessionKey) ?? 0)
            : undefined;
        if (!workerFinished) {
          const entry = waiting.get(follow.sessionKey) ?? { follow, quiet: [], unknown: false };
          waiting.set(follow.sessionKey, entry);
          if (quietSince !== undefined && now - quietSince >= QUIET_NOTE_MS) {
            entry.quiet.push({ title: current.title, since: quietSince });
          }
          // After a restart nothing is known about a running worker, so an earlier note stays.
          entry.unknown ||= running && progressAt === undefined;
        }
        const task = current.status === "done" ? await followerTask(follow) : undefined;
        const decision = decideWorkboardFollow({
          follow,
          workerFinished,
          ...(quietSince === undefined ? {} : { quietSince }),
          ...(task ? { seen: task.state === "done" && task.seen === true } : {}),
          ...(isClosed(current) ? { closedAt: current.updatedAt } : {}),
          now,
          followerActivityAt: follower.lastActivityAt,
          ...(worker
            ? { worker: { active: worker.run === "active", activityAt: worker.lastActivityAt } }
            : {}),
        });
        if (decision.settled) {
          await patchFollow(card.id, follow.startedAt, () => null);
        } else if (decision.wake) {
          const { key, reason } = decision.wake;
          await wake({
            card: current,
            agentId: follow.agentId,
            sessionKey: follow.sessionKey,
            text: [
              {
                deadline: "The deadline set at handoff passed and the card is still open.",
                quiet:
                  "The worker is still running but has completed no tool or model call for the silence period. It can still write, so do not give its work to another worker while it runs.",
                unheard: "The worker stopped and this session has not run since its last activity.",
                "never-started": "The worker session has shown no activity since the handoff.",
              }[reason],
              `Worker session: ${follow.workerSessionKey}.`,
              ...(follow.note ? [`Note left at handoff: ${follow.note}`] : []),
              ...(state.owner?.assignments.owns(current, follow) &&
              (reason === "quiet" || reason === "deadline")
                ? [
                    `Inspect the worker’s recent history. Steer a correction if appropriate. To replace this worker, use workboard_assign with action replace, id ${current.id} and expectedWorkerSessionKey ${follow.workerSessionKey}. Send a new brief only after it returns the fresh idle worker.`,
                  ]
                : ["Check only what is needed, update the card, and end the turn."]),
            ],
            // One entry per reason, so later worker activity never evicts the deadline.
            delivered: (latest) =>
              workerFinished
                ? null
                : {
                    ...latest,
                    woke: [
                      ...(latest.woke ?? []).filter(
                        (entry) => entry.split(":")[0] !== key.split(":")[0],
                      ),
                      key,
                    ],
                  },
          });
        }
      } catch (error) {
        warn(`card ${card.id}: ${formatErrorMessage(error)}`);
      }
    }
    for (const { follow, quiet, unknown } of waiting.values()) {
      if (quiet.length || !unknown) {
        await noteQuiet(follow, quiet).catch((error: unknown) =>
          warn(`quiet note for ${follow.sessionKey}: ${formatErrorMessage(error)}`),
        );
      }
    }
  };

  const sweep = async (now = Date.now()) => {
    const all = await store.list();
    state.owner?.assignments.prune(all);
    const cards = all.filter(isFollowed);
    const workers = new Set(
      cards.map((card) => card.metadata!.automation!.follow!.workerSessionKey),
    );
    for (const map of [state.progress, state.idle]) {
      for (const key of map.keys()) {
        if (!workers.has(key)) {
          map.delete(key);
        }
      }
    }
    await check(cards, now);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let unsubscribe: (() => void) | undefined;
  let serviceOwner: Owner | undefined;
  const service: OpenClawPluginService & { stop: () => void } = {
    id: "workboard-follow-up",
    start(ctx) {
      const current = ++generation;
      const owner: Owner = {
        logger: ctx.logger,
        pending: new Map(),
        assignments: new WorkboardAssignments(),
      };
      state.owner = serviceOwner = owner;
      state.progress.clear();
      state.idle.clear();
      // Event listeners run in the emitter's context. The service owns delivery to subscribers.
      const finish = AsyncResource.bind((cards: Map<string, ClosingCard>, now: number) => {
        void store
          .runOperation(async () => {
            const closed: WorkboardCard[] = [];
            for (const [id, { startedAt, reported }] of cards) {
              const card = await store.get(id);
              if (
                card &&
                !card.metadata?.archivedAt &&
                isClosed(card) &&
                card.metadata?.automation?.follow?.startedAt === startedAt
              ) {
                if (reported) {
                  await patchFollow(id, startedAt, () => null);
                } else {
                  closed.push(card);
                }
              }
            }
            await check(closed, now, true);
          })
          .catch((error: unknown) => warn(formatErrorMessage(error)));
      });
      unsubscribe = params
        .runtime()
        .events.onAgentEvent(({ runId, sessionKey, stream, data, ts }) => {
          if (stream === "tool" && data.phase === "result" && sessionKey) {
            state.progress.set(sessionKey, ts);
            return;
          }
          // An attempt can fail before fallback. Only the outer run publishes execution settlement.
          if (stream !== "lifecycle" || data.executionSettled !== true) {
            return;
          }
          const closed = owner.pending.get(runId);
          if (closed) {
            owner.pending.delete(runId);
            finish(closed, ts);
          }
        });
      const run = async () => {
        try {
          await store.runOperation(() => sweep());
        } catch (error) {
          warn(formatErrorMessage(error));
        } finally {
          if (current === generation) {
            timer = setTimeout(() => void run(), SWEEP_MS);
            timer.unref?.();
          }
        }
      };
      timer = setTimeout(() => void run(), SWEEP_MS);
      timer.unref?.();
    },
    stop() {
      generation += 1;
      clearTimeout(timer);
      unsubscribe?.();
      serviceOwner?.assignments.close();
      if (state.owner === serviceOwner) {
        state.owner = undefined;
      }
      serviceOwner = undefined;
    },
  };

  const follow = async (
    cardId: string,
    input: WorkboardFollowInput,
    caller: WorkboardFollowCaller,
    binding?: { previous?: string },
  ) => {
    const { sessionKey, sessionId, agentId } = caller;
    if (!sessionKey || !sessionId || !agentId) {
      throw new Error("workboard_follow needs the calling agent session.");
    }
    if (input.workerSessionKey === sessionKey) {
      throw new Error("workerSessionKey must name the worker's session, not this one.");
    }
    if (
      input.workerSessionKey.length > MAX_SESSION_KEY_LENGTH ||
      !input.workerSessionKey.startsWith("agent:")
    ) {
      throw new Error("workerSessionKey must be the exact agent session key.");
    }
    state.owner?.assignments.assertFollow(cardId, input.workerSessionKey, caller);
    const startedAt = Date.now();
    const current = await store.get(cardId);
    const before = current?.metadata?.automation?.follow;
    // Closing a card drops its follow-up, so the linked session still counts.
    const previous = before?.workerSessionKey ?? (current && cardSessionKey(current));
    if (!binding && previous && previous !== input.workerSessionKey && previous !== sessionKey) {
      // Stopping a session needs authority this turn does not have, so keep one writer.
      const { sessions } = await params
        .runtime()
        .gateway.readSessionFacts({ sessionKeys: [previous] });
      const priorWorker = sessions.find((session) => session.key === previous);
      if (!priorWorker) {
        throw new Error(
          `Workboard cannot verify whether ${previous} can still write. Ask the person to check that worker before assigning its work to someone else.`,
        );
      }
      if (priorWorker.run === "active") {
        throw new Error(
          `${previous} is still running and can still write. Do not hand this card to another worker until that run ends. Wait, or ask the person to stop that session.`,
        );
      }
    }
    await store.updateFollow(
      cardId,
      (card) => {
        if (binding && (card.metadata?.archivedAt || cardSessionKey(card) !== binding.previous)) {
          throw new Error("Card assignment changed during worker creation.");
        }
        if (card.status === "done") {
          throw new Error("card is done; there is nothing left to wait for.");
        }
        const existing = card.metadata?.automation?.follow;
        if (existing && existing.sessionKey !== sessionKey) {
          throw new Error(`card is already followed by ${existing.sessionKey}.`);
        }
        const same = existing?.workerSessionKey === input.workerSessionKey;
        const watch = same ? existing.watch : undefined;
        const quietWoke =
          same && (!input.runId || input.runId === cardRunId(card))
            ? existing.woke?.filter((entry) => entry.startsWith("quiet:"))
            : [];
        return {
          sessionKey,
          sessionId,
          agentId,
          workerSessionKey: input.workerSessionKey,
          startedAt,
          silenceMinutes: input.silenceMinutes ?? DEFAULT_FOLLOW_SILENCE_MINUTES,
          deadlineAt:
            startedAt + (input.deadlineMinutes ?? DEFAULT_FOLLOW_DEADLINE_MINUTES) * 60_000,
          ...(input.note ? { note: oneLine(input.note, 400) } : {}),
          ...(watch && !watch.firedAt ? { watch } : {}),
          ...(quietWoke?.length ? { woke: quietWoke } : {}),
        };
      },
      {
        sessionKey: input.workerSessionKey,
        ...(input.runId ? { runId: input.runId } : {}),
      },
    );
    await sync(cardId);
    return (await store.get(cardId))!;
  };

  return {
    service,
    sweep,
    sync,
    /** A completed tool or model call; facts about a running session do not move until it ends. */
    noteProgress(sessionKey: string | undefined, at = Date.now()) {
      if (state.owner && sessionKey) {
        state.progress.set(sessionKey, at);
      }
    },
    observePeerSend(runId: string | undefined, mode: unknown, result: unknown) {
      const cards = runId && state.owner?.pending.get(runId);
      if (!cards || (mode !== undefined && mode !== "followup")) {
        return;
      }
      const receipt = asOptionalRecord(asOptionalRecord(result)?.details);
      if (!receipt || receipt.targetDisposition === "steered") {
        return;
      }
      // After admission the session controller owns delivery, including queued input recovery.
      if (
        receipt.status !== "ok" &&
        receipt.status !== "no_reply" &&
        receipt.status !== "accepted"
      ) {
        return;
      }
      for (const card of cards.values()) {
        if (card.followerKey === receipt.sessionKey) {
          card.reported = true;
        }
      }
    },
    follow,
    async assign(
      id: string,
      input: WorkboardAssignmentInput,
      caller: WorkboardFollowCaller,
      toolCallId: string,
    ) {
      const assignments = state.owner?.assignments;
      const create = params.runtime().gateway.createWorkerAssignment;
      if (!assignments || !create) {
        throw new Error("Managed worker assignments require the active Workboard Gateway.");
      }
      return await assignments.apply({ id, input, caller, toolCallId, store, create, follow });
    },
    async watch(
      cardId: string,
      input: { path: string; contains: string[] },
      caller: WorkboardFollowCaller,
    ) {
      const { sessionKey, sessionId, agentId, workspaceRoot } = caller;
      const follow = (await store.get(cardId))?.metadata?.automation?.follow;
      if (!follow || !sessionId || !agentId || sessionKey !== follow.workerSessionKey) {
        throw new Error("only the card's followed worker session can watch a file for it.");
      }
      if (!workspaceRoot) {
        throw new Error("watchPath needs an unsandboxed worker with a workspace directory.");
      }
      const target = path.resolve(workspaceRoot, input.path);
      if (!isPathInside(workspaceRoot, target)) {
        throw new Error(`watchPath must be inside your workspace: ${workspaceRoot}`);
      }
      const contains = input.contains.map((entry) => entry.trim()).filter(Boolean);
      if (!contains.length) {
        throw new Error("watchFor needs the text that appears once the result is final.");
      }
      const relative = path.relative(workspaceRoot, target);
      // A file that can never be read would hold the silence wake for nothing.
      await readWatched(workspaceRoot, relative).catch((error: unknown) => {
        if ((error as { code?: string }).code !== "not-found") {
          throw new Error(`cannot watch ${relative}: ${formatErrorMessage(error)}`);
        }
      });
      return await patchFollow(cardId, follow.startedAt, (current) => ({
        ...current,
        watch: {
          agentId,
          sessionId,
          root: workspaceRoot,
          path: relative,
          contains,
        },
      }));
    },
  };
}

export type WorkboardFollowUps = ReturnType<typeof createWorkboardFollowUps>;
