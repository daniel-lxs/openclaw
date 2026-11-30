import type { SessionEventTarget as HostTarget } from "../../auto-reply/reply/session-event-contract.js";
import type { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { captureWorkboardEventProducer } from "./workboard-event-authority.js";

declare const capturedTarget: unique symbol;
export type SessionEventTarget = { readonly [capturedTarget]: true };

// Source and built runtime copies redeem the same opaque handles.
const targets = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSessionEventTargets"),
  () => new WeakMap<SessionEventTarget, HostTarget>(),
);

const loadCaptureSessionEventTarget = createLazyRuntimeNamedExport(
  () => import("../../auto-reply/reply/session-event-target.js"),
  "captureSessionEventTargetForHost",
);

/** Capture the original destination before asynchronous plugin work. */
export async function captureSessionEventTarget(
  agentId: string,
  sessionKey: string,
  /** Narrowing only: without it, a wake with no live caller acts as the session's principal. */
  limit?: { toolsAllow: string[] },
): Promise<SessionEventTarget> {
  const assertCurrent = getPluginRuntimeGatewayRequestScope()?.assertSystemOwnerCurrent;
  assertCurrent?.();
  const captureSessionEventTargetForHost = await loadCaptureSessionEventTarget();
  assertCurrent?.();
  const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
    assertCurrent,
    ...(limit
      ? { serviceCaller: true, producerPolicy: { toolsAllow: [...limit.toolsAllow] } }
      : {}),
  });
  assertCurrent?.();
  // SAFETY: This mint registers the fresh handle in the private WeakMap; redemption rejects copies and validates the host-captured target.
  const handle = Object.freeze({}) as SessionEventTarget;
  targets.set(handle, target);
  return handle;
}

/** Admit a bounded internal follow-up through the destination's normal session queue. */
function enqueueSessionEvent(
  text: string,
  options: {
    agentId: string;
    sessionKey: string;
    contextKey?: string;
    deliveryContext?: DeliveryContext;
    abortSignal?: AbortSignal;
    expectedTarget?: SessionEventTarget;
    /** Explicit fresh ingress may initialize an absent session after authorization. */
    createIfMissing?: true;
  },
  enqueueForHost: typeof enqueueSessionEventForHost,
) {
  const scope = getPluginRuntimeGatewayRequestScope();
  const assertCurrent = scope?.assertSystemOwnerCurrent;
  assertCurrent?.();
  const expectedTarget = options.expectedTarget ? targets.get(options.expectedTarget) : undefined;
  if (options.expectedTarget && !expectedTarget) {
    throw new Error(
      "Session event target was not captured by this runtime; capture it before asynchronous work",
    );
  }
  const follow =
    scope?.pluginId === "workboard" && options.contextKey?.startsWith("workboard:follow:");
  return enqueueForHost(text, {
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    source: follow ? "workboard_follow" : "plugin",
    ...(follow ? { replyExpectation: "optional" } : {}),
    ...(expectedTarget &&
    assertCurrent &&
    scope?.pluginId === "workboard" &&
    (scope.pluginOrigin === "bundled" || scope.pluginTrustedOfficialInstall === true)
      ? { workboardEventProducer: captureWorkboardEventProducer(assertCurrent) }
      : {}),
    contextKey: options.contextKey,
    deliveryContext: options.deliveryContext,
    abortSignal: options.abortSignal,
    expectedTarget,
    createIfMissing: options.createIfMissing,
    ...(assertCurrent ? { assertCurrent } : {}),
  });
}

/** Keep synchronous receipt admission behind the host's existing native runtime loader. */
export function createSessionEventEnqueuer(enqueueForHost: typeof enqueueSessionEventForHost) {
  return (text: string, options: Parameters<typeof enqueueSessionEvent>[1]) =>
    enqueueSessionEvent(text, options, enqueueForHost);
}
