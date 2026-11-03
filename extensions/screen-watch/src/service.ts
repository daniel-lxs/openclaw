import type {
  DecisionBatchV2,
  DecisionEvaluateOptionsV2,
  DecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { CheckGate } from "./check-gate.js";
import type { ScreenWatchConfig } from "./config.js";
import { listDrafts, saveDraft, type DraftNotifier, type DraftStore } from "./drafts.js";
import {
  SCREEN_WATCH_CAPTURE_COMMAND,
  SCREEN_WATCH_WINDOWS_COMMAND,
  type WindowInfo,
  type WindowRect,
  type WindowsPayload,
} from "./protocol.js";
import { unwrapNodePayload, WatchRunner } from "./watch-runner.js";

const MAX_INTERVAL_MS = 30 * 24 * 60 * 60_000;
const CAPTURE_TIMEOUT_MS = 25_000;

export type WatchRecord = {
  id: string;
  name: string;
  nodeId: string;
  windowId: number;
  bundleId: string;
  app: string;
  condition: string;
  agentId: string;
  intervalMs: number;
  paused: boolean;
  crop?: WindowRect;
  masks?: WindowRect[];
  /** What the draft run sees; defaults to `crop`. A DM list crop cannot show the message. */
  readCrop?: WindowRect;
  captureHidden?: boolean;
  /** Its isolated Automation. Events start this instead of waking the main session. */
  draftJobId?: string;
  /** An event detected but not yet handed over. Its id stays the same across retries. */
  owedEventId?: string;
  createdAtMs: number;
  lastEventAtMs?: number;
};

export type WatchStore = {
  register(key: string, value: WatchRecord): Promise<void>;
  delete(key: string): Promise<boolean>;
  entries(): Promise<Array<{ key: string; value: WatchRecord }>>;
};

type NodeSummary = { nodeId: string; displayName?: string; commands?: string[] };

export type ScreenWatchDeps = {
  scheduler: PluginServiceSchedulerV1;
  store: WatchStore;
  /** Read at each use: withdrawn consent has to stop the next upload. */
  config: () => ScreenWatchConfig;
  listNodes: () => Promise<NodeSummary[]>;
  invokeNode: (params: {
    nodeId: string;
    command: string;
    params: unknown;
    timeoutMs: number;
    signal: AbortSignal;
  }) => Promise<unknown>;
  evaluate: (
    batch: DecisionBatchV2,
    options: DecisionEvaluateOptionsV2,
  ) => Promise<DecisionOutcomeV2>;
  /** Starts one agent turn; acceptance is not proof that the turn finished. */
  wake: (
    text: string,
    options: { agentId: string; sessionKey: string; contextKey: string },
  ) => {
    accepted: Promise<{ ok: true } | { ok: false; error: string }>;
    settled: Promise<{ status: string; error?: string }>;
    cancel?: () => void;
  };
  /** Hands an event to the watch's draft Automation; settles once it is durable. */
  triggerDraft: (params: { jobId: string; watchId: string; eventId: string }) => Promise<void>;
  createDraftJob: (params: {
    watchId: string;
    name: string;
    agentId: string;
    instructions?: string;
  }) => Promise<string>;
  removeDraftJob: (jobId: string) => Promise<void>;
  assertDraftJobSafe: (jobId: string, watchId: string) => Promise<void>;
  drafts: DraftStore;
  /** Transcript-only notice for the owner, so a draft is seen without any send. */
  notifyDraft: DraftNotifier;
  /** Queues context for the agent's next turn without starting one. */
  note: (
    text: string,
    options: { agentId: string; sessionKey: string; contextKey: string },
  ) => void;
  logger: { info(message: string): void; warn(message: string): void };
};

export type CreateWatchInput = {
  name: string;
  windowId: number;
  condition: string;
  intervalSeconds: number;
  agentId: string;
  nodeId?: string;
  crop?: WindowRect;
  masks?: WindowRect[];
  readCrop?: WindowRect;
  captureHidden?: boolean;
  /** Start a draft-only Automation on each event, with these extra instructions if any. */
  draft?: { instructions?: string };
};

export type UpdateWatchInput = {
  intervalSeconds?: number;
  condition?: string;
  /** Rebinds to a new window of the same app: a restarted app gets new window ids. */
  windowId?: number;
};

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** Plugin service: owns every watch, whether it runs every second or once an hour. */
export class ScreenWatchService {
  private readonly runners = new Map<string, WatchRunner>();
  private readonly gate = new CheckGate();
  private readonly mutations = new KeyedAsyncQueue();
  private stopped = false;

  constructor(private readonly deps: ScreenWatchDeps) {}

  /** Timers and frames are process-local: a restart rebuilds them from the stored watches. */
  async start(): Promise<void> {
    for (const { value } of await this.deps.store.entries()) {
      const runner = new WatchRunner(value, this.deps, this.gate);
      this.runners.set(value.id, runner);
      if (!value.paused) {
        runner.start();
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.runners.values()].map((runner) => runner.close()));
    this.runners.clear();
  }

  private requireRunner(id: string): WatchRunner {
    const runner = this.runners.get(id);
    if (!runner) {
      throw new Error(`No screen watch named ${id}`);
    }
    return runner;
  }

  private intervalMs(seconds: number): number {
    const intervalMs = seconds * 1000;
    const { minIntervalMs } = this.deps.config();
    if (!Number.isFinite(intervalMs) || intervalMs < minIntervalMs) {
      throw new Error(`intervalSeconds must be at least ${minIntervalMs / 1000}`);
    }
    if (intervalMs > MAX_INTERVAL_MS) {
      throw new Error(`intervalSeconds must be at most ${MAX_INTERVAL_MS / 1000}`);
    }
    return intervalMs;
  }

  private async captureNodes(): Promise<NodeSummary[]> {
    const nodes = await this.deps.listNodes();
    return nodes.filter((node) => node.commands?.includes(SCREEN_WATCH_CAPTURE_COMMAND));
  }

  private async selectNode(nodeId: string | undefined): Promise<NodeSummary> {
    const nodes = await this.captureNodes();
    const wanted = nodeId?.toLowerCase();
    const picked = wanted
      ? nodes.find(
          (node) =>
            node.nodeId.toLowerCase() === wanted || node.displayName?.toLowerCase() === wanted,
        )
      : nodes.length === 1
        ? nodes[0]
        : undefined;
    if (!picked) {
      const known = nodes.map((node) => node.displayName ?? node.nodeId).join(", ") || "none";
      throw new Error(
        `Pick a connected node that offers ${SCREEN_WATCH_CAPTURE_COMMAND}; connected: ${known}`,
      );
    }
    return picked;
  }

  async listWindows(nodeId?: string): Promise<{ nodeId: string; windows: WindowInfo[] }> {
    const node = await this.selectNode(nodeId);
    const invoked = await this.deps.invokeNode({
      nodeId: node.nodeId,
      command: SCREEN_WATCH_WINDOWS_COMMAND,
      params: {},
      timeoutMs: CAPTURE_TIMEOUT_MS,
      signal: this.deps.scheduler.signal,
    });
    const payload = unwrapNodePayload(invoked) as WindowsPayload | undefined;
    if (payload?.status !== "ok") {
      throw new Error(`Cannot list windows: ${payload?.reason ?? "no answer from the node"}`);
    }
    return { nodeId: node.nodeId, windows: payload.windows };
  }

  async create(input: CreateWatchInput) {
    const intervalMs = this.intervalMs(input.intervalSeconds);
    const id = slugify(input.name);
    if (!id) {
      throw new Error("name needs at least one letter or digit");
    }
    return await this.mutations.enqueue(id, async () => {
      if (this.runners.has(id)) {
        throw new Error(`A screen watch named ${id} already exists`);
      }
      const { nodeId, windows } = await this.listWindows(input.nodeId);
      const window = windows.find((candidate) => candidate.windowId === input.windowId);
      if (!window) {
        throw new Error(`Window ${input.windowId} is not on node ${nodeId}`);
      }
      if (!window.bundleId) {
        throw new Error(`Window ${input.windowId} has no bundle id to check it against later`);
      }
      const draftJobId = input.draft
        ? await this.deps.createDraftJob({
            watchId: id,
            name: input.name,
            agentId: input.agentId,
            ...(input.draft.instructions ? { instructions: input.draft.instructions } : {}),
          })
        : undefined;
      const record: WatchRecord = {
        id,
        name: input.name,
        nodeId,
        windowId: window.windowId,
        bundleId: window.bundleId,
        app: window.app,
        condition: input.condition,
        agentId: input.agentId,
        intervalMs,
        paused: false,
        createdAtMs: this.deps.scheduler.now(),
        ...(input.crop ? { crop: input.crop } : {}),
        ...(input.masks?.length ? { masks: input.masks } : {}),
        ...(input.readCrop ? { readCrop: input.readCrop } : {}),
        ...(input.captureHidden ? { captureHidden: true } : {}),
        ...(draftJobId ? { draftJobId } : {}),
      };
      try {
        await this.deps.store.register(id, record);
      } catch (err) {
        if (draftJobId) {
          await this.deps.removeDraftJob(draftJobId);
        }
        throw err;
      }
      if (this.stopped) {
        // Stop has already joined the runners, so this watch waits for the next start.
        throw new Error("Screen Watch stopped; the watch starts with the next Gateway start");
      }
      const runner = new WatchRunner(record, this.deps, this.gate);
      this.runners.set(id, runner);
      runner.start();
      return runner.status();
    });
  }

  /** Never swaps apps: the consent and condition were given for this one. */
  private async requireSameAppWindow(record: WatchRecord, windowId: number): Promise<void> {
    const { windows } = await this.listWindows(record.nodeId);
    const window = windows.find((candidate) => candidate.windowId === windowId);
    if (window?.bundleId !== record.bundleId) {
      throw new Error(`Window ${windowId} is not a ${record.app} window on this node`);
    }
  }

  async update(id: string, patch: UpdateWatchInput) {
    return await this.mutations.enqueue(id, async () => {
      const runner = this.requireRunner(id);
      const intervalMs =
        patch.intervalSeconds === undefined ? undefined : this.intervalMs(patch.intervalSeconds);
      if (patch.windowId !== undefined) {
        await this.requireSameAppWindow(runner.record, patch.windowId);
      }
      const newQuestion = patch.condition !== undefined || patch.windowId !== undefined;
      const { owedEventId, ...current } = runner.record;
      const next: WatchRecord = {
        ...current,
        ...(owedEventId && !newQuestion ? { owedEventId } : {}),
        ...(patch.windowId === undefined ? {} : { windowId: patch.windowId }),
        ...(intervalMs === undefined ? {} : { intervalMs }),
        ...(patch.condition === undefined ? {} : { condition: patch.condition }),
      };
      // Saved first, then published in one step: a running check sees all of it or none.
      await this.deps.store.register(id, next);
      runner.record = next;
      if (newQuestion) {
        runner.rebaselineForNewCondition();
      }
      runner.retime();
      return runner.status();
    });
  }

  async pause(id: string) {
    return await this.mutations.enqueue(id, async () => {
      const runner = this.requireRunner(id);
      await runner.close();
      const paused = { ...runner.record, paused: true };
      try {
        await this.deps.store.register(id, paused);
      } catch (err) {
        runner.start();
        throw err;
      }
      runner.record = paused;
      return runner.status();
    });
  }

  async resume(id: string) {
    return await this.mutations.enqueue(id, async () => {
      const runner = this.requireRunner(id);
      if (!runner.record.paused) {
        return runner.status();
      }
      const resumed = { ...runner.record, paused: false };
      await this.deps.store.register(id, resumed);
      runner.record = resumed;
      runner.start();
      return runner.status();
    });
  }

  async remove(id: string) {
    return await this.mutations.enqueue(id, async () => {
      const runner = this.requireRunner(id);
      await runner.close();
      // The Automation goes first: a failure here leaves a watch that delete can retry.
      try {
        if (runner.record.draftJobId) {
          await this.deps.removeDraftJob(runner.record.draftJobId);
        }
        await this.deps.store.delete(id);
      } catch (err) {
        runner.start();
        throw err;
      }
      this.runners.delete(id);
      return { id, deleted: true };
    });
  }

  async readFrame(id: string, signal: AbortSignal) {
    const runner = this.requireRunner(id);
    const image = await runner.readFrame(signal);
    return { image, name: runner.record.name, condition: runner.record.condition };
  }

  async saveDraft(id: string, text: string) {
    const { record } = this.requireRunner(id);
    return await saveDraft({
      store: this.deps.drafts,
      notify: this.deps.notifyDraft,
      watch: record,
      text,
      now: this.deps.scheduler.now(),
    });
  }

  assertDraftJobSafe(jobId: string, watchId: string): Promise<void> {
    return this.deps.assertDraftJobSafe(jobId, watchId);
  }

  noteDraftRefused(id: string, problem: string): void {
    this.runners.get(id)?.noteDraftRefused(problem);
  }

  async listDrafts(agentId?: string) {
    return { drafts: await listDrafts(this.deps.drafts, agentId) };
  }

  status(id?: string) {
    return id
      ? this.requireRunner(id).status()
      : { watches: [...this.runners.values()].map((runner) => runner.status()) };
  }
}
