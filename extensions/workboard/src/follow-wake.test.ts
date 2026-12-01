import { expect, it, onTestFinished, vi } from "vitest";
import { setup, MINUTE, coordinator, workerKey } from "./test/follow-ups.js";

it("recovers a waited report only when its receiver's silence is unconfirmed", async () => {
  const { store, tool, followUps, wakes } = await setup();
  const cards = [];
  for (const title of ["deliberately silent", "missing reply"]) {
    const card = await store.create({ title });
    cards.push(card);
    await tool(coordinator, "workboard_follow").execute("follow", {
      id: card.id,
      workerSessionKey: workerKey,
    });
    const worker = {
      agentId: "worker",
      sessionKey: workerKey,
      sessionId: "worker-1",
      runId: card.id,
    };
    await tool(worker, "workboard_move").execute("close", { id: card.id, status: "done" });
    await followUps.observePeerSend(card.id, "followup", {
      details: {
        runId: "recipient-" + card.id,
        sessionKey: coordinator.sessionKey,
        status: "no_reply",
        ...(title === "deliberately silent" ? { terminalReplyDisposition: "silent" } : {}),
      },
    });
  }
  await followUps.sweep(Date.now() + 3 * MINUTE);
  expect(wakes()).toHaveLength(1);
  expect(wakes()[0]?.[0]).toContain(cards[1]!.id);
  expect(wakes()[0]?.[0]).not.toContain(cards[0]!.id);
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
  onTestFinished(() => followUps.service.stop());
  const now = Date.now() + 100_000;
  const cards = await Promise.all(
    ["Venues", "Programme", "Tickets", "Styling"].map((title) => store.create({ title })),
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
  expect(wakes()[0]?.[0]).toContain("NO_REPLY");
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
  const second = wakes()[1]![0];
  const [removed, survivor] = [cards[1]!, cards[3]!].toSorted(
    (a, b) => second.indexOf(a.id) - second.indexOf(b.id),
  );
  await store.delete(removed!.id);
  await store.addComment(cards[2]!.id, { body: "A new Tickets result arrived." });
  {
    // The host receipt starts one SQLite operation that acknowledges the entire batch.
    using operations = vi.spyOn(store, "runOperation");
    done.resolve({
      status: "completed",
      executionStarted: true,
      delivered: true,
      summary: "Delivered the remaining results.",
    });
    await done.promise;
    expect(operations).toHaveBeenCalled();
    await operations.mock.results[0]!.value;
  }
  expect((await store.get(survivor!.id))?.metadata?.automation?.follow?.result?.reported).toBe(
    true,
  );
  await followUps.sweep(now + 2 * MINUTE);
  expect(wakes()).toHaveLength(3);
  expect(wakes()[2]?.[0]).toContain(cards[2]!.id);
  expect(wakes()[2]?.[0]).not.toContain(cards[0]!.id);
  expect(wakes()[2]?.[0]).not.toContain(cards[1]!.id);
  expect(wakes()[2]?.[0]).not.toContain(cards[3]!.id);
});

it("recovers an undelivered final only alongside a separately due result across restarts", async () => {
  const { store, tool, start, followUps, system, wakes } = await setup();
  const { id } = await store.create({ title: "External delivery" });
  await tool(coordinator, "workboard_follow").execute("follow", {
    id,
    workerSessionKey: workerKey,
  });
  await tool(
    { agentId: "worker", sessionKey: workerKey, sessionId: "worker-1" },
    "workboard_move",
  ).execute("done", { id, status: "done" });
  const host = vi.mocked(system.enqueueSessionEvent);
  host.mockImplementation(() => ({
    id: "unreachable-route",
    cancel: () => false,
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({
      status: "failed",
      executionStarted: true,
      summary: "The report is ready.",
      deliveryAttempted: true,
      delivered: false,
      error: "Transport refused the final before delivery.",
      deliveryError: "Transport refused the final before delivery.",
    }),
  }));
  const now = Date.now() + 3 * MINUTE;
  await followUps.sweep(now);
  await vi.waitFor(async () =>
    expect((await store.get(id))?.metadata?.automation?.follow?.result?.recovery).toBe("deferred"),
  );
  followUps.service.stop();
  const restarted = start();
  try {
    await restarted.sweep(now + 4 * MINUTE);
    expect(wakes()).toHaveLength(1);
    expect((await store.get(id))?.metadata?.automation?.follow?.result?.reported).not.toBe(true);
    const other = await store.create({ title: "New independently due result" });
    await tool(coordinator, "workboard_follow").execute("new", {
      id: other.id,
      workerSessionKey: workerKey,
    });
    await tool(
      { agentId: "worker", sessionKey: workerKey, sessionId: "worker-1" },
      "workboard_move",
    ).execute("close-new", { id: other.id, status: "done" });
    host.mockImplementationOnce(() => ({
      id: "delivered",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({
        status: "completed",
        executionStarted: true,
        delivered: true,
        summary: "Both results delivered.",
      }),
    }));
    await restarted.sweep(now + 5 * MINUTE);
    expect(wakes()[1]?.[0]).toContain(id);
    await vi.waitFor(async () =>
      expect((await store.get(id))?.metadata?.automation?.follow?.result?.reported).toBe(true),
    );
  } finally {
    restarted.service.stop();
  }
});

it.each([
  { status: "failed" as const, error: "Model failed before a reply" },
  {
    status: "failed" as const,
    deliveryAttempted: true,
    deliveryAmbiguous: true,
    summary: "Ready.",
    error: "Outcome unknown",
  },
  { status: "completed" as const, deliverySuppressionReason: "silent" as const },
])(
  "keeps the existing model-turn budget for $status with no proven delivery failure",
  async (evidence) => {
    const { store, tool, followUps, start, system, wakes } = await setup();
    const { id } = await store.create({ title: "Conservative completion" });
    await tool(coordinator, "workboard_follow").execute("follow", {
      id,
      workerSessionKey: workerKey,
    });
    await tool(
      { agentId: "worker", sessionKey: workerKey, sessionId: "worker-1" },
      "workboard_move",
    ).execute("done", { id, status: "done" });
    vi.mocked(system.enqueueSessionEvent).mockImplementationOnce(() => ({
      id: "once",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ ...evidence, executionStarted: true, delivered: false }),
    }));
    await followUps.sweep(Date.now() + 3 * MINUTE);
    await vi.waitFor(async () =>
      expect((await store.get(id))?.metadata?.automation?.follow?.woke?.length).toBe(1),
    );
    followUps.service.stop();
    const restarted = start();
    try {
      await restarted.sweep(Date.now() + 6 * MINUTE);
      expect(wakes()).toHaveLength(1);
      expect((await store.get(id))?.metadata?.automation?.follow?.result?.reported).not.toBe(true);
    } finally {
      restarted.service.stop();
    }
  },
);

it.each(["visible", "lookup failure", "silent worker report", "failed worker report"] as const)(
  "preserves linked result recovery across a coordinator completion with %s",
  async (scenario) => {
    const failRead = scenario === "lookup failure";
    const silentReport = scenario === "silent worker report";
    const failedReport = scenario === "failed worker report";
    let i = 0;
    const { store, tool, onAgentEvent, followUps, sessions, wakes } = await setup(async () => {
      const worker = { sessionKey: `agent:worker:related-${++i}`, sessionId: `worker-${i}` };
      return { worker, stop: vi.fn(), replace: async () => worker, release: vi.fn() };
    });
    const parent = await store.create({ title: "Integrate the site" });
    const child = await store.create({ title: "Independent QA", parents: [parent.id] });
    const unrelated = await store.create({
      title: "Separate request",
      ...(failRead ? { parents: [parent.id] } : {}),
    });
    for (const [index, card] of [parent, child, unrelated].entries()) {
      await tool(coordinator, "workboard_assign").execute("assign", {
        id: card.id,
        action: "start",
        agentId: "worker",
      });
      const key = `agent:worker:related-${index + 1}`;
      sessions.set(key, {
        key,
        sessionId: `worker-${index + 1}`,
        run: "idle",
        archived: false,
        lastActivityAt: Date.now(),
      });
      if (card !== parent) {
        const actor = {
          agentId: "worker",
          sessionKey: key,
          sessionId: `worker-${index + 1}`,
          runId: "close-" + index,
        };
        await store.addComment(card.id, { body: "Could not launch the independent browser." });
        await tool(actor, "workboard_move").execute("close", { id: card.id, status: "blocked" });
      }
    }
    const caller = { ...coordinator, runId: "integration-handoff" };
    if (silentReport || failedReport) {
      await followUps.observePeerSend("close-2", "followup", {
        details: { status: "accepted", sessionKey: caller.sessionKey, runId: caller.runId },
      });
    }
    await tool(caller, "workboard_claim").execute("claim", { id: parent.id });
    const originalComplete = store.complete.bind(store);
    let committed = false;
    const write = vi.spyOn(store, "complete").mockImplementation(async (...args) => {
      const saved = await originalComplete(...args);
      committed = true;
      return saved;
    });
    const read = store.get.bind(store);
    const lookup = vi.spyOn(store, "get").mockImplementation(async (id) => {
      if (failRead && committed && id === child.id) {
        throw new Error("Synthetic linked-card lookup failed after primary commit");
      }
      return read(id);
    });
    const complete = await tool(caller, "workboard_complete")
      .execute("complete", {
        id: parent.id,
        summary: "Verified the integrated site.",
      })
      .finally(() => {
        write.mockRestore();
        lookup.mockRestore();
      });
    expect(committed).toBe(true);
    expect(complete.details).toMatchObject({ card: { id: parent.id, status: "done" } });
    if (failRead) {
      expect(complete.details).not.toHaveProperty("handoff");
    } else {
      expect(complete.details).toMatchObject({
        handoff: {
          results: [
            {
              cardId: child.id,
              status: "blocked",
              summary: "Could not launch the independent browser.",
            },
          ],
        },
      });
    }
    expect((await store.get(child.id))?.metadata?.automation?.follow?.result?.reported).not.toBe(
      true,
    );
    onAgentEvent.mock.calls.at(-1)![0]({
      runId: caller.runId,
      sessionKey: caller.sessionKey,
      sessionId: caller.sessionId,
      ts: Date.now(),
      seq: 1,
      stream: "lifecycle",
      data: {
        phase: "end",
        executionSettled: true,
        ...(failedReport && { timeoutPhase: "provider" }),
        terminalReply:
          silentReport || failedReport
            ? { disposition: "silent" }
            : {
                disposition: "visible",
                text: "The integration passed. Independent QA could not launch its browser.",
              },
      },
    });
    if (silentReport) {
      await vi.waitFor(async () =>
        expect((await store.get(unrelated.id))?.metadata?.automation?.follow?.result).toMatchObject(
          {
            heardSilently: true,
          },
        ),
      );
    } else if (!failRead && !failedReport) {
      await vi.waitFor(async () =>
        expect((await store.get(child.id))?.metadata?.automation?.follow?.result?.reported).toBe(
          true,
        ),
      );
    }
    await followUps.sweep(Date.now() + 3 * MINUTE);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]?.[0].includes(unrelated.id)).toBe(!silentReport);
    expect(wakes()[0]?.[0].includes(child.id)).toBe(failRead || silentReport || failedReport);
    followUps.service.stop();
  },
);
