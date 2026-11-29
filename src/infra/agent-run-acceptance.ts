import { resolveGlobalSet } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

type AgentRunAcceptance = { sessionKey: string; runId: string; acceptedAt: number };
type AcceptanceListener = (event: AgentRunAcceptance) => void;

const listeners = resolveGlobalSet<AcceptanceListener>(
  Symbol.for("openclaw.agentRunAcceptance.listeners"),
  "close-and-restart",
);

/** An admitted physical run can wait before it emits any sequenced execution events. */
export function publishAgentRunAccepted(sessionKey: string, runId: string, acceptedAt: number) {
  if (listeners.size) {
    notifyListeners(listeners, { sessionKey, runId, acceptedAt });
  }
}

export function onAgentRunAccepted(listener: AcceptanceListener) {
  return registerListener(listeners, listener);
}
