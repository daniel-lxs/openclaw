const MAX_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;

/**
 * The interval is a target between observation starts, so a slow check is followed
 * straight away by one check, never by a backlog of the slots it missed.
 */
export function nextCheckAtMs(params: {
  startedAtMs: number | undefined;
  settledAtMs: number;
  intervalMs: number;
}): number {
  return params.startedAtMs === undefined
    ? params.settledAtMs
    : Math.max(params.settledAtMs, params.startedAtMs + params.intervalMs);
}

/** Probes of an unavailable window slow down, but never run faster than the watch asked. */
export function unavailableIntervalMs(intervalMs: number, failures: number): number {
  const backoff = Math.min(MAX_UNAVAILABLE_BACKOFF_MS, 5000 * 2 ** Math.max(0, failures - 1));
  return Math.max(intervalMs, backoff);
}
