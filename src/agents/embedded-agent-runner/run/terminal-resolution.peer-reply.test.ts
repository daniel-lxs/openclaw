import { expect, it } from "vitest";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  assistantAttempt,
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "./terminal-resolution.test-support.js";

it.each([
  { answer: "", expected: { disposition: "empty" } },
  { answer: "NO_REPLY", expected: { disposition: "silent" } },
  {
    answer: "Keep the evidence.",
    expected: { disposition: "visible", text: "Keep the evidence." },
  },
])(
  "returns the authored peer answer after updating the source chat: $answer",
  async ({ answer, expected }) => {
    const assistant = textAssistant(answer);
    const attempt = assistantAttempt(assistant, {
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSourceReplyPayloads: [
        { text: "Both jobs timed out.", sourceReplyFinal: true, transcriptOwner: true },
      ],
    });
    const input = makeTerminalInput({
      attempt,
      runParams: {
        sourceReplyDeliveryMode: "message_tool_only",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:worker:main",
          sourceTool: "sessions_send",
        },
      },
    });
    input.prepared = await prepareAttempt({
      runParams: input.runParams,
      attempt,
      currentAttemptCompletedAssistant: assistant,
    });
    const resolved = await resolveEmbeddedRunTerminal(input);
    expectComplete(resolved);
    expect(resolved.result.meta.terminalReply).toEqual(expected);
    if (expected.disposition === "visible") {
      expect(resolved.result.meta.finalAssistantVisibleText).toBe(answer);
    }
  },
);
