import { readStringParam } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  definePluginEntry,
  type OpenClawPluginGatewayEvents,
} from "openclaw/plugin-sdk/plugin-entry";
import { createSwitchboardStore } from "./src/store.js";
import { createSwitchboardTools, SWITCHBOARD_TOOLS } from "./src/tools.js";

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
    api.registerService({
      id: "switchboard-events",
      start(ctx) {
        events = ctx.gatewayEvents;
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
      async ({ respond }) => {
        try {
          respond(true, { cards: await store.execute("list", {}) });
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
    api.registerTool(
      (context) =>
        createSwitchboardTools(context, store, api.runtime.gateway, () =>
          events?.emit("changed", {}, { scope: "operator.read" }),
        ),
      { names: SWITCHBOARD_TOOLS, optional: true },
    );
  },
});
