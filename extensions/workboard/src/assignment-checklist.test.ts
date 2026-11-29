import { expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { createAssignmentChecklistService } from "./assignment-checklist.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

it("publishes parallel assignments and retries from committed attempts without a coordinator tool call", async () => {
  const store = createWorkboardSqliteTestStore();
  const record = vi
    .fn<OpenClawPluginApi["runtime"]["system"]["recordSessionTask"]>()
    .mockResolvedValue(true);
  const { service } = createAssignmentChecklistService(store, record);
  await service.start({ logger: { warn: vi.fn() } } as never);
  try {
    const owner = {
      agentId: "main",
      sessionKey: "agent:main:project",
      sessionId: "project-window",
    };
    const assign = async (title: string, workerSessionKey: string) => {
      const card = await store.create({ title });
      const target = { ...owner, workerSessionKey };
      const at = Date.now();
      await store.updateFollow(
        card.id,
        () => ({ ...target, startedAt: at, deadlineAt: at + 60_000, silenceMinutes: 1 }),
        { sessionKey: workerSessionKey },
        target,
      );
      return card;
    };
    const tickets = "agent:worker:tickets";
    const shell = "agent:worker:shell";
    await assign("Tickets", tickets);
    const card = await assign("Shell", shell);
    const at = Date.now();
    await store.recordAssignmentRun({
      sessionKey: tickets,
      runId: "ticket",
      at,
      status: "running",
    });
    await store.recordAssignmentRun({ sessionKey: shell, runId: "initial", at, status: "running" });
    const visible = () => {
      const facts = record.mock.calls.at(-1)?.[0];
      return facts && "assignmentChecklist" in facts ? facts.assignmentChecklist.steps : [];
    };
    await vi.waitFor(() =>
      expect(visible().filter((row) => row.status === "in_progress")).toHaveLength(2),
    );
    await store.recordAssignmentRun({
      sessionKey: shell,
      runId: "initial",
      at: at + 1,
      status: "stopped",
    });
    await store.recordAssignmentRun({
      sessionKey: shell,
      runId: "successor",
      at: at + 2,
      status: "running",
    });
    await vi.waitFor(() =>
      expect(visible()).toContainEqual({
        step: "Shell — attempt 2 running · previous run stopped",
        status: "in_progress",
      }),
    );
    await store.delete(card.id);
    await vi.waitFor(() =>
      expect(visible()).toEqual([{ step: "Tickets — running", status: "in_progress" }]),
    );
  } finally {
    await service.stop();
  }
});
