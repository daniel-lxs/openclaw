import type { WorkboardCard, WorkboardStatus } from "@openclaw/workboard-contract";

export const SWITCHBOARD_COLUMNS = ["parked", "needs", "working", "stalled", "done"] as const;
export type SwitchboardColumn = (typeof SWITCHBOARD_COLUMNS)[number];
export type BoardColumnKey = `summary-${SwitchboardColumn}`;

export type CardBoardColumn = {
  key: BoardColumnKey;
  labelKey: string;
  createStatus?: WorkboardStatus;
  contains: (card: WorkboardCard) => boolean;
};

export function needsHumanAttention(card: WorkboardCard): boolean {
  return card.status === "blocked" || Boolean(card.metadata?.automation?.report?.asks?.length);
}

export function switchboardColumnForCard(card: WorkboardCard): SwitchboardColumn {
  const automation = card.metadata?.automation;
  if (needsHumanAttention(card)) {
    return "needs";
  }
  if (card.status === "done") {
    return "done";
  }
  if (card.status === "running" && card.metadata?.stale) {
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

export function cardColumnKey(card: WorkboardCard): BoardColumnKey {
  return `summary-${switchboardColumnForCard(card)}`;
}

const initialStatus: Record<SwitchboardColumn, WorkboardStatus | undefined> = {
  parked: "todo",
  needs: "blocked",
  working: "running",
  // A stalled run is observed, never manufactured by a drag or create action.
  stalled: undefined,
  done: "done",
};

export const CARD_BOARD_COLUMNS = SWITCHBOARD_COLUMNS.map((group): CardBoardColumn => ({
  key: `summary-${group}`,
  labelKey: `workboard.tasks.${group}`,
  createStatus: initialStatus[group],
  contains: (card) => switchboardColumnForCard(card) === group,
}));

export function statusForColumnDrop(
  column: CardBoardColumn,
  card: WorkboardCard,
): WorkboardStatus | undefined {
  // Reordering must preserve a card's actual workflow, including scheduled work and approvals.
  if (column.contains(card)) {
    return card.status;
  }
  const status = column.createStatus;
  return status && column.contains({ ...card, status }) ? status : undefined;
}
