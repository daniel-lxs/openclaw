import { isRuntimeToolAllowed } from "../../tool-policy-match.js";
import { log } from "../logger.js";
import {
  mergeAttemptRunStatsIntoAccumulator,
  mergeUsageIntoAccumulator,
  type createUsageAccumulator,
} from "../usage-accumulator.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import type { prepareAndDispatchEmbeddedRunAttempt } from "./run-attempt-dispatch.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import { SESSION_TASK_CHECK_TEXT, type prepareSessionTaskTurn } from "./session-task-turn.js";

export async function settleSessionTaskTurn({
  task,
  runInput,
  sessionPromptState,
  dispatchAttempt,
  usageAccumulator,
}: {
  task: NonNullable<Awaited<ReturnType<typeof prepareSessionTaskTurn>>>;
  runInput: PreparedEmbeddedRunInput;
  sessionPromptState: Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;
  dispatchAttempt: (
    input: PreparedEmbeddedRunInput,
  ) => ReturnType<typeof prepareAndDispatchEmbeddedRunAttempt>;
  usageAccumulator: ReturnType<typeof createUsageAccumulator>;
}) {
  const params = runInput.runParams;
  if (
    params.config?.tools?.taskTurnCheck === false ||
    !task.needsLine() ||
    params.abortSignal?.aborted ||
    (await task.recordedByHost())
  ) {
    return;
  }
  if (
    params.config?.tools?.updatePlan !== false &&
    isRuntimeToolAllowed("progress_card", params.toolsAllow) &&
    isRuntimeToolAllowed("progress_card", params.toolExecutionAllow) &&
    task.requestCorrection()
  ) {
    try {
      const correction = await sessionPromptState.withInternalPrompt(SESSION_TASK_CHECK_TEXT, () =>
        sessionPromptState.withSessionWriterContext(() =>
          dispatchAttempt({
            ...runInput,
            runParams: {
              ...params,
              toolsAllow: ["progress_card"],
              toolExecutionAllow: ["progress_card"],
              disableMessageTool: true,
              silentExpected: true,
              privateCompletion: true,
              taskLineOnly: true,
              prepareAssistantTranscriptMessage: undefined,
              suppressLiveStreamOutput: true,
              onAgentEvent: undefined,
              onAssistantMessageStart: undefined,
              onBlockReplyFlush: undefined,
              onBlockReply: undefined,
              onPartialReply: undefined,
              onReasoningStream: undefined,
              onToolResult: undefined,
            },
          }),
        ),
      );
      const result = correction.dispatchedAttempt.rawAttempt;
      mergeUsageIntoAccumulator(usageAccumulator, result.attemptUsage);
      mergeAttemptRunStatsIntoAccumulator(usageAccumulator, result);
    } catch (error) {
      if (!params.abortSignal?.aborted) {
        log.warn(`Session task continuation failed: ${String(error)}`);
      }
    }
  }
  if (task.needsLine() && !params.abortSignal?.aborted) {
    await task.infer().catch((error: unknown) => {
      log.warn(`Could not save an inferred session task: ${String(error)}`);
    });
  }
}
