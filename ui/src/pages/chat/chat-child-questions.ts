import type { GatewaySessionRow } from "../../api/types.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import { isImplicitHomeLinkedRoot } from "../../components/app-sidebar-session-parent.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiSessionNavigationParentKey,
  uiConversationMatches,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";

type ChildSessionQuestions = { prompts: QuestionPrompt[]; sources: ReadonlyMap<string, string> };

export type QuestionProjection = ChildSessionQuestions & { revisions: number[] };

export const EMPTY_QUESTION_PROJECTION: QuestionProjection = {
  prompts: [],
  revisions: [],
  sources: new Map(),
};

/**
 * The conversation's own questions followed by its children's, keeping the
 * previous projection while nothing it shows changed. Question records mutate
 * in place; their revisions own transcript-cache invalidation.
 */
export function reuseQuestionProjection(
  previous: QuestionProjection,
  own: QuestionPrompt[],
  asked: ChildSessionQuestions | undefined,
): QuestionProjection {
  const prompts = asked
    ? [...own, ...asked.prompts.filter((prompt) => !own.includes(prompt))]
    : own;
  const unchanged =
    prompts.length === previous.prompts.length &&
    prompts.every(
      (prompt, index) =>
        prompt === previous.prompts[index] &&
        prompt.revision === previous.revisions[index] &&
        asked?.sources.get(prompt.id) === previous.sources.get(prompt.id),
    );
  return unchanged
    ? previous
    : {
        prompts,
        revisions: prompts.map((prompt) => prompt.revision),
        sources: asked?.sources ?? EMPTY_QUESTION_PROJECTION.sources,
      };
}

/**
 * Answers resolve the original worker question. A shared peer's run-specific
 * requester takes precedence over sticky session lineage.
 */
export function projectChildSessionQuestions(
  host: UiSessionDefaultsHost,
  parentKey: string | undefined,
  roster: readonly GatewaySessionRow[] | undefined,
  questions: readonly QuestionPrompt[],
): ChildSessionQuestions {
  const prompts: QuestionPrompt[] = [];
  const sources = new Map<string, string>();
  if (!parentKey) {
    return { prompts, sources };
  }
  for (const prompt of questions) {
    if (
      prompt.status !== "pending" ||
      !prompt.sessionKey ||
      areUiSessionKeysEquivalent(prompt.sessionKey, parentKey)
    ) {
      continue;
    }
    const worker = roster?.find((row) =>
      uiConversationMatches(host, row.key, prompt.sessionKey, prompt.agentId),
    );
    // Shared peers need not appear on the child roster. Their admitted question
    // names its assigning chat; ordinary children keep their actual lineage.
    const requestedHere =
      prompt.requesterSessionKey !== undefined
        ? areUiSessionKeysEquivalent(prompt.requesterSessionKey, parentKey)
        : worker &&
          areUiSessionKeysEquivalent(resolveUiSessionNavigationParentKey(worker), parentKey) &&
          !isImplicitHomeLinkedRoot(worker);
    if (requestedHere && !worker?.archived) {
      prompts.push(prompt);
      sources.set(prompt.id, resolveSessionDisplayName(prompt.sessionKey, worker));
    }
  }
  return { prompts, sources };
}
