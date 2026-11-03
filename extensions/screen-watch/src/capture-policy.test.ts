import type { OpenClawPluginNodeInvokePolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it, vi } from "vitest";
import { createCapturePolicy } from "./capture-policy.js";

function context(params: unknown) {
  const invokeNode = vi.fn(async () => ({ ok: true as const, payload: {}, payloadJSON: null }));
  return {
    invokeNode,
    ctx: { params, invokeNode } as unknown as OpenClawPluginNodeInvokePolicyContext,
  };
}

describe("createCapturePolicy", () => {
  it("refuses a direct node.invoke", async () => {
    const { ctx, invokeNode } = context({ windowId: 7 });
    await expect(createCapturePolicy("secret").handle(ctx)).resolves.toMatchObject({ ok: false });
    expect(invokeNode).not.toHaveBeenCalled();
  });

  it("forwards the service's call without its token", async () => {
    const { ctx, invokeNode } = context({ windowId: 7, serviceToken: "secret" });
    await expect(createCapturePolicy("secret").handle(ctx)).resolves.toMatchObject({ ok: true });
    expect(invokeNode).toHaveBeenCalledWith({ params: { windowId: 7 } });
  });
});
