import type { QuestionRecord, SessionRow } from "@openclaw/gateway-protocol";
import {
  workboardCardPullRequestUrls,
  type WorkboardCard,
  type WorkboardProof,
} from "@openclaw/workboard-contract";
import { t } from "../../i18n/index.ts";
import {
  switchboardColumnForCard,
  type SwitchboardColumn,
} from "../../lib/workboard/card-columns.ts";
import type { WorkboardAgentsList } from "./agent-filter.ts";
export type SwitchboardTaskRow = SessionRow & { task: NonNullable<SessionRow["task"]> };
export type SwitchboardEntry = { key: string; at: number } & (
  | { kind: "card"; card: WorkboardCard }
  | { kind: "session"; row: SwitchboardTaskRow }
  | { kind: "question"; question: QuestionRecord }
);

// The store fills in these sentences when nobody gave a result or reason.
const PLACEHOLDER = /^Workboard card (?:completed\.|blocked\.|moved to \w+\.)$/;

function reportingAgentId(card: WorkboardCard) {
  const automation = card.metadata?.automation;
  return (
    automation?.report?.by.agentId ?? automation?.assignment?.agentId ?? automation?.follow?.agentId
  );
}

// Older cards can predate assignment records. Recognize the configured Orchestrator
// or a renamed Home agent that has coordinated work on this board.
export function findHomeOrchestrator(
  roster: WorkboardAgentsList | null,
  cards: readonly WorkboardCard[],
) {
  if (!roster) {
    return null;
  }
  const home = roster.agents.find((agent) => agent.id === roster.defaultId);
  const named = [home?.name, home?.identity?.name, roster.defaultId].some(
    (name) => name?.toLowerCase() === "orchestrator",
  );
  return named || cards.some((card) => reportingAgentId(card) === roster.defaultId)
    ? roster.defaultId
    : null;
}

export function isOrchestratorCard(card: WorkboardCard, homeOrchestratorId?: string | null) {
  return Boolean(
    reportingAgentId(card) ||
    (homeOrchestratorId && (!card.agentId || card.agentId === homeOrchestratorId)),
  );
}

// Older handoffs included routing keys in the result itself. Keep the surrounding account of the work.
export function reportText(value: string) {
  return value
    .replace(/\bworker session:\s*agent:[\w:-]+\.?\s*/gi, "")
    .replace(/\bworker session\s+agent:[\w:-]+/gi, t("workboard.report.worker"))
    .replace(/\bagent:[\w-]+:[\w:-]+/gi, t("workboard.report.conversation"))
    .replace(
      /\b(proof|artifact|attachment|card|run|session)(?:\s+(?:ID|key))?[:#]?\s+\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
      "$1",
    )
    .trim();
}

export function cardStatusLine(card: WorkboardCard): string | undefined {
  const reported = card.metadata?.automation?.report?.line;
  if (reported) {
    return reported;
  }
  if (card.status === "running" && card.metadata?.stale) {
    return card.metadata.stale.reason;
  }
  const finished = card.status === "done" || card.status === "review";
  if (!finished && card.status !== "blocked") {
    return undefined;
  }
  const message = card.metadata?.notifications?.findLast(
    (event) => event.kind === (finished ? "completed" : "failed"),
  )?.message;
  return (
    (finished ? card.metadata?.automation?.summary : card.metadata?.workerProtocol?.detail) ??
    (message && !PLACEHOLDER.test(message) ? message : undefined)
  );
}

export function buildSwitchboard(
  cards: readonly WorkboardCard[],
  sessions: readonly SwitchboardTaskRow[],
  questions: readonly QuestionRecord[],
) {
  const columns: Record<SwitchboardColumn, SwitchboardEntry[]> = {
    parked: [],
    needs: [],
    working: [],
    stalled: [],
    done: [],
  };
  // Sessions a card already stands for, archived cards included, are not listed twice.
  const covered = new Set<string>();
  const orchestrators = new Set<string>();
  const asking = new Set<string>();
  for (const card of cards) {
    const automation = card.metadata?.automation;
    for (const key of [
      card.sessionKey,
      card.execution?.sessionKey,
      automation?.follow?.workerSessionKey,
      automation?.assignment?.workerSessionKey,
      // A replaced or failed worker is still this card's work, not a second item.
      ...(card.metadata?.attempts?.map((attempt) => attempt.sessionKey) ?? []),
    ]) {
      if (key) {
        covered.add(key);
      }
    }
    const orchestrator = automation?.report?.by.sessionKey ?? automation?.assignment?.sessionKey;
    if (orchestrator) {
      orchestrators.add(orchestrator);
    }
    if (card.metadata?.archivedAt) {
      continue;
    }
    const column = switchboardColumnForCard(card);
    if (orchestrator && column === "needs") {
      asking.add(orchestrator);
    }
    columns[column].push({ kind: "card", key: `card:${card.id}`, at: card.updatedAt, card });
  }
  for (const row of sessions) {
    const { state, seen, updatedAt } = row.task;
    // A waiting orchestrator with nothing listed for the person must not go unnoticed.
    const listed = orchestrators.has(row.key) && (state !== "waiting" || asking.has(row.key));
    if (covered.has(row.key) || listed || state === "dropped" || (state === "done" && seen)) {
      continue;
    }
    let column: SwitchboardColumn = "working";
    if (state === "waiting") {
      column = "needs";
    } else if (state === "done" || state === "parked") {
      column = state;
    } else if (
      row.status === "failed" ||
      row.status === "interrupted" ||
      row.status === "killed" ||
      row.status === "timeout"
    ) {
      column = "stalled";
    }
    columns[column].push({
      kind: "session",
      key: `session:${row.agentId}:${row.key}`,
      at: updatedAt,
      row,
    });
  }
  for (const question of questions) {
    columns.needs.push({
      kind: "question",
      key: `question:${question.id}`,
      at: question.createdAtMs,
      question,
    });
  }
  for (const entries of Object.values(columns)) {
    entries.sort((left, right) => right.at - left.at);
  }
  return columns;
}

export type SwitchboardProof = {
  images: Array<{ id: string; caption: string; mimeType: string; verified: boolean }>;
  files: Array<{
    id: string;
    caption: string;
    verified: boolean;
    status?: "passed" | "failed" | "skipped";
  }>;
  checks: Array<{
    id: string;
    label: string;
    note?: string;
    status: "passed" | "failed" | "skipped" | "unknown";
    url?: string;
    verified: boolean;
  }>;
};

export function cardProof(card: WorkboardCard): SwitchboardProof {
  const metadata = card.metadata;
  const verified = new Set(metadata?.automation?.report?.verified);
  const proof = metadata?.proof ?? [];
  const attachments = metadata?.attachments ?? [];
  const uniqueProofs = new Map<string, WorkboardProof | undefined>();
  for (const entry of proof) {
    if (entry.label) {
      uniqueProofs.set(entry.label, uniqueProofs.has(entry.label) ? undefined : entry);
    }
  }
  const captions = new Set<string>();
  for (const attachment of attachments) {
    const caption = attachment.note || attachment.fileName;
    if (captions.has(caption)) {
      uniqueProofs.delete(caption);
    }
    captions.add(caption);
  }
  const groupedChecks = new Set<string>();
  const images: SwitchboardProof["images"] = [];
  const files: SwitchboardProof["files"] = [];
  const pullUrls = workboardCardPullRequestUrls(card);
  for (const attachment of attachments) {
    const caption = attachment.note || attachment.fileName;
    const item = { id: attachment.id, caption, verified: verified.has(attachment.id) };
    const related = uniqueProofs.get(caption);
    // Captions group presentation only. Repeated labels or differing verification need separate rows.
    const grouped = related && verified.has(related.id) === item.verified ? related : undefined;
    if (grouped) {
      groupedChecks.add(grouped.id);
    }
    if (attachment.mimeType && /^image\/(?:gif|jpeg|png|webp)$/.test(attachment.mimeType)) {
      images.push({ ...item, mimeType: attachment.mimeType });
    } else {
      const status = grouped?.status;
      files.push(status && status !== "unknown" ? { ...item, status } : item);
    }
  }
  const checks = proof.flatMap((entry) => {
    const label = entry.label || entry.command || entry.note;
    const url = entry.url && /^https?:\/\//i.test(entry.url) ? entry.url : undefined;
    const name = label || url;
    // A screenshot speaks for its entry, and a pull request has its own row.
    const shownElsewhere =
      groupedChecks.has(entry.id) || (url && pullUrls.some((pull) => url.startsWith(pull)));
    return !name || shownElsewhere
      ? []
      : [
          {
            id: entry.id,
            label: name,
            ...(entry.note && entry.note !== name ? { note: entry.note } : {}),
            status: entry.status,
            ...(url ? { url } : {}),
            verified: verified.has(entry.id),
          },
        ];
  });
  return { images, files, checks };
}
