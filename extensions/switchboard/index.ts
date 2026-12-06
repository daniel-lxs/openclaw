import { readStringParam } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  definePluginEntry,
  type OpenClawPluginGatewayEvents,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveMainSessionKeyFromConfig } from "openclaw/plugin-sdk/system-event-runtime";
import type { SwitchboardCard, SwitchboardCardList } from "./src/contract.js";
import type { CardMutation } from "./src/operations.js";
import { createSwitchboardStore } from "./src/store.js";
import {
  createSwitchboardTools,
  resolveOrchestratorAgentId,
  SWITCHBOARD_TOOLS,
} from "./src/tools.js";

export default definePluginEntry({
  id: "switchboard",
  name: "Switchboard",
  description: "Your orchestrator’s task board, decisions, and proof.",
  register(api) {
    if (api.registrationMode === "cli-metadata") {
      return;
    }
    const store = createSwitchboardStore(api.runtimeSource);
    let events: OpenClawPluginGatewayEvents | undefined;
    const sending = new Set<string>();
    async function followUp(card: SwitchboardCard, wake = true) {
      const pending = card.followUp;
      const contextKey = `switchboard:result:${card.id}:${pending?.revision}`;
      if (!pending || pending.heard >= pending.revision || sending.has(contextKey)) {
        return;
      }
      sending.add(contextKey);
      try {
        const { agentId, sessionKey } = pending.to;
        const [headline, note] = card.comments?.at(-1)?.body.split(/\n\n(.*)/su) ?? [];
        const update = `Worker update on “${card.title}”: ${note ?? headline}`;
        const text = note ? `${headline}\n\n${update}` : update;
        if (!wake) {
          api.runtime.system.enqueueSystemEvent(text, { agentId, sessionKey, contextKey });
          await store.execute("mutate", { kind: "heard", id: card.id, revision: pending.revision });
          return;
        }
        const expectedTarget = await api.runtime.system.captureSessionEventTarget(
          agentId,
          sessionKey,
        );
        const receipt = api.runtime.system.enqueueSessionEvent(text, {
          agentId,
          sessionKey,
          contextKey,
          expectedTarget,
        });
        const accepted = await receipt.accepted;
        if (!accepted.ok) {
          throw new Error(accepted.error);
        }
        const outcome = await receipt.settled;
        if (outcome.status !== "completed" || !outcome.executionStarted) {
          throw new Error(outcome.error ?? outcome.status);
        }
        await store.execute("mutate", { kind: "heard", id: card.id, revision: pending.revision });
      } catch (error) {
        api.logger.warn(
          `Switchboard could not tell the orchestrator about card ${card.id}: ${formatErrorMessage(error)}`,
        );
      } finally {
        sending.delete(contextKey);
      }
    }
    api.registerService({
      id: "switchboard-events",
      start(ctx) {
        events = ctx.gatewayEvents;
        void store.execute("list", {}).then(
          (cards) => cards.forEach((card) => void followUp(card)),
          (error: unknown) => api.logger.warn(formatErrorMessage(error)),
        );
      },
      stop() {
        events = undefined;
      },
    });
    api.lifecycle.registerRuntimeLifecycle({
      id: "switchboard-store",
      dispose: () => store.close(),
      cleanup: ({ reason, sessionKey, runId }) => {
        if (!sessionKey && !runId && (reason === "disable" || reason === "restart")) {
          return store.close();
        }
        return undefined;
      },
    });
    api.session.controls.registerControlUiDescriptor({
      surface: "tab",
      id: "switchboard",
      label: "Switchboard",
      icon: "kanban",
      group: "control",
      requiredScopes: ["operator.read"],
    });
    api.registerGatewayMethod(
      "switchboard.cards.list",
      async ({ context, respond }) => {
        try {
          const agentId = resolveOrchestratorAgentId(context.getRuntimeConfig());
          const orchestrator = agentId
            ? { agentId, sessionKey: resolveMainSessionKeyFromConfig() }
            : undefined;
          respond(true, {
            cards: await store.execute("list", {}),
            orchestrator,
          } satisfies SwitchboardCardList);
        } catch (error) {
          respond(false, undefined, {
            code: "switchboard_error",
            message: formatErrorMessage(error),
          });
        }
      },
      { scope: "operator.read" },
    );
    api.registerGatewayMethod(
      "switchboard.attachments.get",
      async ({ params, respond }) => {
        try {
          respond(
            true,
            await store.execute("attachment", {
              id: readStringParam(params, "id", { required: true }),
            }),
          );
        } catch (error) {
          respond(false, undefined, {
            code: "switchboard_error",
            message: formatErrorMessage(error),
          });
        }
      },
      { scope: "operator.read" },
    );
    const changed = () => events?.emit("changed", {}, { scope: "operator.read" });
    function registerCardMutation(
      method: string,
      mutation: (id: string, params: Record<string, unknown>) => CardMutation,
    ) {
      api.registerGatewayMethod(
        method,
        async ({ params, respond }) => {
          try {
            const id = readStringParam(params, "cardId", { required: true });
            const card = await store.execute("mutate", mutation(id, params));
            respond(true, { card });
            changed();
          } catch (error) {
            respond(false, undefined, {
              code: "switchboard_error",
              message: formatErrorMessage(error),
            });
          }
        },
        { scope: "operator.write" },
      );
    }
    registerCardMutation("switchboard.cards.archive", (id) => ({
      kind: "archive",
      id,
      archived: true,
    }));
    registerCardMutation("switchboard.asks.answer", (id, { answers }) => {
      if (
        !Array.isArray(answers) ||
        !answers.length ||
        !answers.every(
          (item: unknown): item is { id: string; answer: string } =>
            typeof item === "object" &&
            item !== null &&
            "id" in item &&
            typeof item.id === "string" &&
            "answer" in item &&
            typeof item.answer === "string" &&
            Boolean(item.answer.trim()),
        )
      ) {
        throw new Error("Give each answer a question ID and some words.");
      }
      return { kind: "answer", id, answers };
    });
    api.registerTool(
      (context) =>
        createSwitchboardTools(
          context,
          store,
          api.runtime,
          changed,
          (card, wake) => void followUp(card, wake),
        ),
      { names: SWITCHBOARD_TOOLS, optional: true },
    );
  },
});
