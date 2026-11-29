import { AsyncResource } from "node:async_hooks";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import { cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

type RecordTask = OpenClawPluginApi["runtime"]["system"]["recordSessionTask"];
type Assignment = NonNullable<
  NonNullable<NonNullable<WorkboardCard["metadata"]>["automation"]>["assignment"]
>;
type Step = { step: string; status: "completed" | "in_progress" | "pending" };

function assignmentRow(card: WorkboardCard) {
  const automation = card.metadata?.automation;
  const owner = automation?.assignment;
  if (!owner || card.metadata?.archivedAt || cardSessionKey(card) !== owner.workerSessionKey) {
    return undefined;
  }
  const runs = card.metadata?.attempts?.filter((run) => run.runId) ?? [];
  const workerRuns = runs.filter((run) => run.sessionKey === owner.workerSessionKey);
  const current =
    workerRuns.findLast((run) => run.status === "running" && run.runId === card.runId) ??
    workerRuns.findLast((run) => run.status === "running") ??
    workerRuns.find((run) => run.status === "queued") ??
    workerRuns.at(-1);
  const previous = runs.findLast(
    (run) =>
      run !== current &&
      run.status !== "queued" &&
      run.status !== "running" &&
      (!current || run.startedAt <= current.startedAt),
  );
  const watch = automation.follow?.watch;
  let state: string = current?.status ?? "assigned, awaiting dispatch";
  if (watch && !watch.firedAt && card.status !== "done" && card.status !== "blocked") {
    state = "waiting for a file";
  }
  const outcome =
    card.status === "done"
      ? "done"
      : card.status === "blocked"
        ? "blocked"
        : card.status === "review"
          ? "in review"
          : undefined;
  const detail = [
    outcome && outcome !== state ? outcome : undefined,
    current && runs.length > 1 ? `attempt ${runs.indexOf(current) + 1} ${state}` : state,
    current?.status === "running" && workerRuns.some((run) => run.status === "queued")
      ? "follow-up queued"
      : undefined,
    previous && `previous run ${previous.status}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const title = Array.from(card.title.replace(/\s+/gu, " ").trim()).slice(0, 76).join("");
  const step: Step = {
    step: `${title} — ${detail}`,
    status:
      card.status === "done"
        ? "completed"
        : current?.status === "running"
          ? "in_progress"
          : "pending",
  };
  return {
    owner,
    key: JSON.stringify([owner.agentId, owner.sessionKey, owner.sessionId]),
    id: card.id,
    createdAt: card.createdAt,
    at: card.updatedAt,
    phase: outcome ?? state,
    step,
  };
}

/** The Workboard SQLite rows own the facts. Publish only a changed display to the owning session. */
export function createAssignmentChecklistService(store: WorkboardStore, record: RecordTask) {
  type Row = NonNullable<ReturnType<typeof assignmentRow>>;
  const rows = new Map<string, Row>();
  const workers = new Map<string, Set<string>>();
  let seeded = false;
  const dirty = new Map<string, { owner: Assignment; at: number }>();
  const published = new Map<string, string>();
  const retry = new Map<string, { owner: Assignment; at: number }>();
  let pending: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  let publish: (() => void) | undefined;
  const changed = (id: string, card: WorkboardCard | undefined) => {
    const old = rows.get(id);
    const next = card && assignmentRow(card);
    if (old && next && old.at > next.at) {
      return;
    }
    const oldKey = old?.owner.workerSessionKey;
    const newKey = next?.owner.workerSessionKey;
    if (oldKey !== newKey) {
      if (oldKey) {
        const ids = workers.get(oldKey);
        ids?.delete(id);
        if (!ids?.size) {
          workers.delete(oldKey);
        }
      }
      if (newKey) {
        const ids = workers.get(newKey) ?? new Set<string>();
        ids.add(id);
        workers.set(newKey, ids);
      }
    } else if (
      old &&
      next &&
      old.key === next.key &&
      old.step.step === next.step.step &&
      old.step.status === next.step.status
    ) {
      return;
    }
    if (next) {
      rows.set(id, next);
      dirty.set(next.key, { owner: next.owner, at: next.at });
    } else {
      rows.delete(id);
    }
    if (old && old.key !== next?.key) {
      dirty.set(old.key, { owner: old.owner, at: Math.max(old.at, card?.updatedAt ?? Date.now()) });
    }
    if (dirty.size) {
      publish?.();
    }
  };
  const reconcile = (cards: readonly WorkboardCard[]) => {
    if (!publish) {
      return;
    }
    for (const [key, item] of retry) {
      dirty.set(key, item);
    }
    retry.clear();
    const remaining = new Set(rows.keys());
    for (const card of cards) {
      remaining.delete(card.id);
      changed(card.id, card);
    }
    for (const id of remaining) {
      changed(id, undefined);
    }
    if (dirty.size) {
      publish();
    }
  };
  const service: OpenClawPluginService & { stop(): Promise<void> } = {
    id: "workboard-assignment-checklist",
    async start(ctx) {
      publish = AsyncResource.bind(() => {
        pending ??= Promise.resolve()
          .then(async () => {
            for (const [key, { owner, at }] of dirty) {
              dirty.delete(key);
              const group = [...rows.values()].filter((row) => row.key === key);
              // Keep all live work visible before older completed cards at the native display limit.
              group.sort(
                (a, b) =>
                  Number(a.step.status === "completed") - Number(b.step.status === "completed") ||
                  b.createdAt - a.createdAt ||
                  a.id.localeCompare(b.id),
              );
              const steps = group
                .slice(0, 50)
                .toSorted((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
                .map((row) => row.step);
              const totals = new Map<string, number>();
              for (const row of group) {
                totals.set(row.phase, (totals.get(row.phase) ?? 0) + 1);
              }
              const assignmentNote = totals.size
                ? "Assignments: " +
                  [...totals.entries()]
                    .toSorted(([a], [b]) => a.localeCompare(b))
                    .map(([phase, count]) => `${count} ${phase}`)
                    .join(", ")
                : null;
              const signature = JSON.stringify([steps, assignmentNote]);
              if (published.get(key) === signature) {
                continue;
              }
              try {
                await record({
                  agentId: owner.agentId,
                  sessionKey: owner.sessionKey,
                  sessionId: owner.sessionId,
                  assignmentNote,
                  assignmentChecklist: {
                    steps,
                    updatedAt: group.reduce((latest, row) => Math.max(latest, row.at), at),
                  },
                });
                if (steps.length) {
                  published.set(key, signature);
                } else {
                  published.delete(key);
                }
              } catch (error) {
                retry.set(key, { owner, at });
                ctx.logger.warn(
                  `Could not publish the Workboard assignment checklist: ${String(error)}`,
                );
              }
            }
          })
          .finally(() => {
            pending = undefined;
            if (dirty.size) {
              publish?.();
            }
          });
      });
      let duringStartup: Set<string> | undefined = new Set();
      unsubscribe = store.observeManagedCards((id, card) => {
        duringStartup?.add(id);
        changed(id, card);
      });
      const initial = await store.list();
      for (const card of initial) {
        if (!duringStartup.has(card.id)) {
          changed(card.id, card);
        }
      }
      duringStartup = undefined;
      seeded = true;
    },
    async stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      publish = undefined;
      await pending;
      seeded = false;
      workers.clear();
      rows.clear();
      dirty.clear();
      published.clear();
      retry.clear();
    },
  };
  return {
    service,
    reconcile,
    // Until startup has read the durable bindings, defer selection to the store.
    mayHaveAssignment: (sessionKey: string) => !seeded || workers.has(sessionKey),
  };
}
