import { tryResolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import { jsonResult } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type {
  AnyAgentTool,
  OpenClawConfig,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isSubagentSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { Type, type Static, type TProperties, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { SWITCHBOARD_COLUMNS, type SwitchboardCard } from "./contract.js";
import type { CardMutation } from "./operations.js";
import { readSwitchboardProof } from "./proof-file.js";
import type { SwitchboardStore } from "./store.js";

const obj = <const P extends TProperties>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
const text = (description?: string) => Type.String({ minLength: 1, pattern: "\\S", description });
const columnField = Type.Union(
  SWITCHBOARD_COLUMNS.map((name) => Type.Literal(name)),
  { description: "Column on Switchboard." },
);
const cardIdField = text("Switchboard card ID.");
const sessionKeys = Type.Optional(
  Type.Array(text(), {
    description: "The complete list of linked sessions. An empty list removes the links.",
  }),
);
const fields = {
  notes: Type.Optional(
    Type.String({
      description:
        "Private working notes, such as a worker brief. Not shown on the board; tell the person what happened with switchboard_report.",
    }),
  ),
  column: Type.Optional(columnField),
  sessionKeys,
  priority: Type.Optional(
    Type.Union((["low", "normal", "high", "urgent"] as const).map((x) => Type.Literal(x))),
  ),
  labels: Type.Optional(Type.Array(text())),
  sourceUrl: Type.Optional(text()),
  position: Type.Optional(Type.Number()),
};
const reportSchema = obj({
  cardId: cardIdField,
  column: Type.Optional(columnField),
  sessionKeys,
  line: Type.Optional(Type.String({ maxLength: 240 })),
  actions: Type.Optional(
    Type.Array(
      Type.Union([obj({ label: text(), reply: text() }), obj({ label: text(), url: text() })]),
      {
        description:
          "Replace the card’s buttons. Give each one a label and either a reply or a web address. An empty list clears the buttons.",
      },
    ),
  ),
  asks: Type.Optional(
    Type.Array(
      obj({
        kind: Type.Union(
          (["question", "merge", "ship", "post"] as const).map((x) => Type.Literal(x)),
        ),
        text: text("The question in plain words, so the person can answer at once."),
        options: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 80, pattern: "\\S" }), {
            minItems: 2,
            maxItems: 6,
            description:
              "Short answers the person can pick. Leave out when the person has to type the answer.",
          }),
        ),
        fact: Type.Optional(
          Type.String({
            maxLength: 240,
            description: "One short line with only what the person needs to know to decide.",
          }),
        ),
      }),
      { description: "Questions or decisions for the person, shown on the card." },
    ),
  ),
  withdraw: Type.Optional(
    Type.Array(text(), {
      description: "IDs of asks the person answered or that no longer apply.",
    }),
  ),
  verified: Type.Optional(
    Type.Array(text(), { description: "IDs of the evidence you personally checked." }),
  ),
  next: Type.Optional(
    Type.Union([
      obj({ kind: Type.Literal("try"), url: text() }),
      obj({ kind: Type.Literal("merge_branch") }),
      obj({ kind: Type.Literal("none") }),
    ]),
  ),
});
const proofFields = {
  label: Type.Optional(text()),
  status: Type.Union(
    (["passed", "failed", "skipped", "unknown"] as const).map((x) => Type.Literal(x)),
  ),
  command: Type.Optional(text()),
  url: Type.Optional(text()),
  note: Type.Optional(text()),
  artifactPath: Type.Optional(
    text("A screenshot or proof file in this session’s workspace to copy onto the card."),
  ),
};
const proofSchema = obj({ cardId: cardIdField, ...proofFields });
const resultProofSchema = obj(proofFields);
const schemas = {
  assign: obj({
    cardId: cardIdField,
    agentId: text("Worker agent ID."),
    label: Type.Optional(text("A distinct name for another assignment to this agent.")),
  }),
  list: obj({ column: Type.Optional(columnField), includeArchived: Type.Optional(Type.Boolean()) }),
  read: obj({ cardId: cardIdField }),
  create: obj({ title: text(), ...fields }),
  update: obj({ cardId: cardIdField, title: Type.Optional(text()), ...fields }),
  move: obj({ cardId: cardIdField, column: columnField }),
  report: reportSchema,
  archive: obj({
    cardId: cardIdField,
    archived: Type.Boolean({ description: "True to archive the card, false to restore it." }),
  }),
  delete: obj({ cardId: cardIdField }),
  comment: obj({ cardId: cardIdField, body: text() }),
  proof: proofSchema,
  attachment_read: obj({ attachmentId: text("Switchboard attachment ID.") }),
  result: obj({
    cardId: Type.Optional(text("Switchboard card ID, needed only when you work on several cards.")),
    note: text("What changed in your result, in one or two plain sentences."),
    changesOutcome: Type.Boolean({
      description:
        "True when this changes the outcome you reported, such as a different result, a new problem, or something the person must decide. False for extra detail, a re-check, or proof of what you already reported.",
    }),
    proof: Type.Optional(resultProofSchema),
  }),
};
export const SWITCHBOARD_TOOLS = Object.keys(schemas).map((key) => "switchboard_" + key);

export function resolveOrchestratorAgentId(config: OpenClawConfig): string | undefined {
  const systemAgentId = config.agents?.defaults?.systemAgent?.agentId?.trim();
  return systemAgentId ? normalizeAgentId(systemAgentId) : tryResolveDefaultAgentId(config);
}

function webLink(url: string) {
  if (!["http:", "https:"].includes(URL.parse(url)?.protocol ?? "")) {
    throw new Error("Use an HTTP or HTTPS link.");
  }
}

export function createSwitchboardTools(
  context: OpenClawPluginToolContext,
  store: SwitchboardStore,
  gateway: Pick<
    OpenClawPluginApi["runtime"]["gateway"],
    "withSessionFacts" | "createWorkerSession"
  >,
  changed: () => void,
  followUp: (card: SwitchboardCard, wake: boolean) => void,
): AnyAgentTool[] {
  const config = context.runtimeConfig ?? context.config;
  const { agentId: chatAgentId, sessionKey } = context;
  if (!config || !sessionKey || !chatAgentId) {
    return [];
  }
  const make = <S extends TSchema>(
    name: keyof typeof schemas,
    label: string,
    description: string,
    schema: S,
    execute: (input: Static<S>) => ReturnType<AnyAgentTool["execute"]>,
  ): AnyAgentTool => ({
    name: "switchboard_" + name,
    label,
    description,
    parameters: schema,
    execute: async (_callId, input) => {
      if (!Value.Check(schema, input)) {
        throw new Error("Invalid Switchboard arguments. Check the fields for this tool.");
      }
      return execute(input);
    },
  });
  async function readProof({ artifactPath, ...proof }: Static<typeof resultProofSchema>) {
    if (proof.url) {
      webLink(proof.url);
    }
    if (!artifactPath) {
      return { proof };
    }
    const workspace = context.fsPolicy?.root ?? context.workspaceDir;
    if (context.sandboxed || !workspace) {
      throw new Error("Copy proof from a conversation with access to its local workspace.");
    }
    const file = await readSwitchboardProof(workspace, artifactPath);
    context.assertInputCommitAllowed?.();
    return { proof, file };
  }
  if (chatAgentId !== resolveOrchestratorAgentId(config)) {
    return [
      make(
        "result",
        "Update your Switchboard result",
        "After you returned your result, use this to correct it or add proof. It records the change on the card you work on and tells the orchestrator, so you do not also need to message it.",
        schemas.result,
        async ({ proof, cardId, note, changesOutcome }) => {
          const card = await store.execute("mutate", {
            kind: "result",
            sessionKey,
            id: cardId,
            note,
            ...(proof && (await readProof(proof))),
          });
          changed();
          followUp(card, changesOutcome);
          return jsonResult({ card: { id: card.id, title: card.title } });
        },
      ),
    ];
  }
  if (context.backgroundRun || isSubagentSessionKey(sessionKey)) {
    return [];
  }
  const by = { agentId: chatAgentId, sessionKey };
  async function checkLinks(keys: string[] | undefined) {
    if (!keys?.length) {
      return;
    }
    await gateway.withSessionFacts(
      {
        sessionKeys: [...new Set(keys)],
        archived: "all",
        includeGlobal: true,
        includeUnknown: true,
      },
      async ({ sessions }) => {
        const visible = new Set(sessions.filter((row) => !row.unavailable).map((row) => row.key));
        if (keys.some((key) => !visible.has(key))) {
          throw new Error("A linked session is unavailable to this conversation.");
        }
      },
    );
  }
  async function mutate(input: CardMutation) {
    const card = await store.execute("mutate", input);
    changed();
    if (input.kind === "proof") {
      return jsonResult({
        card,
        proofId: card.proof?.at(-1)?.id,
        ...(input.file && {
          attachmentId: card.attachments?.at(-1)?.id,
          copyNote: input.file.copyNote,
        }),
      });
    }
    return jsonResult({ card });
  }
  function summary(card: SwitchboardCard) {
    return {
      id: card.id,
      title: card.title,
      column: card.column,
      sessionKeys: card.sessionKeys,
      archivedAt: card.archivedAt,
      line: card.report?.line,
      ...(card.followUp && card.followUp.heard < card.followUp.revision
        ? { newWorkerResult: true }
        : {}),
    };
  }
  const createWorker = gateway.createWorkerSession;
  return [
    ...(createWorker
      ? [
          make(
            "assign",
            "Assign a Switchboard worker",
            "Create or recover an idle worker with the agent’s configured tools. Use worker.sessionKey to send its brief. In chat, refer to the card by title and to its worker as “the worker on this card”. Keep technical identifiers in tool calls unless the person asks for them.",
            schemas.assign,
            async ({ cardId: id, agentId, label }) => {
              const card = await store.execute("read", { id });
              if (card.archivedAt) {
                throw new Error("Restore the card before assigning a worker.");
              }
              const saved = card.workers?.find(
                (item) => item.agentId === agentId && item.label === label,
              );
              if (saved && card.sessionKeys.includes(saved.sessionKey)) {
                return jsonResult({ status: "assigned", worker: saved, card });
              }
              const worker = saved ?? {
                ...(await createWorker({
                  agentId,
                  label,
                  toolCallId: JSON.stringify([id, agentId, label]),
                })),
                agentId,
                label,
              };
              let updated: SwitchboardCard;
              try {
                updated = await store.execute("mutate", { kind: "assign", id, worker, by });
              } catch (error) {
                throw new Error(
                  `Could not link worker ${worker.sessionKey} to the card: ${formatErrorMessage(error)}`,
                  { cause: error },
                );
              }
              changed();
              return jsonResult({ status: saved ? "assigned" : "idle", worker, card: updated });
            },
          ),
        ]
      : []),
    make(
      "list",
      "List Switchboard cards",
      "List the orchestrator’s cards by their saved column. A card whose worker changed its result since you last heard about it has newWorkerResult.",
      schemas.list,
      async (input) => jsonResult({ cards: (await store.execute("list", input)).map(summary) }),
    ),
    make(
      "read",
      "Read Switchboard card",
      "Read the card, its current column, linked sessions, open decisions, and proof. In replies, use the card title and describe the work in ordinary language.",
      schemas.read,
      async ({ cardId: id }) => jsonResult({ card: await store.execute("read", { id }) }),
    ),
    make(
      "create",
      "Create Switchboard card",
      "Create a card directly in its chosen column. New cards start in Parked by default.",
      schemas.create,
      async (input) => {
        await checkLinks(input.sessionKeys);
        if (input.sourceUrl) {
          webLink(input.sourceUrl);
        }
        return mutate({ kind: "create", fields: input, by });
      },
    ),
    make(
      "update",
      "Edit Switchboard card",
      "Edit a card’s title, notes, links, or placement. Linked sessions are informational.",
      schemas.update,
      async ({ cardId: id, ...input }) => {
        await checkLinks(input.sessionKeys);
        if (input.sourceUrl) {
          webLink(input.sourceUrl);
        }
        return mutate({ kind: "update", id, fields: input, by });
      },
    ),
    make(
      "move",
      "Move Switchboard card",
      "Put this card in the chosen column immediately. Only the orchestrator places cards.",
      schemas.move,
      async ({ cardId: id, column }) => mutate({ kind: "update", id, fields: { column }, by }),
    ),
    make(
      "report",
      "Report on Switchboard",
      "In one update, place the card and tell the person what happened. Ask questions with their answers to pick, and offer link buttons for next steps. When the person answers, withdraw the questions they answered and continue the same card.",
      schemas.report,
      async ({ cardId: id, ...input }) => {
        await checkLinks(input.sessionKeys);
        for (const action of input.actions ?? []) {
          if ("url" in action) {
            webLink(action.url);
          }
        }
        if (input.next?.kind === "try") {
          webLink(input.next.url);
        }
        return mutate({ kind: "report", id, fields: input, by });
      },
    ),
    make(
      "comment",
      "Comment on Switchboard",
      "Append a note to the card’s history.",
      schemas.comment,
      async ({ cardId: id, body }) => mutate({ kind: "comment", id, body }),
    ),
    make(
      "proof",
      "Add Switchboard proof",
      "Record a check, a result, or a proof file on this card. Use switchboard_attachment_read to inspect a copied file.",
      schemas.proof,
      async ({ cardId: id, ...proof }) =>
        mutate({ kind: "proof", id, ...(await readProof(proof)) }),
    ),
    make(
      "attachment_read",
      "Read Switchboard attachment",
      "Open an attachment by its ID to check the evidence.",
      schemas.attachment_read,
      async (input) => {
        const item = await store.execute("attachment", { id: input.attachmentId });
        const mimeType = item.attachment.mimeType;
        if (mimeType && /^image\/(?:gif|jpeg|png|webp)$/.test(mimeType)) {
          return {
            content: [{ type: "image" as const, data: item.contentBase64, mimeType }],
            details: { attachment: item.attachment },
          };
        }
        return jsonResult(
          mimeType?.startsWith("text/")
            ? {
                attachment: item.attachment,
                text: Buffer.from(item.contentBase64, "base64").toString("utf8"),
              }
            : item,
        );
      },
    ),
    make(
      "archive",
      "Archive or restore Switchboard card",
      "Archive a card or return it to its saved column.",
      schemas.archive,
      async ({ cardId: id, archived }) => mutate({ kind: "archive", id, archived }),
    ),
    make(
      "delete",
      "Delete Switchboard card",
      "Permanently delete a card and its attachments.",
      schemas.delete,
      async (input) => {
        const result = await store.execute("delete", { id: input.cardId });
        if (result.deleted) {
          changed();
        }
        return jsonResult(result);
      },
    ),
  ];
}
