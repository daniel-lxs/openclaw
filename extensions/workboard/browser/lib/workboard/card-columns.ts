import type { WorkboardCard, WorkboardStatus } from "@openclaw/workboard-contract";

export const SWITCHBOARD_COLUMNS = ["parked", "needs", "working", "stalled", "done"] as const;
export type SwitchboardColumn = (typeof SWITCHBOARD_COLUMNS)[number];
export type BoardColumnKey = WorkboardStatus | `summary-${SwitchboardColumn}`;

export type CardBoardColumn = {
  key: BoardColumnKey;
  labelKey: string;
  createStatus?: WorkboardStatus;
  contains: (card: WorkboardCard) => boolean;
};

export function switchboardColumnForCard(card: WorkboardCard): SwitchboardColumn {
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

export function allBoardsColumnKey(card: WorkboardCard): BoardColumnKey {
  return `summary-${switchboardColumnForCard(card)}`;
}

const initialStatus: Record<SwitchboardColumn, WorkboardStatus | undefined> = {
  parked: "todo",
  // A request can only come from a real orchestrator ask.
  needs: undefined,
  working: "running",
  stalled: "blocked",
  done: "done",
};

export const ALL_BOARDS_COLUMNS = SWITCHBOARD_COLUMNS.map((group): CardBoardColumn => ({
  key: `summary-${group}`,
  labelKey: `workboard.tasks.${group}`,
  createStatus: initialStatus[group],
  contains: (card) => switchboardColumnForCard(card) === group,
}));

export function statusColumn(status: WorkboardStatus): CardBoardColumn {
  return {
    key: status,
    labelKey: `workboard.status.${status}`,
    createStatus: status,
    contains: (card) => card.status === status,
  };
}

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
