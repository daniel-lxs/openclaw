import { randomUUID } from "node:crypto";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  ErrorCodes,
  errorShape,
  type GatewayRequestHandlerOptions,
} from "openclaw/plugin-sdk/gateway-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type OpenClawPluginNodeHostCommand,
} from "openclaw/plugin-sdk/plugin-entry";
import { Value } from "typebox/value";
import { createCapturePolicy } from "./src/capture-policy.js";
import { resolveScreenWatchConfig } from "./src/config.js";
import {
  DraftAutomation,
  SCREEN_WATCH_DRAFT_TOOL,
  SCREEN_WATCH_READ_TOOL,
} from "./src/draft-automation.js";
import type { Draft } from "./src/drafts.js";
import { isCaptureHelperAvailable } from "./src/node-host.js";
import {
  SCREEN_WATCH_CAPTURE_COMMAND,
  SCREEN_WATCH_WINDOWS_COMMAND,
  type CaptureParams,
} from "./src/protocol.js";
import { ScreenWatchService, type WatchRecord } from "./src/service.js";
import {
  createDraftTools,
  createScreenWatchTool,
  runScreenWatchAction,
  screenWatchParameters,
  type ScreenWatchParams,
} from "./src/tool.js";

const PLUGIN_ID = "screen-watch";
const MAX_WATCHES = 64;
const MAX_DRAFTS = 256;
const DRAFT_RETENTION_MS = 30 * 24 * 60 * 60_000;

const screenWatchConfigSchema = { parse: resolveScreenWatchConfig };

const screenWatchNodeHostCommands: OpenClawPluginNodeHostCommand[] = [
  {
    command: SCREEN_WATCH_WINDOWS_COMMAND,
    hasActiveWork: () => false,
    cap: "screen",
    dangerous: false,
    isAvailable: ({ env }) => isCaptureHelperAvailable(env),
    handle: async () => {
      const { handleListWindows } = await import("./src/node-host.js");
      return JSON.stringify(await handleListWindows());
    },
  },
  {
    command: SCREEN_WATCH_CAPTURE_COMMAND,
    hasActiveWork: () => false,
    cap: "screen",
    // Returns raw pixels to its caller, so it stays off unless an operator allows it.
    dangerous: true,
    isAvailable: ({ env }) => isCaptureHelperAvailable(env),
    handle: async (paramsJSON) => {
      const { handleCapture } = await import("./src/node-host.js");
      return JSON.stringify(await handleCapture(JSON.parse(paramsJSON ?? "{}") as CaptureParams));
    },
  },
];

function currentConfig(api: OpenClawPluginApi) {
  return resolveScreenWatchConfig(
    api.runtime.config.current().plugins?.entries?.[PLUGIN_ID]?.config,
  );
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Screen Watch",
  description: "Wake the agent when a watched app window shows a described event",
  configSchema: screenWatchConfigSchema,
  nodeHostCommands: screenWatchNodeHostCommands,
  register(api: OpenClawPluginApi) {
    let service: ScreenWatchService | null = null;
    const serviceToken = randomUUID();
    api.registerNodeInvokePolicy(createCapturePolicy(serviceToken));
    const requireService = () => {
      if (!service) {
        throw new Error("Screen Watch service is not running");
      }
      return service;
    };

    api.registerService({
      id: PLUGIN_ID,
      apiVersion: 2,
      start: async ({ scheduler, invokeNode, getCron }) => {
        if (!invokeNode) {
          throw new Error("Screen Watch needs a Gateway that can reach paired nodes");
        }
        const automation = new DraftAutomation({
          state: api.runtime.state,
          getCron: () => getCron?.(),
          gatewayRequest: (method, params, scope) =>
            api.runtime.gateway.request(method, params, { scopes: [scope] }),
          onRefused: (watchId, problem) => service?.noteDraftRefused(watchId, problem),
          scheduler,
          logger: api.logger,
        });
        const store = api.runtime.state.openKeyedStoreV2<WatchRecord>({
          namespace: "watches",
          maxEntries: MAX_WATCHES,
          overflowPolicy: "reject-new",
        });
        const started = new ScreenWatchService({
          scheduler,
          store,
          config: () => currentConfig(api),
          listNodes: async () => (await api.runtime.nodes.list({ connected: true })).nodes,
          invokeNode: (request) =>
            invokeNode(
              request.command === SCREEN_WATCH_CAPTURE_COMMAND
                ? { ...request, params: { ...(request.params as object), serviceToken } }
                : request,
            ),
          evaluate: (batch, options) => api.runtime.decisions.evaluateV2(batch, options),
          wake: (text, options) =>
            api.runtime.system.enqueueSessionEvent(text, { ...options, createIfMissing: true }),
          triggerDraft: (params) => automation.trigger(params),
          createDraftJob: (params) => automation.create(params),
          removeDraftJob: (jobId) => automation.remove(jobId),
          assertDraftJobSafe: (jobId, watchId) => automation.assertSafe(jobId, watchId),
          drafts: api.runtime.state.openKeyedStoreV2<Draft>({
            namespace: "drafts",
            maxEntries: MAX_DRAFTS,
            defaultTtlMs: DRAFT_RETENTION_MS,
          }),
          // Detached: the draft tool runs inside the Automation's session, and a transcript
          // write to the main session would otherwise carry that session's writer claim.
          notifyDraft: (draft, notice) =>
            runInDetachedAsyncContext(async () => {
              const generation = await api.runtime.system.captureSessionGeneration({
                agentId: draft.agentId,
                sessionKey: `agent:${draft.agentId}:${api.runtime.config.current().session?.mainKey ?? "main"}`,
              });
              if (!generation) {
                return false;
              }
              // No `deliver`: this stays in the transcript and reaches no channel.
              const result = await api.runtime.system.postSessionNotice({
                generation,
                notice,
                idempotencyKey: `screen-watch:${draft.id}`,
              });
              if (result.status !== "posted") {
                api.logger.warn(`screen-watch: draft notice ${JSON.stringify(result)}`);
              }
              return result.status === "posted";
            }),
          note: (text, options) => {
            api.runtime.system.enqueueSystemEvent(text, options);
          },
          logger: api.logger,
        });
        await started.start();
        service = started;
        automation.requestDrain();
      },
      stop: async () => {
        await service?.stop();
        service = null;
      },
    });

    api.registerTool((context) => createScreenWatchTool(context, requireService), {
      name: "screen_watch",
    });
    api.registerTool((context) => createDraftTools(context, requireService), {
      names: [SCREEN_WATCH_READ_TOOL, SCREEN_WATCH_DRAFT_TOOL],
    });

    const respondWith =
      (action: ScreenWatchParams["action"]) =>
      async ({ params, respond }: GatewayRequestHandlerOptions) => {
        try {
          const { agentId, ...rest } = params as ScreenWatchParams & { agentId?: string };
          // The agent tool's schema is checked by the host; Gateway methods arrive raw.
          if (!Value.Check(screenWatchParameters, { ...rest, action })) {
            throw new Error(`Invalid ${action} parameters`);
          }
          respond(
            true,
            await runScreenWatchAction(
              requireService(),
              { ...rest, action },
              {
                agentId: agentId ?? "main",
              },
            ),
          );
        } catch (err) {
          const message = formatErrorMessage(err);
          respond(false, { error: message }, errorShape(ErrorCodes.UNAVAILABLE, message));
        }
      };
    api.registerGatewayMethod("screen-watch.status", respondWith("status"), {
      scope: "operator.read",
    });
    // Listing windows reads every title on the Mac through a node, which takes write scope.
    // Drafts quote private messages, so reading them takes write scope too.
    for (const action of [
      "windows",
      "create",
      "update",
      "pause",
      "resume",
      "delete",
      "drafts",
    ] as const) {
      api.registerGatewayMethod(`screen-watch.${action}`, respondWith(action), {
        scope: "operator.write",
      });
    }
  },
});
