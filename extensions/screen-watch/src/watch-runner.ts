import type { DecisionOutcomeV2 } from "openclaw/plugin-sdk/decisions";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { settleWithin, type CheckGate } from "./check-gate.js";
import {
  buildConditionBatch,
  readClassification,
  SCREEN_WATCH_DECISION_PURPOSE,
  SCREEN_WATCH_RUBRIC_VERSION,
  type Classification,
} from "./classify.js";
import {
  SCREEN_WATCH_CAPTURE_COMMAND,
  UNAVAILABLE_REASONS,
  type CaptureParams,
  type CapturePayload,
  type TileBaseline,
  type UnavailableReason,
} from "./protocol.js";
import { nextCheckAtMs, unavailableIntervalMs } from "./schedule.js";
import type { ScreenWatchDeps, WatchRecord } from "./service.js";

const CAPTURE_TIMEOUT_MS = 25_000;
const NODE_LIST_TIMEOUT_MS = 10_000;
const WAKE_ADMISSION_TIMEOUT_MS = 15_000;
const MAX_RECENT_CHECKS = 32;
const CADENCE_DEGRADED_RATIO = 1.5;
const DEGRADED_UNSURE_STREAK = 3;
// A gap shorter than this is ordinary jitter, not coverage the agent should hear about.
const MIN_REPORTED_GAP_MS = 60_000;
// Wakes start with the owning agent's main session, as the design scopes them.
const WAKE_SESSION_KEY = "main";

type CheckOutcome =
  | "aborted"
  | "baseline"
  | "condition_absent"
  | "condition_still_holds"
  | "consent_required"
  | "decision_unavailable"
  | "delivery_failed"
  | "event"
  | "unavailable"
  | "unchanged"
  | "unsure";

type RecentCheck = {
  at: string;
  outcome: CheckOutcome;
  durationMs: number;
  changedTiles?: number;
  classification?: Classification;
  detail?: string;
};

function withOwedEvent(record: WatchRecord, eventId: string | undefined): WatchRecord {
  const { owedEventId: _settled, ...rest } = record;
  return eventId === undefined ? rest : { ...rest, owedEventId: eventId };
}

export function unwrapNodePayload(raw: unknown): unknown {
  const envelope = raw as { payload?: unknown; payloadJSON?: string | null } | null | undefined;
  if (envelope?.payload && typeof envelope.payload === "object") {
    return envelope.payload;
  }
  return typeof envelope?.payloadJSON === "string" ? JSON.parse(envelope.payloadJSON) : undefined;
}

export /** One watch. It owns at most one pending check and at most one running check. */
class WatchRunner {
  private scope: PluginServiceSchedulerV1 | undefined;
  private running = false;
  private nextAtMs: number | undefined;
  private lastStartMs: number | undefined;
  private cadenceMs: number | undefined;
  /** Image baseline. It moves only when a frame has been reliably classified. */
  private baseline: TileBaseline | undefined;
  /** Last reliable answer. Undefined until a first frame establishes one, without firing. */
  private holds: boolean | undefined;
  /** Set by one reliable `absent` while holding; a second confirms the condition cleared. */
  private clearing = false;
  /** A transition whose wake was refused. It survives a rebaseline until delivered. */
  private get wakeOwed(): boolean {
    return this.record.owedEventId !== undefined;
  }
  private refusals = 0;
  /** Bumped by every rebaseline, so an answer about the old condition is dropped. */
  private baselineEpoch = 0;
  private unavailable: { reason: string; sinceMs: number; failures: number } | undefined;
  private unsureStreak = 0;
  private lastObservationAtMs: number | undefined;
  private route: { provider: string; model: string } | undefined;
  private lastDelivery: string | undefined;
  private readonly recent: RecentCheck[] = [];
  private readonly counters = {
    checks: 0,
    unchanged: 0,
    decisions: 0,
    events: 0,
    deliveryFailures: 0,
    overlappingChecks: 0,
  };

  constructor(
    public record: WatchRecord,
    private readonly deps: ScreenWatchDeps,
    private readonly gate: CheckGate,
  ) {}

  start(): void {
    this.scope = this.deps.scheduler.scope();
    this.lastStartMs = undefined;
    this.cadenceMs = undefined;
    this.rebaseline();
    this.scheduleNext(this.deps.scheduler.now());
  }

  /** Aborts a running check and joins it, so nothing from it can upload or wake afterwards. */
  async close(): Promise<void> {
    const scope = this.scope;
    this.scope = undefined;
    this.nextAtMs = undefined;
    scope?.beginClose();
    await scope?.stop();
  }

  /** While a check runs its settlement picks the change up, so checks never overlap. */
  retime(): void {
    // Cadence is measured against the target, so the old target's gaps no longer count.
    this.cadenceMs = undefined;
    if (this.scope && !this.running) {
      this.scheduleNext(this.deps.scheduler.now());
    }
  }

  rebaseline(): void {
    this.baselineEpoch += 1;
    this.baseline = undefined;
    this.holds = undefined;
    this.clearing = false;
  }

  /** A new condition is a new question, so a wake owed to the old one is dropped. */
  rebaselineForNewCondition(): void {
    this.record = withOwedEvent(this.record, undefined);
    this.refusals = 0;
    this.rebaseline();
  }

  private scheduleNext(settledAtMs: number): void {
    const scope = this.scope;
    if (!scope || scope.signal.aborted) {
      return;
    }
    // Each retry of a refused event uploads a frame, so it backs off like an outage.
    const failures = this.unavailable?.failures ?? this.refusals;
    const intervalMs =
      failures > 0
        ? unavailableIntervalMs(this.record.intervalMs, failures)
        : this.record.intervalMs;
    const atMs = nextCheckAtMs({ startedAtMs: this.lastStartMs, settledAtMs, intervalMs });
    this.nextAtMs = atMs;
    scope.schedule({ id: "check", atMs, run: () => this.runCheck(scope) });
  }

  private async runCheck(scope: PluginServiceSchedulerV1): Promise<void> {
    if (this.running) {
      this.counters.overlappingChecks += 1;
      return;
    }
    this.running = true;
    this.nextAtMs = undefined;
    const startedAtMs = this.deps.scheduler.now();
    if (this.lastStartMs !== undefined) {
      const sinceLast = startedAtMs - this.lastStartMs;
      this.cadenceMs =
        this.cadenceMs === undefined ? sinceLast : this.cadenceMs * 0.7 + sinceLast * 0.3;
    }
    this.lastStartMs = startedAtMs;
    this.counters.checks += 1;
    try {
      const { signal } = scope;
      const limit = this.deps.config().maxConcurrentChecks;
      const result = await this.gate.run(limit, signal, () => this.observe(signal));
      this.remember(startedAtMs, result);
    } catch (err) {
      if (scope.signal.aborted) {
        this.remember(startedAtMs, { outcome: "aborted" });
      } else {
        const detail = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn(`screen-watch ${this.record.id}: check failed: ${detail}`);
        this.markUnavailable("capture_failed");
        this.remember(startedAtMs, { outcome: "unavailable", detail });
      }
    } finally {
      this.running = false;
      this.scheduleNext(this.deps.scheduler.now());
    }
  }

  private remember(startedAtMs: number, result: Omit<RecentCheck, "at" | "durationMs">): void {
    const now = this.deps.scheduler.now();
    const entry: RecentCheck = {
      at: new Date(startedAtMs).toISOString(),
      durationMs: now - startedAtMs,
      ...result,
    };
    this.recent.push(entry);
    this.recent.splice(0, Math.max(0, this.recent.length - MAX_RECENT_CHECKS));
    this.deps.logger.info(`screen-watch ${this.record.id}: ${JSON.stringify(entry)}`);
  }

  private async capture(signal: AbortSignal): Promise<CapturePayload> {
    const { record } = this;
    const params: CaptureParams = {
      windowId: record.windowId,
      expectedBundleId: record.bundleId,
      ...(record.crop ? { crop: record.crop } : {}),
      ...(record.masks ? { masks: record.masks } : {}),
      includeImage: this.deps.config().allowScreenshotEgress,
      ...(record.captureHidden ? { captureHidden: true } : {}),
      ...(this.baseline ? { baseline: this.baseline } : {}),
    };
    return await this.invokeCapture(params, signal);
  }

  private async invokeCapture(params: CaptureParams, signal: AbortSignal) {
    const invoked = await this.deps.invokeNode({
      nodeId: this.record.nodeId,
      command: SCREEN_WATCH_CAPTURE_COMMAND,
      params,
      timeoutMs: CAPTURE_TIMEOUT_MS,
      signal,
    });
    return unwrapNodePayload(invoked) as CapturePayload;
  }

  /** The frame a draft run reads. It takes no baseline, so it never affects detection. */
  async readFrame(signal: AbortSignal): Promise<{ mime: string; base64: string }> {
    const { record } = this;
    if (record.paused) {
      throw new Error("This watch is paused");
    }
    if (!this.deps.config().allowScreenshotEgress) {
      throw new Error("Sending screenshots to a model is not allowed on this Gateway");
    }
    const crop = record.readCrop ?? record.crop;
    const frame = await this.invokeCapture(
      {
        windowId: record.windowId,
        expectedBundleId: record.bundleId,
        includeImage: true,
        ...(crop ? { crop } : {}),
        ...(record.masks ? { masks: record.masks } : {}),
        ...(record.captureHidden ? { captureHidden: true } : {}),
      },
      signal,
    );
    if (frame?.status !== "ok" || !frame.changed || !frame.image) {
      throw new Error(`Window unavailable: ${frame?.status === "ok" ? "no frame" : frame?.reason}`);
    }
    // Consent can go while the capture runs, and a tool result goes straight to a model.
    if (!this.deps.config().allowScreenshotEgress) {
      throw new Error("Sending screenshots to a model is not allowed on this Gateway");
    }
    return frame.image;
  }

  private async nodeConnected(signal: AbortSignal): Promise<boolean> {
    const nodes = await settleWithin(this.deps.listNodes(), signal, NODE_LIST_TIMEOUT_MS);
    return nodes.some(
      (node) =>
        node.nodeId === this.record.nodeId && node.commands?.includes(SCREEN_WATCH_CAPTURE_COMMAND),
    );
  }

  private markUnavailable(reason: UnavailableReason): void {
    const failures = (this.unavailable?.failures ?? 0) + 1;
    this.unavailable = {
      reason,
      sinceMs: this.unavailable?.sinceMs ?? this.deps.scheduler.now(),
      failures,
    };
    // What was on screen during the gap is unknown, so recovery starts a new baseline.
    this.rebaseline();
  }

  /** Rebaselines silently, but tells the agent once that it could not see for a while. */
  private markAvailable(): void {
    const gap = this.unavailable;
    this.unavailable = undefined;
    const now = this.deps.scheduler.now();
    if (!gap || now - gap.sinceMs < MIN_REPORTED_GAP_MS) {
      return;
    }
    const seconds = Math.round((now - gap.sinceMs) / 1000);
    this.deps.note(
      `Screen watch "${this.record.name}" could not see its window for ${seconds} seconds (${gap.reason}). Events in that gap may have been missed.`,
      {
        agentId: this.record.agentId,
        sessionKey: WAKE_SESSION_KEY,
        contextKey: `screen-watch:${this.record.id}:gap:${gap.sinceMs}`,
      },
    );
  }

  private async observe(signal: AbortSignal): Promise<Omit<RecentCheck, "at" | "durationMs">> {
    if (!(await this.nodeConnected(signal))) {
      this.markUnavailable("node_disconnected");
      return { outcome: "unavailable", detail: "node_disconnected" };
    }
    signal.throwIfAborted();
    const frame = await this.capture(signal);
    signal.throwIfAborted();
    if (!frame || frame.status !== "ok") {
      // A node is a remote peer, and this reason can end up in front of the agent.
      const reason = UNAVAILABLE_REASONS.has(frame?.reason ?? "")
        ? frame!.reason
        : "capture_failed";
      this.markUnavailable(reason);
      return { outcome: "unavailable", detail: reason };
    }
    this.markAvailable();
    this.lastObservationAtMs = this.deps.scheduler.now();
    if (!frame.changed) {
      // The change that started a clear went away, so that answer was about nothing lasting.
      this.clearing = false;
      this.counters.unchanged += 1;
      return { outcome: "unchanged", changedTiles: 0 };
    }

    // Consent and scope are rechecked after the capture's await, right before egress.
    const config = this.deps.config();
    if (!config.allowScreenshotEgress || !frame.image) {
      return { outcome: "consent_required", changedTiles: frame.changedTiles };
    }
    signal.throwIfAborted();
    this.counters.decisions += 1;
    const { baselineEpoch } = this;
    const staleCheck = () => baselineEpoch !== this.baselineEpoch;
    let outcome: DecisionOutcomeV2;
    try {
      outcome = await this.deps.evaluate(buildConditionBatch(this.record.condition, frame.image), {
        agentId: this.record.agentId,
        purpose: SCREEN_WATCH_DECISION_PURPOSE,
        rubricVersion: SCREEN_WATCH_RUBRIC_VERSION,
        timeoutMs: config.decisionTimeoutMs,
        signal,
      });
    } catch (err) {
      signal.throwIfAborted();
      // Says nothing about the window, so it must not cost a baseline or a transition.
      const detail = err instanceof Error ? err.message : String(err);
      return { outcome: "decision_unavailable", changedTiles: frame.changedTiles, detail };
    }
    signal.throwIfAborted();
    if (staleCheck()) {
      return { outcome: "aborted", detail: "condition changed during the check" };
    }
    // Withdrawn consent ends the watch's effects too, not only its uploads.
    if (!this.deps.config().allowScreenshotEgress) {
      return { outcome: "consent_required", changedTiles: frame.changedTiles };
    }
    const decided = readClassification(outcome, config.minConfidence);
    if (decided.status === "unavailable") {
      return {
        outcome: "decision_unavailable",
        changedTiles: frame.changedTiles,
        detail: decided.reason,
      };
    }
    this.route = { provider: decided.provider, model: decided.model };
    const { classification } = decided;
    const changedTiles = frame.changedTiles;
    if (classification === "unsure") {
      // Neither baseline moves, so the same change is looked at again next check.
      this.unsureStreak += 1;
      return { outcome: "unsure", changedTiles, classification };
    }
    this.unsureStreak = 0;

    const holdsNow = classification === "holds";
    const previously = this.holds;
    if (previously === true && !holdsNow && !this.clearing) {
      // One misread frame must not re-arm a badge that never left, which would wake twice.
      // The baseline stays, so the next check asks about this same change again.
      this.clearing = true;
      return { outcome: "unsure", changedTiles, classification, detail: "confirming it cleared" };
    }
    this.clearing = false;
    const transition = holdsNow && (previously === false || this.wakeOwed);
    if (transition) {
      const delivered = await this.fire(signal);
      signal.throwIfAborted();
      if (staleCheck()) {
        return { outcome: "aborted", detail: "condition changed during the wake" };
      }
      if (!delivered) {
        // Both baselines stay put, so the next check sees this transition again.
        this.refusals += 1;
        return { outcome: "delivery_failed", changedTiles, classification };
      }
    }
    if (this.wakeOwed && !holdsNow) {
      this.lastDelivery = "dropped: the condition cleared before it could be handed over";
    }
    await this.settleOwedEvent(undefined);
    this.refusals = 0;
    this.baseline = frame.next;
    this.holds = holdsNow;
    if (transition) {
      return { outcome: "event", changedTiles, classification };
    }
    if (previously === undefined) {
      return { outcome: "baseline", changedTiles, classification };
    }
    return {
      outcome: holdsNow ? "condition_still_holds" : "condition_absent",
      changedTiles,
      classification,
    };
  }

  private async fire(signal: AbortSignal): Promise<boolean> {
    const { record } = this;
    // Stored until delivered: one id across retries, and a restart cannot lose the event.
    const eventId = record.owedEventId ?? `${record.id}-${this.deps.scheduler.now()}`;
    await this.settleOwedEvent(eventId);
    // Built only from what the subscriber wrote: the decision model returns labels, and
    // the app's own name is left out, so nothing from the watched app reaches the prompt.
    const text = [
      `Screen watch "${record.name}" saw the event it was waiting for.`,
      `Event: ${record.condition}`,
      `Observed: ${new Date(this.deps.scheduler.now()).toISOString()}.`,
    ].join("\n");
    if (record.draftJobId) {
      return await this.fireDraft(record.draftJobId, eventId, signal);
    }
    let accepted: { ok: true } | { ok: false; error: string };
    let receipt: ReturnType<ScreenWatchDeps["wake"]> | undefined;
    try {
      receipt = this.deps.wake(text, {
        agentId: record.agentId,
        sessionKey: WAKE_SESSION_KEY,
        contextKey: `screen-watch:event:${eventId}`,
      });
      accepted = await settleWithin(receipt.accepted, signal, WAKE_ADMISSION_TIMEOUT_MS);
    } catch (err) {
      receipt?.cancel?.();
      accepted = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!accepted.ok) {
      this.counters.deliveryFailures += 1;
      this.lastDelivery = `rejected: ${accepted.error}`;
      this.deps.logger.warn(`screen-watch ${record.id}: wake rejected: ${accepted.error}`);
      return false;
    }
    this.counters.events += 1;
    this.lastDelivery = "accepted";
    // The agent's turn can run far longer than the interval, so no check waits on it.
    receipt?.settled.then(
      (settled) => {
        this.lastDelivery = settled.error ? `${settled.status}: ${settled.error}` : settled.status;
      },
      (err: unknown) => {
        this.lastDelivery = `failed: ${err instanceof Error ? err.message : String(err)}`;
      },
    );
    this.record = { ...this.record, lastEventAtMs: this.deps.scheduler.now() };
    await this.deps.store.register(record.id, this.record);
    return true;
  }

  /** Same retry contract as a wake: a refused hand-off keeps the transition owed. */
  private async settleOwedEvent(eventId: string | undefined): Promise<void> {
    if (this.record.owedEventId !== eventId) {
      this.record = withOwedEvent(this.record, eventId);
      await this.deps.store.register(this.record.id, this.record);
    }
  }

  noteDraftRefused(problem: string): void {
    this.counters.deliveryFailures += 1;
    this.lastDelivery = `refused: ${problem}`;
  }

  private async fireDraft(jobId: string, eventId: string, signal: AbortSignal): Promise<boolean> {
    const { id } = this.record;
    try {
      await settleWithin(
        this.deps.triggerDraft({ jobId, watchId: id, eventId }),
        signal,
        WAKE_ADMISSION_TIMEOUT_MS,
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.counters.deliveryFailures += 1;
      this.lastDelivery = `rejected: ${error}`;
      this.deps.logger.warn(`screen-watch ${id}: draft run refused: ${error}`);
      return false;
    }
    this.counters.events += 1;
    this.lastDelivery = "draft run queued";
    this.record = { ...this.record, lastEventAtMs: this.deps.scheduler.now() };
    await this.deps.store.register(id, this.record);
    return true;
  }

  status() {
    const { record, counters, unavailable } = this;
    const degraded =
      this.unsureStreak >= DEGRADED_UNSURE_STREAK ||
      (this.cadenceMs ?? 0) > record.intervalMs * CADENCE_DEGRADED_RATIO;
    return {
      id: record.id,
      name: record.name,
      app: record.app,
      windowId: record.windowId,
      nodeId: record.nodeId,
      agentId: record.agentId,
      condition: record.condition,
      ...(record.draftJobId ? { draftJobId: record.draftJobId } : {}),
      captureHidden: record.captureHidden === true,
      state: record.paused
        ? "paused"
        : unavailable
          ? "unavailable"
          : this.holds === undefined
            ? "baselining"
            : degraded
              ? "degraded"
              : "watching",
      ...(unavailable
        ? {
            unavailableReason: unavailable.reason,
            unavailableSince: new Date(unavailable.sinceMs).toISOString(),
          }
        : {}),
      conditionHolds: this.holds ?? null,
      targetIntervalSeconds: record.intervalMs / 1000,
      actualIntervalSeconds:
        this.cadenceMs === undefined ? null : Math.round(this.cadenceMs / 100) / 10,
      checkRunning: this.running,
      nextCheckAt: this.nextAtMs === undefined ? null : new Date(this.nextAtMs).toISOString(),
      lastObservationAt:
        this.lastObservationAtMs === undefined
          ? null
          : new Date(this.lastObservationAtMs).toISOString(),
      lastEventAt:
        record.lastEventAtMs === undefined ? null : new Date(record.lastEventAtMs).toISOString(),
      lastDelivery: this.lastDelivery ?? null,
      decisionRoute: this.route ?? null,
      counters: { ...counters },
      recentChecks: [...this.recent],
    };
  }
}
