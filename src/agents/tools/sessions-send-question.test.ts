import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateQuestionResolveParams } from "../../../packages/gateway-protocol/src/index.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { QuestionManager } from "../../gateway/question-manager.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import "../test-helpers/fast-openclaw-tools-sessions.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
vi.mock("./sessions-send-tool.a2a.js", () => ({ runSessionsSendA2AFlow: vi.fn(async () => {}) }));
const requesterSessionKey = "agent:main:main";
const targetSessionKey = "agent:main:dashboard:worker-question";
const runId = "sessions-send-question";
const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
} satisfies OpenClawConfig;
let state: OpenClawTestState;
beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  setRuntimeConfigSnapshot(config);
  setActivePluginRegistry(createSessionConversationTestRegistry());
  for (const [sessionKey, sessionId] of [
    [requesterSessionKey, "requester-session"],
    [targetSessionKey, "worker-session"],
  ] as const) {
    await replaceSessionEntry(
      { agentId: "main", sessionKey },
      { sessionId, updatedAt: Date.now() },
    );
  }
});
afterEach(async () => {
  await state.cleanup();
});

it.each(["ordinary", "manual", "cancel"] as const)(
  "keeps queued guidance out of a pending %s question and resolves the existing waiter",
  async (kind) => {
    const ctx = createContext([], () => config);
    const manager = new QuestionManager(createTestGatewayScheduler());
    ctx.questionManager = manager;
    const manual = kind === "manual";
    const field = manual ? "required_action" : "choice";
    const option = manual ? "Ready to recheck" : "Keep both";
    const workerRun = createOperationalRunInstanceRef("worker-wait");
    const pending = manager.request({
      id: "worker-question",
      agentId: "main",
      sessionKey: targetSessionKey,
      runId: workerRun.runId,
      requesterRun: workerRun,
      requesterSessionKey,
      timeoutMs: 60_000,
      questions: [
        {
          questionId: field,
          question: manual ? "Sign in and confirm readiness." : "Keep which?",
          header: manual ? "Manual step" : "Choose",
          options: [{ label: option }],
          isOther: !manual,
        },
      ],
    });
    const callGateway = vi
      .fn()
      .mockImplementation(async (req: Parameters<AgentToolGatewayRequestCaller>[0]) => {
        if (req.method === "sessions.resolve") {
          return { key: targetSessionKey, agentId: "main" };
        }
        if (req.method === "sessions.list") {
          return { sessions: [{ key: targetSessionKey, agentId: "main", kind: "direct" }] };
        }
        if (req.method === "question.get") {
          return { question: manager.get(pending.id) };
        }
        if (req.method === "question.resolve" && validateQuestionResolveParams(req.params)) {
          return "cancel" in req.params
            ? manager.cancel(req.params.id)
            : manager.resolve(req.params.id, req.params.answers);
        }
        if (req.method === "agent") {
          return { runId, status: "accepted" };
        }
        throw new Error(`Unexpected Gateway method: ${req.method}`);
      });
    const tool = createSessionsSendTool({
      agentSessionKey: requesterSessionKey,
      config,
      idempotencyKey: runId,
      callGateway,
    });
    const sourceRun = createOperationalRunInstanceRef("relay-answer");
    const act = (args: Record<string, unknown>, human = true) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: requesterSessionKey,
          gatewayContextResolver: () => ctx,
          operationalRunInstance: sourceRun,
          operatorAuthority: human
            ? createTestOperatorAuthority({ profileId: "operator", scopes: ["operator.write"] })
            : undefined,
        },
        () => tool.execute("relay", { sessionKey: targetSessionKey, ...args }),
      );
    const answer = manager.waitAnswer(pending.id);
    try {
      const blocked = await act({
        message: "Unrelated implementation instructions",
        timeoutSeconds: 0,
      });
      expect(blocked.details).toMatchObject({ status: "blocked", questionId: pending.id });
      const wake = await act({ message: "More peer context", timeoutSeconds: 0 }, false);
      expect(wake.details).toMatchObject({ status: "blocked" });
      expect(wake.details).not.toHaveProperty("questionId");
      if (kind === "ordinary") {
        expect(
          (await act({ mode: "notify", message: "Save this for later." }, false)).details,
        ).toMatchObject({
          status: "queued",
          waitingForAnswer: true,
        });
        const queued = await act({
          mode: "followup",
          message: "Continue after the answer.",
          timeoutSeconds: 0,
        });
        expect(queued.details).toMatchObject({
          status: "accepted",
          targetDisposition: "queued",
          waitingForQuestionId: pending.id,
        });
      }
      const control =
        kind === "cancel"
          ? { question: { id: pending.id, cancel: true } }
          : { question: { id: pending.id }, message: option };
      if (manual) {
        expect((await act(control)).details).toMatchObject({ status: "error" });
        expect(manager.get(pending.id)?.status).toBe("pending");
        await appendTranscriptMessage(
          { agentId: "main", sessionKey: requesterSessionKey, sessionId: "requester-session" },
          {
            message: {
              role: "user",
              content: `${option}\n\nWorking context captured at send time.`,
              __openclaw: { workContext: { snapshot: { page: "chat" }, text: option } },
              timestamp: Date.now(),
              idempotencyKey: `${sourceRun.runId}:user`,
              provenance: { kind: "external_user" },
            },
          },
        );
      }
      expect((await act(control)).details).toMatchObject({
        status: kind === "cancel" ? "cancelled" : "answered",
        questionId: pending.id,
      });
      expect(await answer).toMatchObject(
        kind === "cancel"
          ? { status: "cancelled" }
          : { status: "answered", answers: { answers: { [field]: [option] } } },
      );
      expect(callGateway.mock.calls.filter(([req]) => req.method === "agent")).toHaveLength(
        kind === "ordinary" ? 1 : 0,
      );
    } finally {
      manager.close();
    }
  },
);
