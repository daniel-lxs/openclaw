import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getSessionEntryAsync,
  resolveStorePath,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { createWorkboardFollowUps } from "./follow-up.js";
import { workboardCardMatchesLifecycleLink } from "./session-link.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const MINUTE = 60_000;
const coordinator = { agentId: "main", sessionKey: "agent:main:origin", sessionId: "origin-1" };
const workerKey = "agent:worker:job";

async function setup(
  createWorkerAssignment?: OpenClawPluginApi["runtime"]["gateway"]["createWorkerAssignment"],
) {
  const store = createWorkboardSqliteTestStore();
  const { system, events } = createPluginRuntimeMock();
  const sessions = new Map(
    [
      [coordinator.sessionKey, coordinator.sessionId],
      [workerKey, "worker-1"],
    ].map(([key, sessionId]) => [
      key!,
      { key: key!, sessionId: sessionId!, run: "idle", lastActivityAt: 0, archived: false },
    ]),
  );
  const runtime = {
    system,
    events,
    agent: { session: { getSessionEntryAsync, resolveStorePath } },
    config: { current: () => ({}) },
    gateway: {
      createWorkerAssignment,
      readSessionFacts: async ({ sessionKeys }: { sessionKeys: readonly string[] }) => ({
        sessions: sessionKeys.flatMap((key) => sessions.get(key) ?? []),
      }),
    },
  } as unknown as Pick<
    OpenClawPluginApi["runtime"],
    "agent" | "config" | "system" | "gateway" | "events"
  >;
  const start = () => {
    const followUps = createWorkboardFollowUps({ store, runtime: () => runtime });
    void followUps.service.start({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never);
    return followUps;
  };
  const followUps = start();
  const tool = (context: typeof coordinator & { workspaceDir?: string }, name: string) =>
    createWorkboardTools({ store, followUps, context }).find((entry) => entry.name === name)!;
  const lines = () =>
    vi
      .mocked(system.recordSessionTask)
      .mock.calls.flatMap(([call]) => ("task" in call ? [call.task] : []));
  const wakes = () => vi.mocked(system.enqueueSessionEvent).mock.calls;
  return {
    store,
    system,
    sessions,
    start,
    followUps,
    tool,
    lines,
    wakes,
    onAgentEvent: vi.mocked(events.onAgentEvent),
  };
}

it("tracks a queued retry and its stopped predecessor as distinct physical attempts", async () => {
  const worker = { sessionKey: workerKey, sessionId: "worker-1" };
  const { store, tool, onAgentEvent, followUps, start } = await setup(async () => ({
    worker,
    replace: async () => worker,
    stop: vi.fn(),
    release: vi.fn(),
  }));
  const { id } = await store.create({ title: "Recover the programme" });
  await tool(coordinator, "workboard_assign").execute("assign", {
    action: "start",
    id,
    agentId: "worker",
  });
  const publish = (runId: string, phase: string, at: number, terminal = false) =>
    onAgentEvent.mock.calls.at(-1)![0]({
      stream: "lifecycle",
      sessionKey: workerKey,
      runId,
      ts: at,
      seq: at,
      data: { phase, ...(terminal && { executionSettled: true, aborted: phase === "error" }) },
    });
  const at = Date.now();
  publish("old-run", "start", at);
  await expect.poll(() => store.get(id)).toMatchObject({ status: "running", runId: "old-run" });
  await followUps.recordSendAcceptance(coordinator, undefined, {
    details: {
      status: "accepted",
      targetDisposition: "queued",
      sessionKey: workerKey,
      runId: "new-run",
    },
  });
  await expect(store.get(id)).resolves.toMatchObject({
    runId: "old-run",
    metadata: { attempts: [{ status: "running" }, { status: "queued" }] },
  });
  publish("old-run", "error", at + 5, true);
  publish("new-run", "start", at + 10);
  await expect.poll(() => store.get(id)).toMatchObject({ status: "running", runId: "new-run" });
  await tool(coordinator, "workboard_move").execute("close", { id, status: "done" });
  await expect(store.get(id)).resolves.toMatchObject({
    status: "done",
    metadata: {
      attempts: [
        { runId: "old-run", status: "stopped", endedAt: at + 5 },
        { runId: "new-run", status: "running", startedAt: at + 10 },
      ],
    },
  });
  await store.update(id, { metadata: { attempts: [] } });
  await followUps.service.stop?.({} as never);
  const restarted = start();
  publish("new-run", "end", at + 20, true);
  publish("old-run", "end", at + 3, true);
  await expect
    .poll(() => store.get(id))
    .toMatchObject({
      status: "done",
      runId: "new-run",
      metadata: {
        attempts: [
          { runId: "old-run", status: "stopped", endedAt: at + 5 },
          { runId: "new-run", status: "succeeded", endedAt: at + 20 },
        ],
      },
    });
  await restarted.service.stop?.({} as never);
});

it("clears the active card when native stop settles before its lifecycle notification", async () => {
  const worker = { sessionKey: workerKey, sessionId: "worker-1" };
  const { store, tool, followUps } = await setup(async () => ({
    worker,
    replace: async () => worker,
    stop: vi.fn(),
    release: vi.fn(),
  }));
  const { id } = await store.create({ title: "Retire the writer" });
  await tool(coordinator, "workboard_assign").execute("start", {
    action: "start",
    id,
    agentId: "worker",
  });
  const failure = {
    sessionKey: workerKey,
    runId: "failed-once",
    at: Date.now(),
    status: "failed" as const,
  };
  await store.recordAssignmentRun(failure);
  await store.recordAssignmentRun(failure);
  await expect(store.get(id)).resolves.toMatchObject({ metadata: { failureCount: 1 } });
  await store.recordAssignmentRun({
    sessionKey: workerKey,
    runId: "held",
    at: Date.now(),
    status: "running",
  });
  await tool(coordinator, "workboard_assign").execute("stop", {
    action: "stop",
    id,
    expectedWorkerSessionKey: workerKey,
  });
  await expect(store.get(id)).resolves.toMatchObject({
    status: "blocked",
    execution: { status: "idle" },
    metadata: {
      failureCount: 1,
      attempts: [
        { runId: "failed-once", status: "failed" },
        { runId: "held", status: "stopped" },
      ],
    },
  });
  await followUps.service.stop?.({} as never);
});

it("keeps the card on its current worker during replacement and drops stop rights on restart", async () => {
  const settled = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const successor = { sessionKey: "agent:worker:successor", sessionId: "successor-1" };
  let worker = { sessionKey: workerKey, sessionId: "worker-1" };
  const { store, followUps, tool, start } = await setup(async () => ({
    get worker() {
      return worker;
    },
    replace: async () => {
      stopping.resolve();
      await settled.promise;
      worker = successor;
      return worker;
    },
    stop: vi.fn(),
    release: vi.fn(),
  }));
  const { id } = await store.create({ title: "Produce one report" });
  const assign = tool(coordinator, "workboard_assign");
  await assign.execute("start", { id, action: "start", agentId: "worker" });
  const replace = () =>
    assign.execute("replace", { id, action: "replace", expectedWorkerSessionKey: workerKey });
  const pending = replace();
  await stopping.promise;
  try {
    await expect(replace()).rejects.toThrow(/in progress/);
    await expect(store.get(id)).resolves.toMatchObject({ sessionKey: workerKey });
  } finally {
    settled.resolve();
    await pending;
  }
  await expect(store.get(id)).resolves.toMatchObject({ sessionKey: successor.sessionKey });
  await expect(replace()).rejects.toThrow(/different worker/);
  await followUps.service.stop?.({} as never);
  const restarted = start();
  try {
    await expect(
      restarted.assign(
        id,
        { action: "stop", expectedWorkerSessionKey: successor.sessionKey },
        coordinator,
        "stop",
      ),
    ).rejects.toThrow(/live managed assignment/);
  } finally {
    await restarted.service.stop?.({} as never);
  }
});

it("wakes the waiting session once for a result it has not seen, across a restart", async () => {
  const { store, system, sessions, start, followUps, tool, lines, wakes } = await setup();
  const card = await store.create({ title: "Audit the package" });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id: card.id,
    workerSessionKey: workerKey,
  });
  expect(lines()).toEqual([
    { state: "parked", line: '"Audit the package" is with worker. The worker moves next.' },
  ]);
  await expect(store.get(card.id)).resolves.toMatchObject({ sessionKey: workerKey });

  const startedAt = Date.now();
  const worker = sessions.get(workerKey)!;
  const origin = sessions.get(coordinator.sessionKey)!;
  worker.run = "active";
  worker.lastActivityAt = startedAt + MINUTE;
  await followUps.sweep(startedAt + 30 * MINUTE);
  worker.run = "idle";
  worker.lastActivityAt = startedAt + 30 * MINUTE;
  await followUps.sweep(startedAt + 39 * MINUTE);
  expect(wakes()).toHaveLength(0);

  vi.mocked(system.enqueueSessionEvent).mockImplementationOnce(() => ({
    id: "failed-turn",
    accepted: Promise.resolve({ ok: true }),
    cancel: () => false,
    settled: Promise.resolve({ status: "failed", executionStarted: true, delivered: false }),
  }));
  await followUps.sweep(startedAt + 41 * MINUTE);
  await vi.waitFor(async () =>
    expect((await store.get(card.id))?.metadata?.automation?.follow?.woke).toHaveLength(1),
  );
  void followUps.service.stop?.({} as never);
  await start().sweep(startedAt + 50 * MINUTE);
  expect(wakes()).toHaveLength(1);
  expect(wakes()[0]?.[1]).toMatchObject({ sessionKey: coordinator.sessionKey });
  expect(vi.mocked(system.captureSessionEventTarget).mock.calls[0]?.[2]?.toolsAllow).toContain(
    "workboard_*",
  );
  const intruder = { agentId: "other", sessionKey: "agent:other:main", sessionId: "other-1" };
  await expect(
    tool(intruder, "workboard_follow").execute("take", {
      id: card.id,
      workerSessionKey: workerKey,
    }),
  ).rejects.toThrow("already followed");

  origin.lastActivityAt = startedAt + 51 * MINUTE;
  await tool(coordinator, "workboard_move").execute("close", { id: card.id, status: "done" });
  expect(lines().at(-1)).toMatchObject({ state: "done" });
  expect((await store.get(card.id))?.metadata?.automation?.follow).toBeUndefined();
});

it("checks the worker's receipt without a model turn and drops it on closure", async () => {
  const { store, sessions, followUps, tool, lines, wakes } = await setup();
  const card = await store.create({ title: "Compatibility job" });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id: card.id,
    workerSessionKey: workerKey,
    deadlineMinutes: 120,
  });
  const workspaceDir = await mkdtemp(path.join(tmpdir(), "workboard-receipt-"));
  const receipt = path.join(workspaceDir, "state.json");
  await writeFile(receipt, '{"state":"running"}');
  const worker = { agentId: "worker", sessionKey: workerKey, sessionId: "worker-1", workspaceDir };
  const watch = (watchPath: string) =>
    tool(worker, "workboard_follow").execute("watch", {
      id: card.id,
      watchPath,
      watchFor: ['"failed"', '"passed"'],
    });
  await expect(watch("../outside.json")).rejects.toThrow("inside your workspace");
  await watch("state.json");

  const startedAt = Date.now();
  sessions.get(workerKey)!.lastActivityAt = startedAt + MINUTE;
  await followUps.sweep(startedAt + 60 * MINUTE);
  expect(wakes()).toHaveLength(0);
  await writeFile(receipt, '{"state":"failed"}');
  await followUps.sweep(startedAt + 61 * MINUTE);
  expect(wakes().map(([, options]) => options.sessionKey)).toEqual([workerKey]);
  await vi.waitFor(async () =>
    expect((await store.get(card.id))?.metadata?.automation?.follow?.watch?.firedAt).toBeDefined(),
  );

  await store.block(card.id, { reason: "The job failed." }, null);
  await followUps.sweep(startedAt + 60 * MINUTE);
  expect(lines().at(-1)).toEqual({
    state: "waiting",
    line: '"Compatibility job" is blocked: The job failed. You move next.',
  });
  expect((await store.get(card.id))?.metadata?.automation?.follow?.watch).toBeUndefined();
  await followUps.sweep(Date.now() + 62 * MINUTE);
  expect(wakes().map(([, options]) => options.sessionKey)).toEqual([
    workerKey,
    coordinator.sessionKey,
  ]);
});

it.each([
  { seen: true, wakeCount: 0 },
  { seen: false, wakeCount: 1 },
])(
  "after a restart, a worker-closed card with seen=$seen wakes $wakeCount time(s)",
  async ({ seen, wakeCount }) => {
    await withStateDirEnv("workboard-seen-", async () => {
      const { store, sessions, start, followUps, tool, wakes } = await setup();
      const card = await store.create({ title: "Compatibility run" });
      await tool(coordinator, "workboard_follow").execute("follow", {
        id: card.id,
        workerSessionKey: workerKey,
      });
      const worker = { agentId: "worker", sessionKey: workerKey, sessionId: "worker-1" };
      await tool(worker, "workboard_move").execute("close", { id: card.id, status: "done" });
      const startedAt = Date.now();
      sessions.get(coordinator.sessionKey)!.lastActivityAt = startedAt + MINUTE;
      sessions.get(workerKey)!.lastActivityAt = startedAt + 2 * MINUTE;
      await upsertSessionEntry({
        agentId: coordinator.agentId,
        sessionKey: coordinator.sessionKey,
        storePath: resolveStorePath(undefined, { agentId: coordinator.agentId }),
        entry: {
          sessionId: coordinator.sessionId,
          updatedAt: startedAt,
          task: {
            state: "done",
            line: "Compatibility run is done. Ready for you.",
            revision: 10,
            updatedAt: startedAt,
            runId: "host:session-task",
            ...(seen ? { seen: true } : {}),
          },
        },
      });

      followUps.service.stop();
      await start().sweep(startedAt + 5 * MINUTE);
      expect(wakes()).toHaveLength(wakeCount);
      if (seen) {
        expect((await store.get(card.id))?.metadata?.automation?.follow).toBeUndefined();
      }
    });
  },
);

it("does not quote the store's own filler message as the result", async () => {
  const { store, followUps, tool, lines } = await setup();
  const card = await store.create({ title: "Compatibility run" });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id: card.id,
    workerSessionKey: workerKey,
  });
  await store.update(card.id, {
    execution: {
      id: "run-1",
      kind: "agent-session",
      mode: "autonomous",
      status: "running",
      sessionKey: workerKey,
      startedAt: 1,
      updatedAt: 1,
    },
  });
  await store.update(card.id, { status: "done" });
  await followUps.sweep();
  expect(lines().at(-1)).toEqual({
    state: "done",
    line: '"Compatibility run" is done. Ready for you.',
  });
});

it("refuses to hand a card to another worker while its current worker is still running", async () => {
  const { store, sessions, tool } = await setup();
  const card = await store.create({ title: "Programme module" });
  const follow = (workerSessionKey: string, runId?: string) =>
    tool(coordinator, "workboard_follow").execute("follow", {
      id: card.id,
      workerSessionKey,
      runId,
    });
  const replacement = "agent:worker:replacement";
  await follow(workerKey, "old-run");
  const oldWorker = sessions.get(workerKey)!;
  oldWorker.run = "active";
  await expect(follow(replacement)).rejects.toThrow("still running");
  await follow(workerKey);
  await tool(coordinator, "workboard_move").execute("block", { id: card.id, status: "blocked" });
  await expect(follow(replacement)).rejects.toThrow("still running");
  sessions.delete(workerKey);
  await expect.soft(follow(replacement)).rejects.toThrow("cannot verify");
  sessions.set(workerKey, { ...oldWorker, run: "idle" });
  await follow(workerKey, "old-run");
  await store.update(card.id, {
    execution: {
      id: "old-run",
      kind: "agent-session",
      sessionKey: workerKey,
      runId: "old-run",
      mode: "autonomous",
      status: "blocked",
      startedAt: 1,
      updatedAt: 2,
    },
  });
  await follow(replacement);
  const linked = (await store.get(card.id))!;
  expect(linked.sessionKey).toBe(replacement);
  expect(
    workboardCardMatchesLifecycleLink(linked, { sessionKey: replacement, runId: "new-run" }),
  ).toBe(true);
});

it("notes a silent running worker on the line, wakes once, and leaves other lines alone", async () => {
  await withStateDirEnv("workboard-quiet-", async () => {
    const { store, system, sessions, followUps, tool, wakes, onAgentEvent } = await setup();
    const at = { agentId: coordinator.agentId, sessionKey: coordinator.sessionKey };
    const storePath = resolveStorePath(undefined, { agentId: coordinator.agentId });
    const write = (state: "parked" | "waiting", line: string, displayNote?: string) =>
      upsertSessionEntry({
        ...at,
        storePath,
        entry: {
          sessionId: coordinator.sessionId,
          updatedAt: 1,
          task: { state, line, revision: 1, updatedAt: 1, runId: "model", displayNote },
        },
      });
    const notes = () =>
      vi
        .mocked(system.recordSessionTask)
        .mock.calls.flatMap(([call]) => ("displayNote" in call ? [call.displayNote] : []));
    const card = await store.create({ title: "Programme module" });
    await tool(coordinator, "workboard_follow").execute("follow", {
      id: card.id,
      workerSessionKey: workerKey,
      runId: "original",
      deadlineMinutes: 120,
    });
    const startedAt = Date.now();
    const worker = sessions.get(workerKey)!;
    worker.lastActivityAt = startedAt + MINUTE;
    sessions.get(coordinator.sessionKey)!.lastActivityAt = startedAt + 2 * MINUTE;
    const authored =
      "The Programme worker is continuing the module. ".repeat(4) +
      "Verify the release before clearing the handoff.";
    await write("parked", authored);

    worker.run = "active";
    await followUps.sweep(startedAt + 30 * MINUTE);
    expect(notes()).toEqual([]);
    worker.run = "idle";
    await followUps.sweep(startedAt + 40 * MINUTE);
    worker.run = "active";
    onAgentEvent.mock.calls.at(-1)![0]({
      runId: "original",
      seq: 2,
      ts: startedAt + MINUTE,
      stream: "tool",
      sessionKey: workerKey,
      data: { phase: "result" },
    });
    await followUps.sweep(startedAt + 41 * MINUTE);
    expect(notes()).toEqual([]);

    await followUps.sweep(startedAt + 44 * MINUTE);
    const note = notes().at(-1);
    expect(note).toMatch(
      /^No tool result or model reply since \d\d:\d\d UTC: "Programme module"\.$/,
    );
    await write("parked", authored, note!);
    await followUps.sweep(startedAt + 51 * MINUTE);
    await vi.waitFor(async () =>
      expect((await store.get(card.id))?.metadata?.automation?.follow?.woke).toHaveLength(1),
    );
    followUps.noteProgress(workerKey, startedAt + 52 * MINUTE);
    await followUps.sweep(startedAt + 52 * MINUTE);
    expect(notes().at(-1)).toBeNull();
    await followUps.sweep(startedAt + 70 * MINUTE);
    expect(wakes().map(([, options]) => options.sessionKey)).toEqual([coordinator.sessionKey]);

    const renew = (runId: string) =>
      tool(coordinator, "workboard_follow").execute("follow", {
        id: card.id,
        workerSessionKey: workerKey,
        runId,
        deadlineMinutes: 120,
      });
    await renew("original");
    expect((await store.get(card.id))?.metadata?.automation?.follow?.woke).toHaveLength(1);
    await renew("next-run");
    expect((await store.get(card.id))?.metadata?.automation?.follow?.woke).toBeUndefined();
    const beforeWaiting = notes().length;
    await write("waiting", "Need your approval for the migration.");
    await followUps.sweep(startedAt + 80 * MINUTE);
    expect(notes()).toHaveLength(beforeWaiting);
  });
});

it("delivers an independent worker's closed card on run end and leaves a peer reply to its sender", async () => {
  const { store, sessions, tool, wakes, onAgentEvent, followUps } = await setup();
  const quietWorker = "agent:worker:quiet-sibling";
  const quietCard = await store.create({ title: "Quiet sibling" });
  sessions.set(quietWorker, {
    ...sessions.get(workerKey)!,
    key: quietWorker,
    sessionId: "quiet-worker",
    run: "active",
  });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id: quietCard.id,
    workerSessionKey: quietWorker,
  });
  const progressAt = Date.now();
  followUps.noteProgress(quietWorker, progressAt);
  const lifecycle = (runId: string, phase: "end" | "error", executionSettled?: true) =>
    onAgentEvent.mock.calls.at(-1)?.[0]({
      runId,
      seq: 2,
      ts: Date.now(),
      stream: "lifecycle",
      data: { phase, executionSettled },
      sessionKey: workerKey,
    });
  for (const source of ["peer", "reported", "queued", "independent"]) {
    const card = await store.create({ title: source });
    await tool(coordinator, "workboard_follow").execute("follow", {
      id: card.id,
      workerSessionKey: workerKey,
    });
    const worker = {
      agentId: "worker",
      sessionKey: workerKey,
      sessionId: "worker-1",
      runId: source,
      ...(source === "peer"
        ? {
            inputProvenance: {
              kind: "inter_session" as const,
              sourceTool: "sessions_send",
              sourceSessionKey: coordinator.sessionKey,
            },
          }
        : {}),
    };
    await tool(worker, "workboard_move").execute("close", { id: card.id, status: "done" });
    expect(wakes()).toHaveLength(0);
    if (source === "reported") {
      // The failed attempt can still be followed by a report from the fallback.
      lifecycle(source, "error");
    }
    if (source === "reported" || source === "queued") {
      await followUps.observePeerSend(source, "followup", {
        details: {
          sessionKey: coordinator.sessionKey,
          runId: `report-${source}`,
          ...(source === "reported" ? { reply: "I reported this result." } : {}),
          status: source === "queued" ? "accepted" : "ok",
        },
      });
    }
    lifecycle(source, source === "independent" ? "error" : "end", true);
    if (source === "reported" || source === "queued" || source === "peer") {
      if (source === "peer") {
        followUps.observePeerReply({
          ...coordinator,
          runId: `report-${source}`,
          inputProvenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: workerKey,
            runId: source,
          },
        });
      }
      onAgentEvent.mock.calls.at(-1)![0]({
        runId: `report-${source}`,
        sessionKey: coordinator.sessionKey,
        sessionId: coordinator.sessionId,
        ts: Date.now(),
        seq: 1,
        stream: "lifecycle",
        data: {
          phase: "end",
          executionSettled: true,
          terminalReply: { disposition: source === "queued" ? "silent" : "visible" },
        },
      });
      if (source !== "queued") {
        await vi.waitFor(async () =>
          expect((await store.get(card.id))?.metadata?.automation?.follow?.result?.reported).toBe(
            true,
          ),
        );
      } else {
        expect(
          (await store.get(card.id))?.metadata?.automation?.follow?.result?.reported,
        ).toBeUndefined();
      }
      expect(wakes()).toHaveLength(0);
    }
    if (source === "independent") {
      await vi.waitFor(() => expect(wakes()).toHaveLength(1));
      expect(wakes()[0]?.[1]).toMatchObject({ sessionKey: coordinator.sessionKey });
      await vi.waitFor(async () =>
        expect((await store.get(card.id))?.metadata?.automation?.follow?.woke?.at(-1)).toMatch(
          /^result:/,
        ),
      );
    }
  }
  // Checking only a finished worker must leave its still-running sibling's silence clock intact.
  await followUps.sweep(progressAt + 11 * MINUTE);
  expect(wakes().filter(([notice]) => notice.includes(quietCard.id))).toHaveLength(1);
  followUps.service.stop();
});

it("remembers the delivered card result across a silent worker echo and a restart", async () => {
  const { store, sessions, followUps, start, tool, onAgentEvent, wakes } = await setup();
  const { id } = await store.create({ title: "Verify the offline site" });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id,
    workerSessionKey: workerKey,
  });
  const worker = {
    runId: "produce-result",
    agentId: "worker",
    sessionKey: workerKey,
    sessionId: "worker-1",
  };
  await tool(worker, "workboard_move").execute("done", { id, status: "done" });
  const report = { ...coordinator, runId: "handoff" };
  await followUps.observePeerSend(worker.runId, "followup", {
    details: { status: "accepted", runId: report.runId, sessionKey: coordinator.sessionKey },
  });
  await tool(report, "workboard_read").execute("review", { id });
  const at = Date.now() + 1000;
  onAgentEvent.mock.calls.at(-1)![0]({
    runId: report.runId,
    sessionKey: coordinator.sessionKey,
    sessionId: coordinator.sessionId,
    seq: 1,
    ts: at,
    stream: "lifecycle",
    data: {
      phase: "end",
      executionSettled: true,
      terminalReply: { disposition: "visible", text: "The offline site passed." },
    },
  });
  sessions.get(coordinator.sessionKey)!.lastActivityAt = at;
  sessions.get(workerKey)!.lastActivityAt = at + 5000;
  await followUps.sweep(at + 3 * MINUTE);
  expect(wakes()).toHaveLength(0);
  followUps.service.stop();
  const restarted = start();
  try {
    await restarted.sweep(at + 5 * MINUTE);
    expect(wakes()).toHaveLength(0);
    await store.addComment(id, { body: "The latest verification found a broken link." });
    // Merely opening this new revision and answering an unrelated turn acknowledges nothing.
    const unrelated = { ...coordinator, runId: "unrelated" };
    await tool(unrelated, "workboard_read").execute("inspect", { id });
    onAgentEvent.mock.calls.at(-1)![0]({
      runId: unrelated.runId,
      sessionKey: coordinator.sessionKey,
      ts: at + 6 * MINUTE,
      seq: 1,
      stream: "lifecycle",
      data: {
        phase: "end",
        executionSettled: true,
        terminalReply: { disposition: "visible", text: "Here is the separate status." },
      },
    });
    await restarted.sweep(at + 7 * MINUTE);
    expect(wakes()).toHaveLength(1);
  } finally {
    restarted.service.stop();
  }
});

it("reports sibling closures once as an explicit batch and leaves a revised result unheard", async () => {
  const { store, sessions, tool, followUps, system, wakes } = await setup();
  const now = Date.now() + 100_000;
  const cards = await Promise.all(
    ["Venues", "Programme", "Tickets"].map((title) => store.create({ title })),
  );
  for (const [index, card] of cards.entries()) {
    const key = `agent:worker:batch-${index}`;
    const actor = {
      agentId: "worker",
      sessionKey: key,
      sessionId: `worker-${index}`,
      runId: `producer-${index}`,
    };
    sessions.set(key, {
      key,
      sessionId: actor.sessionId,
      run: "idle",
      archived: false,
      lastActivityAt: now - (index ? 5_000 : 90_000),
    });
    await tool(coordinator, "workboard_follow").execute("follow", {
      id: card.id,
      workerSessionKey: key,
    });
    await store.addComment(card.id, { body: `Verified ${card.title} in the integrated site.` });
    await tool(actor, "workboard_move").execute("done", { id: card.id, status: "done" });
  }
  const done = Promise.withResolvers<{
    status: "completed";
    executionStarted: true;
    delivered: true;
    summary: string;
  }>();
  const cancelled = Promise.withResolvers<{
    status: "cancelled";
    executionStarted: false;
    delivered: false;
  }>();
  const cancel = vi.fn(() => {
    cancelled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
    return true;
  });
  vi.mocked(system.enqueueSessionEvent)
    .mockReturnValueOnce({
      id: "queued-batch",
      accepted: Promise.resolve({ ok: true }),
      cancel,
      settled: cancelled.promise,
    })
    .mockReturnValueOnce({
      id: "batch",
      accepted: Promise.resolve({ ok: true }),
      cancel: () => false,
      settled: done.promise,
    });
  await followUps.sweep(now);
  expect(wakes()).toHaveLength(1);
  for (const card of cards) {
    expect(wakes()[0]?.[0]).toContain(card.id);
  }
  for (const card of cards) {
    expect(wakes()[0]?.[0]).toContain(`Verified ${card.title}`);
  }
  await followUps.observePeerSend("producer-0", "followup", {
    details: {
      sessionKey: coordinator.sessionKey,
      runId: "venues-report",
      status: "ok",
      reply: "Venues verified.",
    },
  });
  expect(cancel).toHaveBeenCalledOnce();
  await vi.waitFor(async () => {
    await followUps.sweep(now + MINUTE);
    expect(wakes()).toHaveLength(2);
  });
  expect(wakes()[1]?.[0]).not.toContain(cards[0]!.id);
  expect(wakes()[1]?.[0]).toContain(cards[1]!.id);
  expect(wakes()[1]?.[0]).toContain(cards[2]!.id);
  await store.addComment(cards[2]!.id, { body: "A new Tickets result arrived." });
  done.resolve({
    status: "completed",
    executionStarted: true,
    delivered: true,
    summary: "Delivered the two remaining results.",
  });
  await vi.waitFor(async () =>
    expect((await store.get(cards[1]!.id))?.metadata?.automation?.follow?.result?.reported).toBe(
      true,
    ),
  );
  await followUps.sweep(now + 2 * MINUTE);
  expect(wakes()).toHaveLength(3);
  expect(wakes()[2]?.[0]).toContain(cards[2]!.id);
  expect(wakes()[2]?.[0]).not.toContain(cards[0]!.id);
  expect(wakes()[2]?.[0]).not.toContain(cards[1]!.id);
  followUps.service.stop();
});
