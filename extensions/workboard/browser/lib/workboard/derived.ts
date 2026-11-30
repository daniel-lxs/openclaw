import type { GatewaySessionRow } from "../../api/types.ts";
import { CARD_BOARD_COLUMNS, cardColumnKey, type BoardColumnKey } from "./card-columns.ts";
import { getWorkboardLifecycle } from "./lifecycle.ts";
import type { WorkboardCard, WorkboardHealthKey } from "./types.ts";

export function groupWorkboardCards(cards: readonly WorkboardCard[]) {
  const groups = new Map<BoardColumnKey, WorkboardCard[]>(
    CARD_BOARD_COLUMNS.map(({ key }) => [key, []]),
  );
  for (const card of cards) {
    groups.get(cardColumnKey(card))!.push(card);
  }
  // Each workflow status has its own positions; interleave them in the combined column.
  for (const group of groups.values()) {
    group.sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
  }
  return groups;
}

function hasWorkboardProofEvidence(card: WorkboardCard): boolean {
  return Boolean(
    card.metadata?.proof?.length ||
    card.metadata?.artifacts?.length ||
    card.metadata?.attachments?.length,
  );
}

export function workboardCardMatchesHealthKey(
  card: WorkboardCard,
  key: WorkboardHealthKey,
  sessions: readonly GatewaySessionRow[],
): boolean {
  switch (key) {
    case "stale":
      return Boolean(card.metadata?.stale || getWorkboardLifecycle(card, sessions).state === key);
    case "missingProof":
      return card.status === "done" && !hasWorkboardProofEvidence(card);
  }
  return false;
}
