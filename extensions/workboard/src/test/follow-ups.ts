import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { getSessionEntryAsync, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { vi } from "vitest";
import type { OpenClawPluginApi } from "../../api.js";
import { createWorkboardFollowUps } from "../follow-up.js";
import { createWorkboardTools } from "../tools.js";
import { createWorkboardSqliteTestStore } from "./sqlite-store.js";

export const MINUTE = 60_000;
export const coordinator = {
  agentId: "main",
  sessionKey: "agent:main:origin",
  sessionId: "origin-1",
};
export const workerKey = "agent:worker:job";

export async function setup(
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
    onAgentRunAccepted: vi.mocked(events.onAgentRunAccepted),
  };
}
