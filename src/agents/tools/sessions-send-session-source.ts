import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import type { GatewaySessionStoreTargetWithStore } from "../../gateway/session-utils-store.types.js";
import {
  logSessionOwnershipLookupFailure,
  lookupFailedDenialMessage,
  lookupFailedOperationMessage,
  sessionOwnershipLookupFailure,
} from "../../plugin-sdk/session-visibility-internal.js";
import { isIncognitoSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { withSubagentSessionSource } from "../subagents/spawn/subagent-session-source.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { isExpectedSessionLookupMiss } from "./sessions-helpers.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";

export function withSessionsSendRequesterSource<T>(
  opts: SessionsSendToolOptions | undefined,
  consume: () => Promise<T>,
): Promise<T> {
  return opts?.agentSessionKey && isIncognitoSessionKey(opts.agentSessionKey)
    ? withSubagentSessionSource(
        {
          agentId: opts.agentId ?? resolveAgentIdFromSessionKey(opts.agentSessionKey),
          sessionKey: opts.agentSessionKey,
        },
        consume,
      )
    : consume();
}

/** Incognito requesters read the selected memory owner; durable targets use the worker. */
export function createSessionsSendSessionReaders(cfg: OpenClawConfig) {
  const readTarget = (key: string, agentId: string) =>
    resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key,
      agentId,
      projection: "full",
    });
  return {
    readTarget,
    readRequester: async (
      sessionKey: string,
      agentId: string,
    ): Promise<GatewaySessionStoreTargetWithStore | undefined> => {
      const source = captureSessionActorStorageOwner(
        { agentId, sessionKey },
        { assertCurrent() {}, authorize() {} },
      );
      if (!source) {
        return readTarget(sessionKey, agentId);
      }
      const entry = readCapturedSessionActorEntry(source, sessionKey);
      if (!entry) {
        return undefined;
      }
      return {
        agentId,
        canonicalKey: sessionKey,
        storeKeys: [sessionKey],
        storePath: source.path,
        store: { [sessionKey]: entry },
      };
    },
  };
}

/** Resolve a label inside the sender's already-admitted search scope. */
export async function resolveSessionsSendLabel(params: {
  label: string;
  agentId?: string;
  restrictToSpawned: boolean;
  requesterSessionKey: string;
  callGateway: AgentToolGatewayRequestCaller;
}) {
  const failureStatus: "forbidden" | "error" = params.restrictToSpawned ? "forbidden" : "error";
  try {
    const resolved = await params.callGateway<{ agentId?: string; key: string }>({
      method: "sessions.resolve",
      params: {
        label: params.label,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.restrictToSpawned ? { spawnedBy: params.requesterSessionKey } : {}),
      },
      timeoutMs: 10_000,
    });
    const key = normalizeOptionalString(resolved?.key);
    if (key) {
      return { ok: true as const, key, agentId: normalizeOptionalString(resolved.agentId) };
    }
  } catch (error) {
    if (!isExpectedSessionLookupMiss(error)) {
      const failure = sessionOwnershipLookupFailure(error);
      logSessionOwnershipLookupFailure({
        requesterSessionKey: params.requesterSessionKey,
        failure,
      });
      return {
        ok: false,
        status: failureStatus,
        error: params.restrictToSpawned
          ? lookupFailedDenialMessage("send", failure.kind)
          : lookupFailedOperationMessage("send", failure.kind),
      } as const;
    }
  }
  return {
    ok: false,
    status: failureStatus,
    error: params.restrictToSpawned
      ? "Session not visible from this sandboxed agent session."
      : `No session found with label: ${params.label}`,
  } as const;
}
