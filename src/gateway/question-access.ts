import type { Question, QuestionRecord } from "../../packages/gateway-protocol/src/index.js";
import type { OperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { QUESTIONS_SCOPE } from "./operator-scopes.js";
import type { QuestionManager } from "./question-manager.js";
import type { PreparedQuestionSession } from "./question-session-access.js";
import type { GatewayBroadcastFn, GatewayBroadcastOpts } from "./server-broadcast-types.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { isGatewayAdmin } from "./session-sharing-policy.js";

export function usesOwnRunQuestionAccess(client: GatewayClient | null): boolean {
  return Boolean(
    client?.connect && !operatorScopeSatisfied(QUESTIONS_SCOPE, client.connect.scopes ?? []),
  );
}

/** Select the original person before liveness reads; full session authorization still follows. */
export function canSelectQuestion(
  manager: QuestionManager,
  id: string,
  client: GatewayClient | null,
): boolean {
  const decisionAccess = manager.observe(id)?.authorizeClient;
  if (decisionAccess) {
    return decisionAccess(client);
  }
  return (
    !usesOwnRunQuestionAccess(client) ||
    manager.observe(id)?.sessionAccess?.canSelect(client) === true
  );
}

/** Only the ordinary question of the exact assigned execution gets a peer route. */
export function readQuestionRequesterSessionKey(
  run: OperationalRunInstanceRef | undefined,
  questions: readonly Question[],
) {
  const peer = run && getAgentRunContext(run.runId)?.peerRequest;
  if (
    !peer ||
    peer.instanceId !== run?.instanceId ||
    questions.some((q) => q.isSecret || q.secretStore || q.presentation === "form" || q.resource)
  ) {
    return undefined;
  }
  return peer.sessionKey;
}

/** This is a disclosure check on the recipient of the question. */
function canReadQuestionRequester(
  requester: PreparedQuestionSession | undefined,
  client: GatewayClient | null,
): boolean {
  return isGatewayAdmin(client) || (client !== null && requester?.canReceive(client) === true);
}

export function projectQuestionRequester(
  record: QuestionRecord,
  requesterSessionKey: string | undefined,
  requester: PreparedQuestionSession | undefined,
  client: GatewayClient | null,
): QuestionRecord {
  return requesterSessionKey
    ? {
        ...record,
        requesterSessionKey: canReadQuestionRequester(requester, client)
          ? requesterSessionKey
          : null,
      }
    : record;
}

/** Publish once per eligible client and conceal the peer route from worker-only viewers. */
export function broadcastAssignedQuestion(
  broadcast: GatewayBroadcastFn,
  record: QuestionRecord,
  requesterSessionKey: string,
  requester: PreparedQuestionSession | undefined,
  opts: GatewayBroadcastOpts & {
    questionRecipient: NonNullable<GatewayBroadcastOpts["questionRecipient"]>;
  },
) {
  for (const includeRequester of [true, false]) {
    broadcast(
      "question.requested",
      { ...record, requesterSessionKey: includeRequester ? requesterSessionKey : null },
      {
        ...opts,
        questionRecipient: (client) =>
          opts.questionRecipient(client) &&
          canReadQuestionRequester(requester, client) === includeRequester,
      },
    );
  }
}
