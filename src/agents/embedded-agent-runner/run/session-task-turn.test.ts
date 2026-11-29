import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { applySessionEntryOperation } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture } from "../../../config/sessions/session-compound-worker.test-support.js";
import { HOST_SESSION_TASK_RUN_ID } from "../../../config/sessions/session-task.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.js";
import type { ToolOutcomeObservation } from "../../agent-tools.before-tool-call.types.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "../../tool-search.js";
import { jsonResult, type AnyAgentTool } from "../../tools/common.js";
import { createProgressCardTool } from "../../tools/progress-card-tool.js";
import { prepareSessionTaskTurn } from "./session-task-turn.js";

it.each([
  { state: "done", line: "Handoff is ready for review." },
  { state: "waiting", line: "The operator needs to choose the review owner." },
] as const)("preserves a dispatched $state line through the turn-end check", async (task) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { scope, read } = createSessionCompoundWorkerFixture();
    const workspaceDir = path.dirname(scope.storePath);
    const runId = "workboard-status-dispatch";
    const turn = expectDefined(
      await prepareSessionTaskTurn({
        params: {
          ...scope,
          sessionFile: scope.storePath,
          workspaceDir,
          runId,
          prompt: "Prepare the operator handoff.",
          timeoutMs: 5_000,
          trigger: task.state === "waiting" ? "event" : "user",
          inputProvenance:
            task.state === "waiting"
              ? { kind: "internal_system", sourceTool: "workboard_task" }
              : undefined,
        },
        target: () => scope,
        assertCurrent: () => {},
      }),
      "admitted task turn",
    );
    const context = {
      runId,
      sessionId: scope.sessionId,
      sessionKey: scope.sessionKey,
      onToolOutcome: turn.observeTool,
    };
    const writeHandoff: AnyAgentTool = {
      name: "write_handoff",
      label: "Write handoff",
      description: "Write the handoff notes.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        await writeFile(path.join(workspaceDir, "handoff.md"), "# Operator handoff\n");
        return jsonResult({ written: true });
      },
    };
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: [
        createProgressCardTool({ agentId: scope.agentId, agentSessionKey: scope.sessionKey }),
        writeHandoff,
      ],
      hookContext: context,
    });
    const dispatch = wrapToolWithBeforeToolCallHook(
      expectDefined(
        createToolSearchTools({ catalogRef }).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      ),
      context,
    );
    await turn.run(() =>
      dispatch.execute("status-call", { id: "openclaw:core:progress_card", args: { task } }),
    );
    expect(read()?.task).toMatchObject({ ...task, runId, revision: 1 });
    if (turn.needsLine()) {
      await turn.infer();
    }
    expect(read()?.task).toMatchObject({ ...task, runId, revision: 1 });
    await turn.run(() => dispatch.execute("work-call", { id: "write_handoff", args: {} }));
    expect(turn.needsLine()).toBe(true);
  });
});

it("tracks a worker reply turn and keeps the line a card event wrote during it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { scope, read } = createSessionCompoundWorkerFixture();
    const reply = (runId: string) =>
      prepareSessionTaskTurn({
        params: {
          ...scope,
          sessionFile: scope.storePath,
          workspaceDir: path.dirname(scope.storePath),
          runId,
          prompt: "The audit is finished.",
          timeoutMs: 5_000,
          trigger: "user",
          inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
        },
        target: () => scope,
        assertCurrent: () => {},
      });
    const record = (line: string, runId: string) =>
      applySessionEntryOperation(
        scope,
        {
          kind: "session-task",
          expected: { sessionId: scope.sessionId },
          change: { kind: "line", task: { state: "parked", line }, runId, now: Date.now() },
        },
        {},
      );
    await expect(reply("reply-without-task")).resolves.toBeUndefined();
    await record("The audit is with the worker.", "handoff");

    const turn = expectDefined(await reply("reply-turn"), "admitted reply turn");
    turn.observeTool({ toolName: "workboard_move" } as ToolOutcomeObservation);
    await expect(turn.recordedByHost()).resolves.toBe(false);
    await record("The audit is done.", HOST_SESSION_TASK_RUN_ID);
    await expect(turn.recordedByHost()).resolves.toBe(true);
    expect(read()?.task).toMatchObject({ line: "The audit is done.", revision: 2 });
  });
});
