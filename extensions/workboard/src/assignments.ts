import type { WorkboardCard } from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawPluginApi } from "../api.js";
import type { WorkboardFollowCaller, WorkboardFollowInput } from "./follow-up.js";
import { cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

type CreateWorker = NonNullable<OpenClawPluginApi["runtime"]["gateway"]["createWorkerAssignment"]>;
type Grant = Awaited<ReturnType<CreateWorker>>;
export type WorkboardAssignmentInput =
  | ({ action: "start"; agentId: string; label?: string; permissionMode?: "read-only" } & Pick<
      WorkboardFollowInput,
      "silenceMinutes" | "deadlineMinutes" | "note"
    >)
  | { action: "stop" | "replace"; expectedWorkerSessionKey: string };

type Assignment = {
  coordinatorKey: string;
  coordinatorId: string;
  grant: Grant;
  timing: Pick<WorkboardFollowInput, "silenceMinutes" | "deadlineMinutes" | "note">;
};

/** The live service owns these handles. A saved card link cannot reconstruct a grant. */
export class WorkboardAssignments {
  private readonly live = new Map<string, Assignment>();
  private readonly changing = new Set<string>();
  private retired = false;

  owns(card: WorkboardCard, caller: WorkboardFollowCaller): boolean {
    const item = this.live.get(card.id);
    return (
      item !== undefined &&
      item.coordinatorId === caller.sessionId &&
      item.coordinatorKey === caller.sessionKey &&
      item.grant.worker.sessionKey === cardSessionKey(card)
    );
  }

  assertFollow(cardId: string, workerKey: string, caller: WorkboardFollowCaller) {
    const item = this.live.get(cardId);
    if (
      item &&
      (item.coordinatorId !== caller.sessionId ||
        item.coordinatorKey !== caller.sessionKey ||
        item.grant.worker.sessionKey !== workerKey)
    ) {
      throw new Error(
        "Only the creating coordinator can change this managed assignment. Use workboard_assign to replace its worker.",
      );
    }
  }

  prune(cards: readonly WorkboardCard[]) {
    if (!this.live.size) {
      return;
    }
    const remaining = new Map(cards.map((card) => [card.id, card]));
    for (const [id, item] of this.live) {
      const card = remaining.get(id);
      if (
        !this.changing.has(id) &&
        (!card ||
          card.metadata?.archivedAt ||
          card.status === "done" ||
          cardSessionKey(card) !== item.grant.worker.sessionKey)
      ) {
        this.live.delete(id);
        item.grant.release();
      }
    }
  }

  close() {
    this.retired = true;
    for (const item of this.live.values()) {
      item.grant.release();
    }
    this.live.clear();
  }

  async apply(params: {
    id: string;
    input: WorkboardAssignmentInput;
    caller: WorkboardFollowCaller;
    toolCallId: string;
    store: WorkboardStore;
    create: CreateWorker;
    follow: (
      id: string,
      input: WorkboardFollowInput,
      caller: WorkboardFollowCaller,
      binding: { previous?: string },
    ) => Promise<WorkboardCard>;
  }) {
    const { id, input, caller, store } = params;
    if (this.retired || !caller.sessionKey || !caller.sessionId || !caller.agentId) {
      throw new Error(
        "workboard_assign needs an active coordinator session and Workboard service.",
      );
    }
    if (this.changing.has(id)) {
      throw new Error(
        "An assignment operation is already in progress on this card. Read its result before retrying.",
      );
    }
    this.changing.add(id);
    try {
      const card = await store.get(id);
      if (!card || card.metadata?.archivedAt || card.status === "done") {
        throw new Error("workboard_assign needs an open, unarchived card.");
      }
      const previous = cardSessionKey(card);
      let item = this.live.get(id);
      if (input.action === "start") {
        if (item || previous || card.metadata?.automation?.follow) {
          throw new Error(
            "This card already has a worker or follow. A managed assignment starts on an unassigned card.",
          );
        }
        const grant = await params.create({
          agentId: input.agentId,
          label: input.label,
          permissionMode: input.permissionMode,
          toolCallId: JSON.stringify([params.toolCallId, id]),
        });
        if (this.retired) {
          grant.release();
          throw new Error(
            `Workboard stopped before it could link idle worker ${grant.worker.sessionKey}.`,
          );
        }
        item = {
          coordinatorKey: caller.sessionKey,
          coordinatorId: caller.sessionId,
          grant,
          timing: {
            silenceMinutes: input.silenceMinutes,
            deadlineMinutes: input.deadlineMinutes,
            note: input.note,
          },
        };
        this.live.set(id, item);
      } else {
        if (!item || !this.owns(card, caller)) {
          throw new Error(
            "Only the creating coordinator with a live managed assignment can stop or replace its worker.",
          );
        }
        if (previous !== input.expectedWorkerSessionKey) {
          throw new Error("This assignment has a different worker. Read the card before retrying.");
        }
        if (input.action === "stop") {
          await item.grant.stop();
          const stopped = await store.updateFollow(
            id,
            (current) => (cardSessionKey(current) === previous ? null : undefined),
            {},
            undefined,
            previous,
          );
          return { status: "stopped" as const, worker: item.grant.worker, card: stopped };
        }
        const follow = card.metadata?.automation?.follow;
        if (follow) {
          item.timing = {
            silenceMinutes: follow.silenceMinutes,
            deadlineMinutes: (follow.deadlineAt - follow.startedAt) / 60_000,
            note: follow.note,
          };
        }
        await item.grant.replace();
      }
      const worker = item.grant.worker;
      try {
        if (this.retired) {
          throw new Error("Workboard stopped during the assignment.");
        }
        const linked = await params.follow(
          id,
          { ...item.timing, workerSessionKey: worker.sessionKey },
          caller,
          { previous },
        );
        return { status: "idle" as const, worker, card: linked };
      } catch (error) {
        // Creation makes an idle session. A failed link must never dispatch a brief or control a different worker.
        this.live.delete(id);
        item.grant.release();
        throw new Error(
          `Created idle worker ${worker.sessionKey}, but its card link failed: ${formatErrorMessage(error)}. Read the card before retrying.`,
          { cause: error },
        );
      }
    } finally {
      this.changing.delete(id);
    }
  }
}
