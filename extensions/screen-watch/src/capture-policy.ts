import type { OpenClawPluginNodeInvokePolicy } from "openclaw/plugin-sdk/plugin-entry";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { SCREEN_WATCH_CAPTURE_COMMAND } from "./protocol.js";

/**
 * Raw frames skip consent and the watch's masks, so only this plugin's service may ask.
 * The token lives in Gateway memory for one registration and never reaches the node.
 */
export function createCapturePolicy(serviceToken: string): OpenClawPluginNodeInvokePolicy {
  return {
    commands: [SCREEN_WATCH_CAPTURE_COMMAND],
    dangerous: true,
    handle: async (ctx) => {
      const { serviceToken: presented, ...params } = asRecord(ctx.params);
      if (presented !== serviceToken) {
        return {
          ok: false,
          code: "SCREEN_WATCH_SERVICE_ONLY",
          message: `${SCREEN_WATCH_CAPTURE_COMMAND} is only for the Screen Watch service`,
        };
      }
      return await ctx.invokeNode({ params });
    },
  };
}
