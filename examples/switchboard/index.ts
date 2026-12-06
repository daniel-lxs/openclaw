import { readStringParam } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { buildAgentMainSessionKey } from "openclaw/plugin-sdk/routing";
import { assignableAgentIds } from "./src/assign.js";
import { SWITCHBOARD_PLUGIN_ID, type SwitchboardCardList } from "./src/contract.js";
import { createSwitchboardStore } from "./src/store.js";
import {
  createSwitchboardTools,
  resolveOrchestratorAgentId,
  SWITCHBOARD_TOOLS,
} from "./src/tools.js";
import { registerWorkerNotices } from "./src/worker-notices.js";

export default definePluginEntry({
  id: SWITCHBOARD_PLUGIN_ID,
  name: "Switchboard",
  description: "Your orchestrator’s task board, decisions, and proof.",
  register(api) {
    if (api.registrationMode === "cli-metadata") {
      return;
    }
    const store = createSwitchboardStore(api.runtime.state);
    const { changed, followUp, track } = registerWorkerNotices(api, store);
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
          const config = context.getRuntimeConfig();
          const agentId = resolveOrchestratorAgentId(config);
          const orchestrator = agentId
            ? {
                agentId,
                sessionKey: buildAgentMainSessionKey({ agentId, mainKey: config.session?.mainKey }),
              }
            : undefined;
          respond(true, {
            cards: await store.execute("list", {}),
            orchestrator,
            needsWorker: Boolean(agentId && !assignableAgentIds(config, agentId).length),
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
    api.registerGatewayMethod(
      "switchboard.asks.answer",
      async ({ params, respond }) => {
        try {
          const answers: unknown = params.answers;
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
          respond(true, {
            card: await store.execute("mutate", {
              kind: "answer",
              id: readStringParam(params, "cardId", { required: true }),
              answers,
            }),
          });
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
    api.registerTool(
      (context) => createSwitchboardTools(context, store, api.runtime, changed, followUp, track),
      { names: SWITCHBOARD_TOOLS, optional: true },
    );
  },
});
