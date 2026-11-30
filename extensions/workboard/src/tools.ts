import {
  WORKBOARD_STATUSES,
  WORKBOARD_VERIFICATION_OUTCOMES,
  type WorkboardCard,
} from "@openclaw/workboard-contract";
import { jsonResult, readStringParam } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { asNonArrayRecord, asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Type } from "typebox";
import { redactClaimToken } from "./card-redaction.js";
import type { WorkboardFollowUps } from "./follow-up.js";
import { isProofFilePath, readProofFile } from "./proof-image.js";
import { reportWorkboardCard } from "./report.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import type { WorkboardStore } from "./store.js";
import {
  cardIdField,
  claimTokenField,
  createWorkboardCardMutations,
  strictObject,
  workspaceField,
} from "./tools-card-mutations.js";
import { createWorkboardOrchestrationTools } from "./tools-orchestration.js";

function contextOwner(ctx: OpenClawPluginToolContext | undefined): string {
  return ctx?.agentId || ctx?.sessionKey || ctx?.sessionId || "agent";
}

function summarizeCard(card: WorkboardCard) {
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    priority: card.priority,
    agentId: card.agentId,
    tenant: card.metadata?.automation?.tenant,
    boardId: card.metadata?.automation?.boardId ?? "default",
    parents: card.metadata?.links
      ?.filter((link) => link.type === "parent" && link.targetCardId)
      .map((link) => link.targetCardId),
    children: card.metadata?.links
      ?.filter((link) => link.type === "child" && link.targetCardId)
      .map((link) => link.targetCardId),
    claim: card.metadata?.claim
      ? {
          ownerId: card.metadata.claim.ownerId,
          claimedAt: card.metadata.claim.claimedAt,
          lastHeartbeatAt: card.metadata.claim.lastHeartbeatAt,
          expiresAt: card.metadata.claim.expiresAt,
        }
      : undefined,
    diagnostics: card.metadata?.diagnostics,
    archivedAt: card.metadata?.archivedAt,
    updatedAt: card.updatedAt,
  };
}

function redactedProofResult(card: WorkboardCard) {
  const proofId = card.metadata?.proof?.at(-1)?.id;
  if (!proofId) {
    throw new Error("proof was not retained in card metadata.");
  }
  return jsonResult({
    card: redactClaimToken(card),
    proofId,
  });
}

const ScopedClaimTokenField = claimTokenField("Claim token for claimed cards.");

const CardIdSchema = strictObject({
  id: cardIdField(),
  token: claimTokenField(),
});

// Schemas are module-owned; each factory call binds fresh execution and claim authority.
const toolSchemas = {
  list: strictObject({
    status: Type.Optional(Type.String({ description: "Optional card status filter." })),
    agentId: Type.Optional(Type.String({ description: "Optional agent id filter." })),
    tenant: Type.Optional(Type.String({ description: "Optional tenant filter." })),
    boardId: Type.Optional(Type.String({ description: "Optional board id filter." })),
    limit: Type.Optional(Type.Number({ description: "Maximum cards to return. Default 50." })),
    refreshDiagnostics: Type.Optional(
      Type.Boolean({ description: "Refresh stored diagnostics before listing." }),
    ),
    includeArchived: Type.Optional(
      Type.Boolean({ description: "Include archived cards. Default false." }),
    ),
  }),
  create: strictObject({
    title: Type.String({ description: "Card title." }),
    notes: Type.Optional(Type.String({ description: "Card notes or acceptance criteria." })),
    status: Type.Optional(Type.String({ description: "Initial status." })),
    priority: Type.Optional(Type.String({ description: "low, normal, high, or urgent." })),
    labels: Type.Optional(Type.Array(Type.String(), { description: "Card labels." })),
    agentId: Type.Optional(Type.String({ description: "Assigned agent id." })),
    parents: Type.Optional(Type.Array(Type.String(), { description: "Parent card ids." })),
    token: Type.Optional(Type.String({ description: "Claim token for claimed parent cards." })),
    tenant: Type.Optional(Type.String({ description: "Soft tenant namespace." })),
    boardId: Type.Optional(Type.String({ description: "Soft board namespace." })),
    createdByCardId: Type.Optional(
      Type.String({ description: "Parent card that created this card." }),
    ),
    idempotencyKey: Type.Optional(
      Type.String({
        description: "Reuse this key when retrying to avoid creating a duplicate card.",
      }),
    ),
    skills: Type.Optional(Type.Array(Type.String(), { description: "Suggested skills." })),
    workspace: workspaceField(),
    maxRuntimeSeconds: Type.Optional(Type.Number({ description: "Run timeout seconds." })),
    maxRetries: Type.Optional(Type.Number({ description: "Retry budget." })),
    scheduledAt: Type.Optional(Type.Number({ description: "Unix epoch milliseconds." })),
  }),
  link: strictObject({
    parentId: Type.String({ description: "Parent card id." }),
    childId: Type.String({ description: "Child card id." }),
    token: Type.Optional(
      Type.String({ description: "Claim token for claimed parent or child cards." }),
    ),
  }),
  claim: strictObject({
    id: cardIdField(),
    ttlSeconds: Type.Optional(Type.Number({ description: "Claim TTL in seconds." })),
  }),
  heartbeat: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    note: Type.Optional(Type.String({ description: "Optional compact progress note." })),
  }),
  release: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    status: Type.Optional(Type.String({ description: "Omit: clear claim only, preserve status." })),
  }),
  comment: strictObject({
    id: cardIdField(),
    body: Type.String({ description: "Comment body." }),
    token: ScopedClaimTokenField,
  }),
  proof: strictObject({
    id: cardIdField(),
    status: Type.Optional(Type.String({ description: "passed, failed, skipped, or unknown." })),
    label: Type.Optional(Type.String({ description: "Proof label." })),
    command: Type.Optional(Type.String({ description: "Command or exact step run." })),
    url: Type.Optional(Type.String({ description: "Proof or artifact URL." })),
    note: Type.Optional(Type.String({ description: "Short proof note." })),
    artifactPath: Type.Optional(
      Type.String({
        description:
          "Local artifact path. A screenshot (png, jpg, gif, webp) or log (log, txt, md, json) inside your workspace is copied to the card and shown to the person.",
      }),
    ),
    token: ScopedClaimTokenField,
  }),
  report: strictObject({
    id: cardIdField(),
    line: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
    ask: Type.Optional(
      strictObject({
        kind: Type.Union(
          (["question", "merge", "ship", "post"] as const).map((kind) => Type.Literal(kind)),
        ),
        text: Type.String({ minLength: 1, maxLength: 240, description: "One line." }),
      }),
    ),
    withdraw: Type.Optional(Type.String({ description: "Ask id that no longer needs an answer." })),
    next: Type.Optional(
      strictObject({
        kind: Type.Union([Type.Literal("try"), Type.Literal("merge_branch"), Type.Literal("none")]),
        url: Type.Optional(Type.String({ maxLength: 2000 })),
      }),
    ),
    verified: Type.Optional(Type.Array(Type.String(), { maxItems: 40 })),
  }),
  complete: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    summary: Type.Optional(Type.String({ description: "Completion summary." })),
    proofId: Type.Optional(
      Type.String({
        description: "Proof id returned by workboard_proof when resolving that pending proof.",
      }),
    ),
    proof: Type.Optional(
      strictObject({
        status: Type.Optional(Type.String({ description: "passed, failed, skipped, or unknown." })),
        label: Type.Optional(Type.String({ description: "Proof label." })),
        command: Type.Optional(Type.String({ description: "Command or step run." })),
        url: Type.Optional(Type.String({ description: "Proof URL." })),
        note: Type.Optional(Type.String({ description: "Proof note." })),
      }),
    ),
    artifacts: Type.Optional(
      Type.Array(
        strictObject({
          label: Type.Optional(Type.String()),
          url: Type.Optional(Type.String()),
          path: Type.Optional(Type.String()),
          mimeType: Type.Optional(Type.String()),
        }),
      ),
    ),
    createdCardIds: Type.Optional(
      Type.Array(Type.String(), { description: "Cards created during this run." }),
    ),
  }),
  verify: strictObject({
    id: cardIdField(),
    scope: Type.String({ description: "What you checked, and how." }),
    outcome: Type.Union(
      WORKBOARD_VERIFICATION_OUTCOMES.map((outcome) => Type.Literal(outcome)),
      { description: "Your conclusion." },
    ),
    proofId: Type.Optional(Type.String({ description: "Worker proof record you checked." })),
    artifactId: Type.Optional(Type.String({ description: "Artifact you checked." })),
    runId: Type.Optional(Type.String({ description: "Run whose result you checked." })),
    note: Type.Optional(Type.String({ description: "Short finding." })),
    url: Type.Optional(Type.String({ description: "http(s) link to your check." })),
    token: ScopedClaimTokenField,
  }),
  attachment_add: strictObject({
    id: cardIdField(),
    fileName: Type.String({ description: "Attachment file name." }),
    contentBase64: Type.String({ description: "Base64 attachment content." }),
    mimeType: Type.Optional(Type.String({ description: "Attachment MIME type." })),
    note: Type.Optional(Type.String({ description: "Optional attachment note." })),
    token: ScopedClaimTokenField,
  }),
  attachment_read: strictObject({
    id: Type.String({ description: "Attachment id." }),
  }),
  attachment_delete: strictObject({
    id: cardIdField(),
    attachmentId: Type.String({ description: "Attachment id." }),
    token: ScopedClaimTokenField,
  }),
  block: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    reason: Type.Optional(Type.String({ description: "Blocker summary." })),
  }),
  assign: strictObject({
    id: cardIdField(),
    action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("replace")]),
    agentId: Type.Optional(Type.String({ description: "Worker agent for a new assignment." })),
    label: Type.Optional(Type.String({ description: "Session label for a new assignment." })),
    permissionMode: Type.Optional(
      Type.Literal("read-only", {
        description: "Constrain a read-only worker to inspection in the shared checkout.",
      }),
    ),
    expectedWorkerSessionKey: Type.Optional(
      Type.String({
        description: "For stop or replace, copy the current worker key from the card.",
      }),
    ),
    silenceMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 })),
    deadlineMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080 })),
    note: Type.Optional(
      Type.String({ description: "Reminder repeated when the coordinator wakes." }),
    ),
    token: claimTokenField("Claim token for claimed cards."),
  }),
  follow: strictObject({
    id: cardIdField(),
    workerSessionKey: Type.Optional(
      Type.String({ maxLength: 512, description: "Session key that accepted the brief." }),
    ),
    runId: Type.Optional(Type.String({ description: "runId from the sessions_send receipt." })),
    silenceMinutes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 1440,
        description: "Wake after the worker is quiet. Default 10.",
      }),
    ),
    deadlineMinutes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 10080,
        description: "Wake once if the card is still open. Default 60.",
      }),
    ),
    note: Type.Optional(Type.String({ description: "Reminder repeated in the wake." })),
    watchPath: Type.Optional(
      Type.String({ description: "Worker only: workspace file that will hold the result." }),
    ),
    watchFor: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
        minItems: 1,
        maxItems: 8,
        description: "With watchPath: text that appears only once the result is final.",
      }),
    ),
    token: claimTokenField("Claim token for claimed cards."),
  }),
  move: strictObject({
    id: cardIdField(),
    status: Type.Union(
      WORKBOARD_STATUSES.map((status) => Type.Literal(status)),
      { description: "Target Workboard status." },
    ),
    token: claimTokenField("Claim token for claimed cards."),
  }),
};

export function createWorkboardTools(params: {
  context?: OpenClawPluginToolContext;
  store: WorkboardStore;
  followUps?: WorkboardFollowUps;
  /** The caller's managed worktree, which its workspace directory does not include. */
  worktreeDir?: () => Promise<string | undefined>;
  gateway?: Parameters<typeof createWorkboardOrchestrationTools>[0]["gateway"];
}): AnyAgentTool[] {
  const { store, followUps } = params;
  const ownerId = contextOwner(params.context);
  const runId = params.context?.runId;
  const { readScopedCardToolParams, scopedCardMutation, claimedCardMutation } =
    createWorkboardCardMutations(store, ownerId, runId);
  const tools: AnyAgentTool[] = [
    {
      name: "workboard_list",
      label: "Workboard List",
      description:
        "List Workboard cards with compact claim and diagnostic state. Use before choosing or routing board work.",
      parameters: toolSchemas.list,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        if (record.refreshDiagnostics === true) {
          await store.refreshDiagnostics();
        }
        const status = typeof record.status === "string" ? record.status : undefined;
        const agentId = typeof record.agentId === "string" ? record.agentId : undefined;
        const tenant = typeof record.tenant === "string" ? record.tenant : undefined;
        const boardId = typeof record.boardId === "string" ? record.boardId : undefined;
        const limit = resolveIntegerOption(record.limit, 50, { min: 1, max: 200 });
        const cards = (await store.list({ boardId }))
          .filter((card) => record.includeArchived === true || !card.metadata?.archivedAt)
          .filter((card) => !status || card.status === status)
          .filter((card) => !agentId || card.agentId === agentId)
          .filter((card) => !tenant || card.metadata?.automation?.tenant === tenant)
          .slice(0, limit)
          .map(summarizeCard);
        return jsonResult({ cards });
      },
    },
    {
      name: "workboard_create",
      label: "Workboard Create",
      description:
        "Create a Workboard card, optionally with parent dependencies, tenant, skills, workspace, and key to prevent duplicate requests. Sessions boards do not hold cards; use workboard_sessions_board_read/update/move for them.",
      parameters: toolSchemas.create,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        normalizeCappedStringList(record.parents, "parents");
        return jsonResult({
          card: redactClaimToken(
            await store.create(record, { ownerId, token: record.token as string | undefined }),
          ),
        });
      },
    },
    {
      name: "workboard_link",
      label: "Workboard Link",
      description:
        "Link a parent card to a child card so the child becomes ready only after parents are done.",
      parameters: toolSchemas.link,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const parentId = readStringParam(record, "parentId", { required: true });
        const childId = readStringParam(record, "childId", { required: true });
        const token = record.token as string | undefined;
        return jsonResult({
          card: redactClaimToken(
            await store.linkCards(
              (await store.requireCardByIdOrPrefix(parentId)).id,
              (await store.requireCardByIdOrPrefix(childId)).id,
              { ownerId, token },
            ),
          ),
        });
      },
    },
    {
      name: "workboard_read",
      label: "Workboard Read",
      description:
        "Read one Workboard card and return bounded worker context with notes, attempts, comments, proof, links, and diagnostics.",
      parameters: CardIdSchema,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const id = readStringParam(record, "id", { required: true });
        const { card, workerContext } = await store.readWithWorkerContext(id, {
          allowPrefix: true,
        });
        return jsonResult({
          card: redactClaimToken(card),
          workerContext,
        });
      },
    },
    {
      name: "workboard_claim",
      label: "Workboard Claim",
      description:
        "Claim a Workboard card for this agent and move backlog/todo cards into running. Returns a claim token for heartbeats and release.",
      parameters: toolSchemas.claim,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const id = readStringParam(record, "id", { required: true });
        const card = await store.requireCardByIdOrPrefix(id);
        const claimed = await store.claim(card.id, {
          ownerId,
          ttlSeconds: record.ttlSeconds,
        });
        return jsonResult({ ...claimed, card: redactClaimToken(claimed.card) });
      },
    },
    {
      name: "workboard_heartbeat",
      label: "Workboard Heartbeat",
      description:
        "Refresh this agent's Workboard claim heartbeat. Use during long-running card work so diagnostics do not mark it stale.",
      parameters: toolSchemas.heartbeat,
      execute: scopedCardMutation((id, record, scope) =>
        store.heartbeat(id, { ...scope, note: record.note }),
      ),
    },
    {
      name: "workboard_release",
      label: "Workboard Release",
      description:
        "Release this agent's Workboard claim. Omitting status only clears the claim and preserves the current card status, including running. Pass status (e.g. todo, ready, or review) to pause or hand off work.",
      parameters: toolSchemas.release,
      execute: scopedCardMutation((id, record, scope) =>
        store.releaseClaim(id, { ...scope, status: record.status }),
      ),
    },
    {
      name: "workboard_comment",
      label: "Workboard Comment",
      description: "Append a compact comment to a Workboard card.",
      parameters: toolSchemas.comment,
      execute: scopedCardMutation((id, record, scope) =>
        store.addComment(id, { body: record.body }, scope),
      ),
    },
    {
      name: "workboard_proof",
      label: "Workboard Proof",
      description:
        "Attach proof or artifact metadata to a Workboard card after running tests, checks, or producing screenshots/logs. The person judges finished work from it: give each check its status, label screenshots (Before, After) and pass the pull request URL as url. Returns proofId; pass it to workboard_complete when that call reports the terminal status for this proof.",
      parameters: toolSchemas.proof,
      execute: async (_toolCallId, rawParams) => {
        const { record, id, scope } = await readScopedCardToolParams(rawParams);
        const hasArtifact =
          (typeof record.artifactPath === "string" && record.artifactPath.trim() !== "") ||
          (typeof record.url === "string" && record.url.trim() !== "");
        const card = hasArtifact
          ? await store.addProofWithArtifact(
              id,
              record,
              {
                label: record.label,
                path: record.artifactPath,
                url: record.url,
              },
              scope,
            )
          : await store.addProof(id, record, scope);
        const result = redactedProofResult(card);
        const file = typeof record.artifactPath === "string" ? record.artifactPath.trim() : "";
        if (!file || !isProofFilePath(file)) {
          return result;
        }
        try {
          const worktree = params.context?.sandboxed ? undefined : await params.worktreeDir?.();
          const copy = await readProofFile([worktree, params.context?.workspaceDir], file);
          const label = typeof record.label === "string" ? record.label : record.note;
          await store.addAttachment(
            id,
            { ...copy, note: label },
            scope,
            params.context?.assertInputCommitAllowed,
          );
          return result;
        } catch (error) {
          return jsonResult({
            ...asNonArrayRecord(result.details),
            fileNotCopied: formatErrorMessage(error),
          });
        }
      },
    },
    {
      name: "workboard_report",
      label: "Workboard Report",
      description:
        "Orchestrator only: what the person sees for a card. line is one sentence on what is true now and who moves next; set it on every change. ask adds a question only the person can answer, or a merge, ship or post decision; it stays until they answer. next offers them a step on finished work: try (with url) or merge_branch; set none once it no longer applies. verified lists proof or attachment ids you opened and checked yourself; never mark a worker's claim you did not check. A pull request linked in proof gets its own Land button. When the person says yes to a merge, ship or post, that same card is reopened: do the work on it, never on a new card, close it as done once verified, or block it and say what failed.",
      parameters: toolSchemas.report,
      execute: async (_toolCallId, rawParams) => {
        const record = asNonArrayRecord(rawParams);
        const card = await store.requireCardByIdOrPrefix(
          readStringParam(record, "id", { required: true }),
        );
        return jsonResult({
          card: redactClaimToken(
            await reportWorkboardCard({
              store,
              id: card.id,
              input: record,
              caller: params.context,
            }),
          ),
        });
      },
    },
    {
      name: "workboard_complete",
      label: "Workboard Complete",
      description:
        "Complete a claimed Workboard card with a structured summary, proof, artifacts, and created-card manifest.",
      parameters: toolSchemas.complete,
      execute: claimedCardMutation((id, record, scope) => store.complete(id, record, scope)),
    },
    {
      name: "workboard_verify",
      label: "Workboard Verify",
      description:
        "Record your check of a Workboard card's result: what you checked and what you concluded. Evidence only; it never changes the card's status.",
      parameters: toolSchemas.verify,
      execute: scopedCardMutation((id, record, scope) => store.verify(id, record, scope)),
    },
    {
      name: "workboard_attachment_add",
      label: "Workboard Attachment Add",
      description:
        "Store a small Workboard attachment in plugin SQLite KV and link it to the card.",
      parameters: toolSchemas.attachment_add,
      execute: scopedCardMutation((id, record, scope) =>
        store.addAttachment(id, record, scope, params.context?.assertInputCommitAllowed),
      ),
    },
    {
      name: "workboard_attachment_read",
      label: "Workboard Attachment Read",
      description: "Read one Workboard attachment from plugin SQLite KV.",
      parameters: toolSchemas.attachment_read,
      execute: async (_toolCallId, rawParams) => {
        const id = readStringParam(rawParams as Record<string, unknown>, "id", {
          required: true,
        });
        const attachment = await store.getAttachment(id);
        if (!attachment) {
          throw new Error(`attachment not found: ${id}`);
        }
        const { mimeType } = attachment.attachment;
        // As an image block the model sees the screenshot instead of its base64 text.
        if (mimeType && /^image\/(?:gif|jpeg|png|webp)$/.test(mimeType)) {
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(attachment.attachment) },
              { type: "image" as const, data: attachment.contentBase64, mimeType },
            ],
            details: { attachment: attachment.attachment },
          };
        }
        return jsonResult(attachment);
      },
    },
    {
      name: "workboard_attachment_delete",
      label: "Workboard Attachment Delete",
      description: "Delete one Workboard attachment from plugin SQLite KV and the card index.",
      parameters: toolSchemas.attachment_delete,
      execute: scopedCardMutation((id, record, scope) => {
        const attachmentId = readStringParam(record, "attachmentId", { required: true });
        return store.deleteAttachment(id, attachmentId, scope);
      }),
    },
    {
      name: "workboard_block",
      label: "Workboard Block",
      description: "Block a claimed Workboard card with a durable reason and release the claim.",
      parameters: toolSchemas.block,
      execute: claimedCardMutation((id, record, scope) => store.block(id, record, scope)),
    },
    {
      name: "workboard_unblock",
      label: "Workboard Unblock",
      description: "Move a blocked Workboard card back to todo after adding enough context.",
      parameters: CardIdSchema,
      execute: scopedCardMutation((id, _record, scope) => store.unblock(id, scope)),
    },
    {
      name: "workboard_move",
      label: "Workboard Move",
      description:
        "Move a Workboard card to another status. Claimed cards require matching claim scope.",
      parameters: toolSchemas.move,
      execute: scopedCardMutation((id, record, scope) =>
        store.move(id, record.status, undefined, scope),
      ),
    },
    ...createWorkboardOrchestrationTools({ store, ownerId, runId, gateway: params.gateway }),
  ];
  if (followUps) {
    tools.push({
      name: "workboard_assign",
      label: "Manage Worker Assignment",
      description:
        "Start a managed assignment on an unassigned card in the operator turn. Reserve downstream integration and QA workers now; they can stay idle until their inputs are ready. Later worker-reply turns cannot start independent assignments. Only the creating coordinator can stop or replace its worker. Replace waits for Stop to settle and returns a fresh idle worker of the same agent. In a Git project each write-capable worker gets its own branch and checkout. Send the brief to worker.sessionKey with sessions_send after success.",
      parameters: toolSchemas.assign,
      execute: async (toolCallId, rawParams) => {
        const { record, id } = await readScopedCardToolParams(rawParams);
        const action = readStringParam(record, "action", { required: true });
        if (action !== "start" && action !== "stop" && action !== "replace") {
          throw new Error("Choose start, stop, or replace.");
        }
        if (
          action !== "start" &&
          ["agentId", "label", "permissionMode", "silenceMinutes", "deadlineMinutes", "note"].some(
            (key) => record[key] !== undefined,
          )
        ) {
          throw new Error("Only start accepts worker or follow-up settings.");
        }
        const input =
          action === "start"
            ? ({
                action,
                agentId: readStringParam(record, "agentId", { required: true }),
                label: readStringParam(record, "label"),
                permissionMode: record.permissionMode === "read-only" ? "read-only" : undefined,
                silenceMinutes: record.silenceMinutes as number | undefined,
                deadlineMinutes: record.deadlineMinutes as number | undefined,
                note: readStringParam(record, "note"),
              } as const)
            : ({
                action,
                expectedWorkerSessionKey: readStringParam(record, "expectedWorkerSessionKey", {
                  required: true,
                }),
              } as const);
        const result = await followUps.assign(id, input, params.context ?? {}, toolCallId);
        return jsonResult({ ...result, card: redactClaimToken(result.card) });
      },
    });
    tools.push({
      name: "workboard_follow",
      label: "Workboard Follow",
      description:
        "Stop waiting inside the turn. After a worker session accepts a card's brief, pass id and workerSessionKey: this records the handoff, sets this session's task line, and wakes this session once if the worker goes quiet, its result goes unseen, or the deadline passes. Closing the card cancels it. Before giving the card to a different worker, follow the new one first and send its brief only if accepted: it is refused while the old worker still runs. Then end the turn. A worker waiting on an external result passes id, watchPath and watchFor instead, then ends its turn; Workboard checks the file and wakes it.",
      parameters: toolSchemas.follow,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const watchPath = readStringParam(record, "watchPath");
        const context = params.context;
        const caller = {
          sessionKey: context?.sessionKey,
          sessionId: context?.sessionId,
          agentId: context?.agentId,
          workspaceRoot: context?.sandboxed
            ? undefined
            : (context?.fsPolicy?.root ?? context?.workspaceDir),
        };
        if (watchPath) {
          const { id } = await store.requireCardByIdOrPrefix(
            readStringParam(record, "id", { required: true }),
          );
          const card = await followUps.watch(
            id,
            { path: watchPath, contains: (record.watchFor as string[] | undefined) ?? [] },
            caller,
          );
          return jsonResult({ card: redactClaimToken(card) });
        }
        const { id } = await readScopedCardToolParams(rawParams);
        const workerSessionKey = readStringParam(record, "workerSessionKey", { required: true });
        const card = await followUps.follow(
          id,
          {
            workerSessionKey,
            runId: readStringParam(record, "runId"),
            silenceMinutes: record.silenceMinutes as number | undefined,
            deadlineMinutes: record.deadlineMinutes as number | undefined,
            note: readStringParam(record, "note"),
          },
          caller,
        );
        return jsonResult({ card: redactClaimToken(card) });
      },
    });
  }
  const closing = new Set([
    "workboard_complete",
    "workboard_block",
    "workboard_move",
    "workboard_unblock",
    "workboard_protocol_violation",
  ]);
  for (const tool of tools) {
    const execute = tool.execute;
    tool.execute = (...args) =>
      store.runOperation(async () => {
        const result = await execute(...args);
        if (followUps && closing.has(tool.name)) {
          const id = readStringParam(asRecord(asRecord(result.details).card), "id");
          if (id) {
            // The card change is committed; the sweep retries a follow-up that fails here.
            const card = await followUps.sync(id, params.context).catch(() => undefined);
            if (
              params.context &&
              card?.status === "done" &&
              (tool.name === "workboard_complete" ||
                (tool.name === "workboard_move" && asRecord(args[1]).status === "done"))
            ) {
              const handoff = await followUps.completionHandoff(card, params.context);
              if (handoff) {
                return jsonResult({ ...asRecord(result.details), handoff });
              }
            }
          }
        }
        return result;
      });
  }
  return tools;
}
