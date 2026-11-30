import type { GatewaySessionRow } from "../../api/types.ts";
import { getWorkboardLifecycle } from "./lifecycle.ts";
import type { WorkboardCard, WorkboardHealthKey } from "./types.ts";

export function groupWorkboardCards<Key extends string>(
  cards: readonly WorkboardCard[],
  keys: readonly Key[],
  columnFor: (card: WorkboardCard) => Key,
) {
  const groups = new Map<Key, WorkboardCard[]>(keys.map((key) => [key, []]));
  for (const card of cards) {
    groups.get(columnFor(card))?.push(card);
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
