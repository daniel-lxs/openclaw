import { randomUUID } from "node:crypto";
import type {
  WorkboardAskKind,
  WorkboardCard,
  WorkboardReport,
} from "@openclaw/workboard-contract";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { oneLine } from "./follow-up-policy.js";
import { cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const MAX_ASKS = 10;

/** Only the orchestrator writes what the person sees; a worker cannot vouch for its own work. */
export async function reportWorkboardCard(params: {
  store: WorkboardStore;
  id: string;
  input: Record<string, unknown>;
  caller: OpenClawPluginToolContext | undefined;
}): Promise<WorkboardCard> {
  const { input, caller } = params;
  const sessionKey = caller?.sessionKey;
  const agentId = caller?.agentId;
  if (!sessionKey || !agentId) {
    throw new Error("workboard_report needs the calling agent session.");
  }
  const ask = asOptionalRecord(input.ask);
  const next = asOptionalRecord(input.next);
  const url = typeof next?.url === "string" ? next.url.trim() : "";
  if (next?.kind === "try" && !/^https?:\/\//i.test(url)) {
    throw new Error("next try needs an http(s) url the person can open.");
  }
  return await params.store.updateReport(params.id, (card) => {
    const previous = card.metadata?.automation?.report;
    const workers = [
      cardSessionKey(card),
      card.execution?.sessionKey,
      card.metadata?.automation?.follow?.workerSessionKey,
      card.metadata?.automation?.assignment?.workerSessionKey,
      ...(card.metadata?.attempts?.map((attempt) => attempt.sessionKey) ?? []),
    ];
    if (workers.includes(sessionKey)) {
      throw new Error("The card's worker cannot report to the person. Tell the orchestrator.");
    }
    if (previous && previous.by.sessionKey !== sessionKey) {
      throw new Error("Another orchestrator session reports this card.");
    }
    const asks = (previous?.asks ?? []).filter((entry) => entry.id !== input.withdraw);
    const text = typeof ask?.text === "string" ? oneLine(ask.text, 240) : "";
    if (text && !asks.some((entry) => entry.text === text)) {
      if (asks.length >= MAX_ASKS) {
        throw new Error("This card already has too many open asks.");
      }
      asks.push({
        id: randomUUID(),
        kind: ask!.kind as WorkboardAskKind,
        text,
        at: Date.now(),
      });
    }
    const verified = [
      ...new Set([
        ...(previous?.verified ?? []),
        ...(Array.isArray(input.verified) ? (input.verified as string[]) : []),
      ]),
    ].slice(-60);
    const line = typeof input.line === "string" ? oneLine(input.line, 240) : previous?.line;
    const step: WorkboardReport["next"] =
      next?.kind === "try"
        ? { kind: "try", url }
        : next?.kind === "merge_branch"
          ? { kind: "merge_branch" }
          : next?.kind === "none"
            ? undefined
            : previous?.next;
    return {
      by: { sessionKey, agentId },
      ...(line ? { line } : {}),
      ...(asks.length ? { asks } : {}),
      ...(step ? { next: step } : {}),
      ...(verified.length ? { verified } : {}),
      ...(previous?.acting ? { acting: true as const } : {}),
    };
  });
}

/** Asks whose yes hands the orchestrator something to carry out. */
const isGoAhead = (kind: WorkboardAskKind | undefined) =>
  kind === "merge" || kind === "ship" || kind === "post";

/** The person answered an ask, or used the next-step button when there is no ask id. */
export async function recordWorkboardAnswer(params: {
  store: WorkboardStore;
  id: string;
  askId: string | undefined;
  answer: string;
  accepted: boolean;
}): Promise<WorkboardCard> {
  const { askId, accepted } = params;
  const read = (card: WorkboardCard) => {
    const kind = card.metadata?.automation?.report?.asks?.find((ask) => ask.id === askId)?.kind;
    const approved = !askId || (accepted && isGoAhead(kind));
    const declined = !accepted && isGoAhead(kind);
    // Answering why work is blocked hands it back, just as approving a step does.
    const handedBack = approved || (card.status === "blocked" && kind === "question");
    return { approved, declined, handedBack };
  };
  return await params.store.updateReport(
    params.id,
    (card) => {
      const report = card.metadata?.automation?.report;
      if (!report) {
        throw new Error("Nothing is waiting on an answer for this item.");
      }
      const { approved, declined, handedBack } = read(card);
      const { next, asks: previous, acting, ...rest } = report;
      const asks = previous?.filter((ask) => ask.id !== askId);
      return {
        ...rest,
        line: oneLine(
          `You answered "${params.answer}". ${declined ? "Nothing happens until you ask." : "The orchestrator moves next."}`,
          240,
        ),
        ...(asks?.length ? { asks } : {}),
        // An approved merge or ship makes an earlier "merge the branch" offer stale.
        ...(next && !approved ? { next } : {}),
        ...(handedBack || (acting && !declined) ? { acting: true as const } : {}),
      };
    },
    // A finished card cannot be handed to a worker, so the same card is reopened for the work.
    // A blocked card whose question was answered no longer waits on the person either.
    (card) => {
      const { declined, handedBack } = read(card);
      return (handedBack && (card.status === "done" || card.status === "blocked")) ||
        (declined && card.status === "blocked")
        ? { status: "review" }
        : {};
    },
  );
}
