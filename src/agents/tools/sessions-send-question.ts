import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { QuestionRecord } from "../../../packages/gateway-protocol/src/schema/questions.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import { isTextContentBlock } from "../content-blocks.js";
import { buildAgentQuestionAnswers } from "../harness/gateway-question-dispatch.js";
import { buildAgentHarnessUserInputAnswers } from "../harness/user-input-bridge.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { sendFailure } from "./sessions-send-helpers.js";
import type { readSessionsSendMode, readSessionsSendQuestion } from "./sessions-send-tool.input.js";
import { jsonResult } from "./tool-results.js";

/** A send to a waiting worker must not turn guidance into a human answer. */
export async function prepareSessionsSendQuestion(params: {
  requesterSessionKey: string;
  sessionKey: string;
  agentId: string;
  spawnedBy?: string;
  source: { agentId: string; sessionKey: string; storePath: string; sessionId?: string };
  question: ReturnType<typeof readSessionsSendQuestion>;
  message: string;
  mode: ReturnType<typeof readSessionsSendMode>;
  runId: string;
  callGateway: AgentToolGatewayRequestCaller;
  assertCurrent: () => void;
}) {
  const { requesterSessionKey, sessionKey, question, runId } = params;
  const manager = getInProcessGatewayToolContext()?.questionManager;
  const pendingRecord = manager?.list((entry) => {
    if (
      entry.status !== "pending" ||
      entry.agentId !== params.agentId ||
      entry.sessionKey !== sessionKey ||
      (question && entry.id !== question.id)
    ) {
      return false;
    }
    const owner = manager.observe(entry.id, entry);
    return Boolean(
      owner?.requesterRun &&
      owner.ordinary &&
      !owner.authorizeClient &&
      !entry.questions.some((item) => item.presentation === "form") &&
      (owner.requesterSessionKey ?? params.spawnedBy) === requesterSessionKey,
    );
  })[0];
  const observed = pendingRecord && manager?.observe(pendingRecord.id, pendingRecord);
  if (!observed || requesterSessionKey === sessionKey) {
    return question
      ? {
          result: sendFailure(
            "error",
            "This worker question is not available to this request.",
            sessionKey,
            runId,
          ),
        }
      : undefined;
  }
  const id = observed.record.id;
  const explicitQueue = params.mode === "followup" || params.mode === "notify";
  const genericBlocked = () =>
    jsonResult({
      status: "blocked",
      sessionKey,
      message:
        "The assigned worker is waiting for a person. Nothing was queued. Open the question in the assigning chat, or use mode:followup to queue a later turn.",
    });
  if (!resolveGatewayToolOperatorSelection().operatorAuthority?.grant.questionReplace) {
    if (question) {
      return {
        result: sendFailure(
          "forbidden",
          operatorRefusalText("role-denies", "resolve this worker question"),
          sessionKey,
          runId,
        ),
      };
    }
    return explicitQueue
      ? { waiting: { waitingForAnswer: true as const } }
      : { result: genericBlocked() };
  }
  const assertCurrent = () => {
    params.assertCurrent();
    if (!observed.isCurrent()) {
      throw new Error("This worker question is no longer current.");
    }
  };
  try {
    // Keep the Gateway's ordinary question disclosure and answer authority.
    const { question: pending } = await params.callGateway<{ question: QuestionRecord }>({
      method: "question.get",
      params: { id },
      assertDispatchCurrent: assertCurrent,
    });
    assertCurrent();
    if (pending.requesterSessionKey === null) {
      return question
        ? {
            result: sendFailure(
              "error",
              "This worker question is not available to this request.",
              sessionKey,
              runId,
            ),
          }
        : explicitQueue
          ? { waiting: { waitingForAnswer: true as const } }
          : { result: genericBlocked() };
    }
    if (pending.status !== "pending") {
      return question
        ? {
            result: sendFailure(
              "error",
              "This worker question is no longer pending.",
              sessionKey,
              runId,
            ),
          }
        : undefined;
    }
    if (!question) {
      if (explicitQueue) {
        return { waiting: { waitingForAnswer: true as const, waitingForQuestionId: id } };
      }
      const prompt = pending.questions
        .map((item) => [item.question, ...item.options.map((option) => option.label)].join("\n"))
        .join("\n");
      return {
        result: jsonResult({
          status: "blocked",
          sessionKey,
          questionId: id,
          message: `The worker is waiting for an answer. Nothing was queued. Answer with question.id and message, cancel with question:{id,cancel:true}, or use mode:followup to queue a later turn.\n${prompt}`,
        }),
      };
    }
    if (
      !question.cancel &&
      pending.questions.some((item) => item.questionId === "required_action" && !item.isOther)
    ) {
      // A model can relay the person's manual-step choice, never supply it itself.
      const sourceRun = getGatewayToolCallerIdentity()?.operationalRunInstance;
      const event =
        sourceRun && params.source.sessionId
          ? await findTranscriptEvent(
              { ...params.source, sessionId: params.source.sessionId },
              {
                kind: "idempotency",
                key: buildRunUserTurnIdempotencyKey(sourceRun.runId),
              },
            )
          : undefined;
      const input = event && readTranscriptEventMessage(event.event);
      const content = input?.content;
      const attachedText = asOptionalRecord(
        asOptionalRecord(input?.["__openclaw"])?.workContext,
      )?.text;
      const typed =
        typeof attachedText === "string"
          ? attachedText
          : typeof content === "string"
            ? content
            : Array.isArray(content) && content.length === 1 && isTextContentBlock(content[0])
              ? content[0].text
              : undefined;
      if (
        input?.role !== "user" ||
        asOptionalRecord(input.provenance)?.kind !== "external_user" ||
        typeof input.timestamp !== "number" ||
        input.timestamp < pending.createdAtMs ||
        typed?.trim() !== params.message.trim()
      ) {
        return {
          result: sendFailure(
            "error",
            "This step needs the person's choice. Ask them to submit the worker question in this chat or reply with the exact option label.",
            sessionKey,
            runId,
          ),
        };
      }
    }
    const operation = question.cancel
      ? { cancel: true }
      : {
          answers: buildAgentQuestionAnswers(
            buildAgentHarnessUserInputAnswers(
              pending.questions.map(({ questionId, ...item }) =>
                Object.assign(item, { id: questionId }),
              ),
              params.message,
            ),
          ),
        };
    const resolution = await params.callGateway<{ status: "answered" | "cancelled" }>({
      method: "question.resolve",
      params: { id, ...operation, resolvedBy: requesterSessionKey },
      assertDispatchCurrent: assertCurrent,
    });
    return {
      result: jsonResult({
        status: resolution.status,
        sessionKey,
        questionId: id,
        message:
          resolution.status === "answered"
            ? "The Gateway accepted the answer to the worker question."
            : "The worker question was cancelled.",
      }),
    };
  } catch (error) {
    if (!question) {
      return explicitQueue
        ? { waiting: { waitingForAnswer: true as const } }
        : { result: genericBlocked() };
    }
    return { result: sendFailure("error", formatErrorMessage(error), sessionKey, runId) };
  }
}
