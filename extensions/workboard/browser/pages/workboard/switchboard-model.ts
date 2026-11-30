import type { QuestionRecord, SessionRow } from "@openclaw/gateway-protocol";
import {
  workboardCardPullRequestUrls,
  type WorkboardCard,
  type WorkboardProof,
} from "@openclaw/workboard-contract";

export const SWITCHBOARD_COLUMNS = ["parked", "needs", "working", "stalled", "done"] as const;
export type SwitchboardColumn = (typeof SWITCHBOARD_COLUMNS)[number];
export type SwitchboardTaskRow = SessionRow & { task: NonNullable<SessionRow["task"]> };
export type SwitchboardEntry = { key: string; at: number } & (
  | { kind: "card"; card: WorkboardCard }
  | { kind: "session"; row: SwitchboardTaskRow }
  | { kind: "question"; question: QuestionRecord }
);

// The store fills in these sentences when nobody gave a result or reason.
const PLACEHOLDER = /^Workboard card (?:completed\.|blocked\.|moved to \w+\.)$/;

function columnFor(card: WorkboardCard): SwitchboardColumn {
  const automation = card.metadata?.automation;
  if (automation?.report?.asks?.length) {
    return "needs";
  }
  if (card.status === "done") {
    return "done";
  }
  if (card.status === "blocked" || (card.status === "running" && card.metadata?.stale)) {
    return "stalled";
  }
  // An approved merge, ship or post reopens the same card in review.
  if (automation?.report?.acting || automation?.follow || card.status === "running") {
    return "working";
  }
  if (card.status === "review") {
    return "done";
  }
  return card.execution?.status === "running" ? "working" : "parked";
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
    const column = columnFor(card);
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
            status: entry.status,
            ...(url ? { url } : {}),
            verified: verified.has(entry.id),
          },
        ];
  });
  return { images, files, checks };
}
