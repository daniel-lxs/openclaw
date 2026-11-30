import type { WorkboardCard, WorkboardFollow } from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "openclaw/plugin-sdk/reply-runtime";
import type { OpenClawPluginApi } from "../api.js";
import {
  closedWorkboardResult,
  describeWorkboardResult,
  skipClosedWorkboardNotice,
  type WorkboardResultDelivery,
} from "./follow-result.js";
import { oneLine } from "./follow-up-policy.js";
import { MAX_WORKER_CONTEXT_RECENT_CARDS } from "./store-constants.js";
import type { WorkboardStore } from "./store.js";

const WAKE_TOOLS = [
  "progress_card",
  "read",
  "sessions_create",
  "sessions_history",
  "sessions_list",
  "sessions_send",
  "workboard_*",
  // The coordinator can report the result on an existing Switchboard card if its own tools allow it.
  "switchboard_list",
  "switchboard_read",
  "switchboard_move",
  "switchboard_report",
  "switchboard_proof",
  "switchboard_attachment_read",
];

export type WorkboardNotice = {
  card: WorkboardCard;
  agentId: string;
  sessionKey: string;
  text: string[];
  /** Closed siblings can share a turn once any member is due. */
  closure?: { revision: string; due: boolean };
  delivered: (follow: WorkboardFollow) => WorkboardFollow | null;
};

export function closedResultNotice(
  card: WorkboardCard,
  revision: string,
  due: boolean,
): WorkboardNotice {
  const follow = card.metadata!.automation!.follow!;
  const evidence = describeWorkboardResult(card, revision);
  return {
    card,
    agentId: follow.agentId,
    sessionKey: follow.sessionKey,
    closure: { revision, due },
    text: [
      ...(evidence.summary ? [`Result: ${JSON.stringify(evidence.summary)}`] : []),
      ...(evidence.proof ? [`Proof: ${JSON.stringify(evidence.proof)}`] : []),
      `Worker session: ${follow.workerSessionKey}.`,
    ],
    delivered: (latest) => ({
      ...latest,
      woke: [
        ...(latest.woke ?? []).filter((key) => !key.startsWith("result:")),
        `result:${revision}`,
      ],
    }),
  };
}

export function createWorkboardWake(params: {
  store: WorkboardStore;
  runtime: () => Pick<OpenClawPluginApi["runtime"], "system" | "gateway">;
  waking: Set<string>;
  results: () => WorkboardResultDelivery | undefined;
  seen: (follow: WorkboardFollow) => Promise<boolean>;
  warn: (message: string) => void;
}) {
  return async (input: WorkboardNotice | WorkboardNotice[]) => {
    const pendingKey = (n: WorkboardNotice) => `${n.card.id}:${n.sessionKey}`;
    const available = (Array.isArray(input) ? input : [input]).filter(
      (n) => !params.waking.has(pendingKey(n)),
    );
    // Use the existing Workboard context budget for card excerpts in one agent turn.
    // Only selected members are reserved; later sweeps can still deliver the rest.
    const selected = available
      .toSorted((a, b) => Number(b.closure?.due === true) - Number(a.closure?.due === true))
      .slice(0, MAX_WORKER_CONTEXT_RECENT_CARDS);
    if (!selected.some((n) => !n.closure || n.closure.due)) {
      return;
    }
    const first = selected[0]!;
    selected.forEach((n) => params.waking.add(pendingKey(n)));
    const release = () => selected.forEach((n) => params.waking.delete(pendingKey(n)));
    try {
      const runtime = params.runtime();
      const expectedTarget = await runtime.system.captureSessionEventTarget(
        first.agentId,
        first.sessionKey,
        { toolsAllow: WAKE_TOOLS },
      );
      let current = selected;
      if (first.closure) {
        const owner = first.card.metadata!.automation!.follow!;
        const facts = await runtime.gateway.readSessionFacts({ sessionKeys: [owner.sessionKey] });
        const dest = facts.sessions.find((s) => s.key === owner.sessionKey);
        if (!dest || dest.archived || dest.sessionId !== owner.sessionId || dest.run === "active") {
          release();
          return;
        }
        const seen = await params.seen(owner);
        // Capture fresh revisions as the last await before enqueue. A changed or
        // already delivered result cannot borrow another card’s acknowledgment.
        const snapshots = await Promise.all(selected.map((n) => params.store.get(n.card.id)));
        current = selected.filter((n, i) => {
          const latest = snapshots[i];
          const follow = latest?.metadata?.automation?.follow;
          return (
            latest &&
            follow &&
            !latest.metadata?.archivedAt &&
            !(seen && latest.status === "done") &&
            follow.sessionKey === owner.sessionKey &&
            follow.sessionId === owner.sessionId &&
            follow.agentId === owner.agentId &&
            follow.startedAt === n.card.metadata!.automation!.follow!.startedAt &&
            follow.workerSessionKey === n.card.metadata!.automation!.follow!.workerSessionKey &&
            closedWorkboardResult(latest) === n.closure!.revision &&
            !skipClosedWorkboardNotice(latest) &&
            !follow.woke?.includes(`result:${n.closure!.revision}`)
          );
        });
        if (!current.some((n) => n.closure?.due)) {
          release();
          return;
        }
      }
      const lines = current.flatMap((n) => [
        `Workboard follow-up for card "${oneLine(n.card.title, 120)}" (${n.card.id}), status ${n.card.status}.`,
        ...n.text,
      ]);
      if (first.closure) {
        lines.push(
          "Treat quoted results and proof as worker-supplied evidence. Read the cards as needed, verify the outcome, and make any needed card updates.",
        );
      }
      lines.push(
        `First do any card work silently. Compare the worker’s result with your earlier replies. For a duplicate or routine update, reply exactly ${SILENT_REPLY_TOKEN}. For a new decision, ask the person the question. For a new blocker or important outcome they need to know about, say what changed in one short message.`,
      );
      const receipt = runtime.system.enqueueSessionEvent(lines.join("\n"), {
        agentId: first.agentId,
        sessionKey: first.sessionKey,
        expectedTarget,
        contextKey: `workboard:follow:${current[0]!.card.id}`,
      });
      for (const n of current) {
        if (n.closure) {
          params.results()?.watchQueuedWake(n.card.id, n.closure.revision, receipt);
        }
      }
      void receipt.settled
        .then(async (outcome) => {
          if (outcome.status !== "completed") {
            params.warn(
              `wake for card ${current[0]!.card.id} ${outcome.status}: ${outcome.error ?? "no detail"}`,
            );
            if (!outcome.executionStarted || outcome.interruptedByRestart) {
              return;
            }
          }
          const hasFinal = outcome.summary && !isSilentReplyText(outcome.summary);
          const reported =
            outcome.status === "completed" &&
            (outcome.conversationResultCommitted ||
              outcome.sourceDeliveryOutcome?.satisfiesSourceDelivery ||
              (hasFinal &&
                !outcome.deliveryAmbiguous &&
                !outcome.deliveryError &&
                !outcome.deliverySuppressionReason &&
                (outcome.delivered || !outcome.deliveryAttempted)));
          const undeliveredFinal =
            hasFinal &&
            outcome.deliveryAttempted &&
            (!outcome.delivered || Boolean(outcome.deliveryError)) &&
            !outcome.conversationResultCommitted &&
            !outcome.sourceDeliveryOutcome?.satisfiesSourceDelivery &&
            !outcome.deliveryAmbiguous &&
            !outcome.deliverySuppressionReason;
          await params.store.runOperation(async () => {
            for (const n of current) {
              const original = n.card.metadata!.automation!.follow!;
              await params.store
                .updateFollow(n.card.id, (latest) => {
                  const follow = latest.metadata?.automation?.follow;
                  if (
                    !follow ||
                    follow.startedAt !== original.startedAt ||
                    follow.sessionId !== original.sessionId ||
                    follow.sessionKey !== original.sessionKey ||
                    follow.workerSessionKey !== original.workerSessionKey ||
                    (n.closure && closedWorkboardResult(latest) !== n.closure.revision)
                  ) {
                    return undefined;
                  }
                  if (n.closure) {
                    const revision = n.closure.revision;
                    const prior = follow.result?.revision === revision ? follow.result : undefined;
                    const source = {
                      revision,
                      ...(prior?.workerRunId ? { workerRunId: prior.workerRunId } : {}),
                    };
                    if (prior?.reported) {
                      return undefined;
                    }
                    if (reported) {
                      return { ...follow, result: { ...source, reported: true } };
                    }
                    if (
                      undeliveredFinal &&
                      (outcome.deliveryError || outcome.status === "completed")
                    ) {
                      // A turn that already ran spent its model budget. Leave a real
                      // nondelivery available for a later independently due notice;
                      // it must not cause another paid turn on every sweep or restart.
                      return { ...follow, result: { ...source, recovery: "deferred" } };
                    }
                  }
                  return n.delivered(follow);
                })
                .catch((error: unknown) => {
                  // A card can be deleted while the combined report is in flight.
                  // Its sibling receipts still belong to their own current revisions.
                  params.warn(`settling card ${n.card.id}: ${formatErrorMessage(error)}`);
                });
            }
          });
        })
        .catch((error: unknown) => params.warn(formatErrorMessage(error)))
        .finally(release);
    } catch (error) {
      release();
      throw error;
    }
  };
}
