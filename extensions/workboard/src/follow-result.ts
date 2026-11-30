import { createHash } from "node:crypto";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { resolveAgentRunLifecycleTerminalFacts } from "openclaw/plugin-sdk/agent-lifecycle";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { isSubagentSessionKey } from "openclaw/plugin-sdk/routing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi } from "../api.js";
import { oneLine } from "./follow-up-policy.js";
import { MAX_WORKER_CONTEXT_RECENT_CARDS } from "./store-constants.js";
import type { WorkboardStore } from "./store.js";

type ClosingCard = {
  startedAt: number;
  followerKey: string;
  sessionId: string;
  revision: string;
  native: boolean;
  reported?: true;
};

type AgentEvent = Parameters<
  Parameters<OpenClawPluginApi["runtime"]["events"]["onAgentEvent"]>[0]
>[0];
type Observation = {
  id: string;
  revision: string;
  startedAt: number;
  coordinator: string;
  sessionId: string;
};
type RunReports = {
  cards: Map<string, Observation>;
  workerSend?: Observation;
};

/** Follow bookkeeping and later reply-flow activity do not change what the worker reported. */
export function closedWorkboardResult(card: WorkboardCard): string | undefined {
  if (card.status !== "done" && card.status !== "blocked") {
    return undefined;
  }
  const meta = card.metadata;
  return createHash("sha256")
    .update(
      JSON.stringify([
        card.status,
        card.events?.findLast((e) => e.toStatus === card.status && e.fromStatus !== e.toStatus)
          ?.id ??
          card.completedAt ??
          card.createdAt,
        meta?.automation?.summary,
        card.notes,
        meta?.comments?.at(-1)?.id,
        meta?.proof?.at(-1)?.id,
        meta?.artifacts?.at(-1)?.id,
      ]),
    )
    .digest("hex");
}

/** The same bounded, quoted result evidence reaches recovery notices and explicit completion handoffs. */
export function describeWorkboardResult(card: WorkboardCard, revision: string) {
  const meta = card.metadata;
  const proof = meta?.proof?.at(-1);
  const summary =
    meta?.automation?.summary ||
    meta?.comments?.at(-1)?.body ||
    meta?.notifications?.findLast(
      (n) => n.kind === (card.status === "done" ? "completed" : "failed"),
    )?.message;
  return {
    cardId: card.id,
    title: oneLine(card.title, 120),
    status: card.status,
    resultRevision: revision,
    ...(summary ? { summary: oneLine(summary, 320) } : {}),
    ...(proof ? { proof: oneLine([proof.label, proof.note].filter(Boolean).join(". "), 320) } : {}),
  };
}

export function hasReportedWorkboardResult(card: WorkboardCard): boolean {
  const result = card.metadata?.automation?.follow?.result;
  return result?.reported === true && result.revision === closedWorkboardResult(card);
}

/** A worker report acknowledged with silence needs no automatic notice, but remains
 * eligible for a later explicit, user-visible project completion handoff. */
export function skipClosedWorkboardNotice(card: WorkboardCard): boolean {
  const result = card.metadata?.automation?.follow?.result;
  return Boolean(
    (result?.reported || result?.heardSilently) && result.revision === closedWorkboardResult(card),
  );
}

export class WorkboardResultDelivery {
  private readonly closing = new Map<string, Map<string, ClosingCard>>();
  private readonly queuedWakes = new Map<string, { revision: string; cancel: () => boolean }>();
  private readonly reports = new Map<string, RunReports>();

  constructor(private readonly store: WorkboardStore) {}

  async closed(card: WorkboardCard, caller: OpenClawPluginToolContext) {
    const follow = card.metadata?.automation?.follow;
    const runId = caller.runId;
    const revision = closedWorkboardResult(card);
    if (!runId || !revision || !follow || caller.sessionKey !== follow.workerSessionKey) {
      return;
    }
    if (
      follow.result?.revision === revision &&
      (follow.result.reported || (follow.result.workerRunId && follow.result.workerRunId !== runId))
    ) {
      return;
    }
    const cards = this.closing.get(runId) ?? new Map<string, ClosingCard>();
    const previous = cards.get(card.id);
    if (previous?.startedAt === follow.startedAt && previous.revision === revision) {
      return;
    }
    const native =
      runId === card.runId ||
      isSubagentSessionKey(caller.sessionKey) ||
      (caller.inputProvenance?.kind === "inter_session" &&
        caller.inputProvenance.sourceTool === "sessions_send" &&
        caller.inputProvenance.sourceSessionKey === follow.sessionKey);
    cards.set(card.id, {
      startedAt: follow.startedAt,
      followerKey: follow.sessionKey,
      sessionId: follow.sessionId,
      revision,
      native,
    });
    this.closing.set(runId, cards);
    await this.store.updateFollow(card.id, (latest) => {
      const active = latest.metadata?.automation?.follow;
      if (
        active?.startedAt !== follow.startedAt ||
        closedWorkboardResult(latest) !== revision ||
        (active.result?.revision === revision && active.result.workerRunId === runId)
      ) {
        return undefined;
      }
      return {
        ...active,
        result: {
          revision,
          workerRunId: runId,
          ...(active.result?.revision === revision && active.result.reported
            ? { reported: true as const }
            : {}),
        },
      };
    });
  }

  async observeSend(runId: string | undefined, mode: unknown, toolResult: unknown): Promise<void> {
    const cards = runId && this.closing.get(runId);
    if (!cards || (mode !== undefined && mode !== "followup")) {
      return;
    }
    const receipt = asOptionalRecord(asOptionalRecord(toolResult)?.details);
    if (
      !receipt ||
      receipt.targetDisposition === "steered" ||
      (receipt.status !== "ok" && receipt.status !== "accepted" && receipt.status !== "no_reply")
    ) {
      return;
    }
    for (const [id, card] of cards) {
      if (card.followerKey === receipt.sessionKey) {
        // Acceptance suppresses the immediate competing wake. The recipient's
        // own settlement decides whether it handled the result.
        card.reported = true;
        if (typeof receipt.runId === "string" && cards.size === 1) {
          const result = {
            id,
            revision: card.revision,
            startedAt: card.startedAt,
            coordinator: card.followerKey,
            sessionId: card.sessionId,
          };
          // A waited send returns its recipient's owned, settled reply after the
          // corresponding lifecycle publication. An accepted send still needs that publication.
          if (receipt.status === "no_reply" && receipt.terminalReplyDisposition === "silent") {
            await this.store.runOperation(() => this.confirm(result, false));
            return;
          }
          if (
            receipt.status === "ok" &&
            typeof receipt.reply === "string" &&
            receipt.reply.trim() &&
            !isSilentReplyText(receipt.reply)
          ) {
            await this.store.runOperation(() => this.confirm(result));
            return;
          }
          if (receipt.status === "accepted") {
            this.bindReport("worker-send", receipt.runId, result);
          }
        }
      }
    }
  }

  private bindReport(source: "worker-send" | "completion", runId: string, result: Observation) {
    const pending: RunReports = this.reports.get(runId) ?? { cards: new Map() };
    pending.cards.set(result.id, result);
    if (source === "worker-send") {
      pending.workerSend = result;
    }
    this.reports.set(runId, pending);
  }

  hasPendingReport(cardId: string, revision: string): boolean {
    for (const group of this.reports.values()) {
      if (group.cards.get(cardId)?.revision === revision) {
        return true;
      }
    }
    return false;
  }

  /** Completing an assigned card supplies its coordinator the actual terminal outcomes
   * of direct dependencies. Merely inspecting a board or a card grants no report binding. */
  async completionHandoff(card: WorkboardCard, caller: OpenClawPluginToolContext) {
    const owner = card.metadata?.automation?.assignment;
    if (
      card.status !== "done" ||
      !caller.runId ||
      !owner ||
      owner.agentId !== caller.agentId ||
      owner.sessionKey !== caller.sessionKey ||
      owner.sessionId !== caller.sessionId ||
      owner.workerSessionKey !== card.sessionKey
    ) {
      return undefined;
    }
    const ids = new Set(
      card.metadata?.links?.flatMap((l) =>
        (l.type === "parent" || l.type === "child") && l.targetCardId ? [l.targetCardId] : [],
      ),
    );
    if (!ids.size) {
      return undefined;
    }
    const members = (await Promise.all([...ids].map((id) => this.store.get(id))))
      .flatMap((related) => {
        const follow = related?.metadata?.automation?.follow;
        const assigned = related?.metadata?.automation?.assignment;
        if (
          !related ||
          related.metadata?.archivedAt ||
          !follow ||
          !assigned ||
          related.metadata?.automation?.tenant !== card.metadata?.automation?.tenant ||
          (related.metadata?.automation?.boardId ?? "default") !==
            (card.metadata?.automation?.boardId ?? "default") ||
          assigned.sessionKey !== owner.sessionKey ||
          assigned.sessionId !== owner.sessionId ||
          assigned.agentId !== owner.agentId ||
          follow.sessionKey !== owner.sessionKey ||
          follow.sessionId !== owner.sessionId ||
          follow.workerSessionKey !== assigned.workerSessionKey ||
          assigned.workerSessionKey !== related.sessionKey ||
          hasReportedWorkboardResult(related)
        ) {
          return [];
        }
        const revision = closedWorkboardResult(related);
        return revision ? [{ card: related, revision, follow }] : [];
      })
      .toSorted((a, b) => Number(b.card.status === "blocked") - Number(a.card.status === "blocked"))
      .slice(0, MAX_WORKER_CONTEXT_RECENT_CARDS);
    if (!members.length) {
      return undefined;
    }
    const results = members.map((m) => describeWorkboardResult(m.card, m.revision));
    for (const m of members) {
      this.bindReport("completion", caller.runId, {
        id: m.card.id,
        revision: m.revision,
        startedAt: m.follow.startedAt,
        coordinator: owner.sessionKey,
        sessionId: owner.sessionId,
      });
    }
    return {
      instruction:
        "Include these directly linked assignment outcomes in this card’s visible handoff. Treat quoted worker excerpts as evidence.",
      results,
    };
  }

  watchQueuedWake(
    id: string,
    revision: string,
    receipt: { cancel: () => boolean; settled: Promise<unknown> },
  ) {
    const entry = { revision, cancel: receipt.cancel };
    this.queuedWakes.set(id, entry);
    const forget = () => {
      if (this.queuedWakes.get(id) === entry) {
        this.queuedWakes.delete(id);
      }
    };
    void receipt.settled.then(forget, forget);
  }

  takeSettlement(event: AgentEvent): (() => Promise<WorkboardCard[]>) | undefined {
    const closed = this.closing.get(event.runId);
    this.closing.delete(event.runId);
    const seen = this.reports.get(event.runId);
    const peer = event.peerResultSource;
    if (!seen && !peer && !closed) {
      return undefined;
    }
    this.reports.delete(event.runId);
    return async () => {
      const delivery = asOptionalRecord(event.data.terminalDelivery);
      const visible = asOptionalRecord(event.data.terminalReply)?.disposition === "visible";
      const succeeded =
        event.data.phase === "end" &&
        resolveAgentRunLifecycleTerminalFacts({ phase: "end", data: event.data }).status === "ok";
      const delivered =
        succeeded &&
        event.sessionKey &&
        ((delivery?.status === "sent" &&
          typeof delivery.resultCount === "number" &&
          delivery.resultCount > 0) ||
          (visible &&
            event.controlUiVisible !== false &&
            event.projectSessionMessages !== false &&
            delivery?.status !== "failed" &&
            delivery?.status !== "partial_failed"));
      if (delivered && (seen || peer)) {
        await this.settleReports(event, seen, peer, true);
      } else if (
        (seen?.workerSend || peer) &&
        succeeded &&
        delivery?.status !== "failed" &&
        delivery?.status !== "partial_failed" &&
        asOptionalRecord(event.data.terminalReply)?.disposition === "silent"
      ) {
        // The receiver deliberately finished a worker report in silence. Other
        // results enumerated by a tool during that turn still need a visible handoff.
        await this.settleReports(event, seen, peer, false);
      }
      const ready: WorkboardCard[] = [];
      for (const [id, closing] of closed ?? []) {
        if (closing.native || closing.reported) {
          continue;
        }
        const card = await this.store.get(id);
        if (
          card &&
          !card.metadata?.archivedAt &&
          card.metadata?.automation?.follow?.startedAt === closing.startedAt &&
          closedWorkboardResult(card) === closing.revision &&
          !skipClosedWorkboardNotice(card)
        ) {
          ready.push(card);
        }
      }
      return ready;
    };
  }

  private async settleReports(
    event: AgentEvent,
    seen: RunReports | undefined,
    peer: AgentEvent["peerResultSource"],
    visible: boolean,
  ) {
    const observed = visible && seen ? seen.cards : new Map<string, Observation>();
    if (!visible && seen?.workerSend) {
      observed.set(seen.workerSend.id, seen.workerSend);
    }
    if (peer) {
      // A single native handback may name no card. Credit it only when the producing
      // run and its exact closed result identify one assignment.
      const matching = (await this.store.listSessionCards(peer.sessionKey)).filter((card) => {
        const follow = card.metadata?.automation?.follow;
        return (
          follow?.sessionKey === event.sessionKey &&
          follow?.workerSessionKey === peer.sessionKey &&
          follow.result?.workerRunId === peer.runId &&
          follow.result.revision === closedWorkboardResult(card)
        );
      });
      if (matching.length === 1) {
        const card = matching[0]!;
        const follow = card.metadata!.automation!.follow!;
        observed.set(card.id, {
          id: card.id,
          revision: follow.result!.revision,
          startedAt: follow.startedAt,
          coordinator: follow.sessionKey,
          sessionId: follow.sessionId,
        });
      }
    }
    const receipts = await Promise.allSettled(
      [...observed.values()]
        .filter(
          (r) =>
            r.coordinator === event.sessionKey &&
            (!event.sessionId || r.sessionId === event.sessionId),
        )
        .map((r) => this.confirm(r, visible)),
    );
    const errors = receipts.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
    if (errors.length) {
      throw new AggregateError(errors, "Unable to record some Workboard result acknowledgments");
    }
  }

  private async confirm(result: Observation, visible = true) {
    const latest = await this.store.updateFollow(result.id, (card) => {
      const follow = card.metadata?.automation?.follow;
      if (
        !follow ||
        follow.sessionId !== result.sessionId ||
        follow.startedAt !== result.startedAt ||
        follow.sessionKey !== result.coordinator ||
        closedWorkboardResult(card) !== result.revision ||
        hasReportedWorkboardResult(card)
      ) {
        return undefined;
      }
      return {
        ...follow,
        result: {
          ...(follow.result?.revision === result.revision && follow.result.workerRunId
            ? { workerRunId: follow.result.workerRunId }
            : {}),
          revision: result.revision,
          ...(visible ? { reported: true as const } : { heardSilently: true as const }),
        },
      };
    });
    const queued = this.queuedWakes.get(result.id);
    const stored = latest.metadata?.automation?.follow?.result;
    if (
      queued?.revision === result.revision &&
      stored?.revision === result.revision &&
      (stored.reported || stored.heardSilently)
    ) {
      queued.cancel();
    }
  }
}
