import type { WorkboardCard } from "@openclaw/workboard-contract";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";

type Listener = (id: string, card: WorkboardCard | undefined) => void;
const listeners = resolveGlobalSingleton<Map<string | object, Set<Listener>>>(
  Symbol.for("openclaw.workboard.assignmentCardChanges"),
  () => new Map(),
  (scopes) => scopes.clear(),
);

export function observeManagedCards(scope: string | object, listener: Listener) {
  const set = listeners.get(scope) ?? new Set<Listener>();
  set.add(listener);
  listeners.set(scope, set);
  return () => {
    set.delete(listener);
    if (!set.size) {
      listeners.delete(scope);
    }
  };
}

export function publishManagedCard(scope: string | object, id: string, card?: WorkboardCard) {
  for (const listener of listeners.get(scope) ?? []) {
    listener(id, card);
  }
}
