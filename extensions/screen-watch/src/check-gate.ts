/** Bounds capture and decision work across watches. Waiters leave when their watch closes. */
export class CheckGate {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  async run<T>(limit: number, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    while (this.active >= limit) {
      if (signal.aborted) {
        // This waiter may have used up a release, so pass it on before leaving.
        this.wakeNext();
        signal.throwIfAborted();
      }
      await new Promise<void>((resolve) => {
        const release = () => {
          this.waiting.delete(release);
          signal.removeEventListener("abort", release);
          resolve();
        };
        this.waiting.add(release);
        signal.addEventListener("abort", release, { once: true });
      });
    }
    if (signal.aborted) {
      this.wakeNext();
      signal.throwIfAborted();
    }
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.wakeNext();
    }
  }

  private wakeNext(): void {
    this.waiting.values().next().value?.();
  }
}

/** The host promises to settle these, but a watch must never wait on that to be pausable. */
export async function settleWithin<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  ms: number,
): Promise<T> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("timed out waiting for the Gateway"));
        if (limit.aborted) {
          onAbort();
        }
        limit.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      limit.removeEventListener("abort", onAbort);
    }
  }
}
