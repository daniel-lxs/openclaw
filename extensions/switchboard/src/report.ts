import { randomUUID } from "node:crypto";
import type {
  SwitchboardAsk,
  SwitchboardConversation,
  SwitchboardReport,
  SwitchboardReportAction,
} from "./contract.js";
import type { ReportEdit } from "./operations.js";

/** Keep a live reply addressed to the conversation that offered it, even when another conversation continues the card. */
export function editReport(
  previous: SwitchboardReport | undefined,
  input: ReportEdit,
  by: SwitchboardConversation,
  now: number,
): SwitchboardReport {
  const priorDestination = previous?.by.sessionKey !== by.sessionKey ? previous?.by : undefined;
  const retainDestination = <T extends { by?: SwitchboardConversation }>(item: T): T =>
    priorDestination && !item.by ? { ...item, by: priorDestination } : item;
  const oldActions = previous?.actions?.map((action) =>
    "reply" in action ? retainDestination(action) : action,
  );
  const actions =
    input.actions?.map((offer): SwitchboardReportAction => {
      const existing = oldActions?.find(
        (action) =>
          action.label === offer.label &&
          ("reply" in action && "reply" in offer
            ? action.reply === offer.reply
            : "url" in action && "url" in offer && action.url === offer.url),
      );
      return existing ?? { id: randomUUID(), ...offer };
    }) ?? oldActions;
  if (actions && new Set(actions.map((action) => action.label)).size !== actions.length) {
    throw new Error("Give each Switchboard action a distinct label.");
  }
  const asks: SwitchboardAsk[] = (previous?.asks ?? [])
    .filter((ask) => ask.id !== input.withdraw)
    .map(retainDestination);
  if (
    input.ask &&
    !asks.some((ask) => ask.text === input.ask?.text && ask.kind === input.ask.kind)
  ) {
    asks.push({ id: randomUUID(), at: now, ...input.ask });
  }
  const next = input.next?.kind === "none" ? undefined : (input.next ?? previous?.next);
  const verified = [...new Set([...(previous?.verified ?? []), ...(input.verified ?? [])])];
  return {
    by,
    ...(input.line !== undefined || previous?.line !== undefined
      ? { line: input.line ?? previous?.line }
      : {}),
    ...(asks.length ? { asks } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(next ? { next } : {}),
    ...(verified.length ? { verified } : {}),
  };
}
