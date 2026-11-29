import type { OperationalRunInstanceRef } from "../../agents/operational-run-instance.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const { producers, wakes } = resolveGlobalSingleton(
  Symbol.for("openclaw.workboard.eventAuthority"),
  () => ({
    producers: new WeakMap<object, () => void>(),
    wakes: new WeakMap<OperationalRunInstanceRef, () => void>(),
  }),
);

/** Minted only by the installed Workboard record's host event adapter. */
export function captureWorkboardEventProducer(assertCurrent: () => void): object {
  const producer = Object.freeze({});
  producers.set(producer, assertCurrent);
  return producer;
}

/** Public reply options and copied producer objects carry no executable run binding. */
export function bindWorkboardEventAuthority(
  run: OperationalRunInstanceRef,
  producer: object | undefined,
) {
  const assertCurrent = producer && producers.get(producer);
  if (assertCurrent) {
    assertCurrent();
    wakes.set(run, assertCurrent);
  }
}

export function readWorkboardEventAuthority(run: OperationalRunInstanceRef) {
  return wakes.get(run);
}
