import { expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  bindWorkboardEventAuthority,
  captureWorkboardEventProducer,
} from "../plugins/runtime/workboard-event-authority.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "./device-revocation.js";
import { captureGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";
import { createWorkboardWorkerAssignment } from "./server-plugin-worker-assignment.js";

it.each(["operator.admin", "operator.write"])(
  "a %s issuer keeps scoped stop and replacement on a later coordinator turn",
  exerciseIssuer,
);

function exerciseIssuer(scopeName: string) {
  return withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const ownKey = "agent:main:dashboard:coordinator";
    const otherKey = "agent:main:dashboard:unrelated";
    const worker = { key: "agent:main:dashboard:worker", sessionId: "worker-incarnation" };
    const ownId = "coordinator-incarnation";
    const admin = scopeName === "operator.admin";
    const client = createOperatorClient({
      profileName: "assignment-owner",
      scopes: [scopeName],
    });
    const createdActor = {
      type: "human" as const,
      source: "profile" as const,
      id: client.authenticatedUserProfile!.profileId,
    };
    const created = vi.fn();
    const successor = {
      key: "agent:main:dashboard:successor",
      sessionId: "successor-incarnation",
    };
    const stop = vi.fn();
    let revokeAtStop = false;
    let independentProcess = false;
    const context = createContext([
      [
        "sessions.create",
        "dynamic",
        "sessions",
        async ({ params, respond, client: creatingClient }) => {
          const next = created.mock.calls.length === 0 ? worker : successor;
          created(params);
          creatingClient?.internal?.agentToolCaller?.assertCurrent?.();
          const entry = {
            sessionId: next.sessionId,
            updatedAt: Date.now(),
            createdVia: "operator" as const,
            createdActor,
          };
          await replaceSessionEntry({ agentId: "main", sessionKey: next.key }, entry);
          respond(true, { ...next, entry, runStarted: false });
        },
      ],
      [
        "sessions.processes.list",
        "operator.sessions.read",
        "sessions",
        ({ params, respond }) => {
          respond(true, {
            sessionId: params.key === worker.key ? worker.sessionId : successor.sessionId,
            truncated: false,
            processes: independentProcess ? [{ status: "running" }] : [],
          });
        },
      ],
      [
        "sessions.abort",
        "operator.write",
        "sessions",
        ({ params, sessionMutationCommitGuard, respond }) => {
          if (revokeAtStop) {
            invalidateGatewayDeviceRevocation(context, deviceId, "operator");
          }
          sessionMutationCommitGuard?.();
          stop(params);
          respond(true, { ok: true, status: "no-active-run" });
        },
      ],
    ]);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const scope = {
      context,
      resolveGatewayContext,
      pluginId: "workboard",
      pluginOrigin: "bundled" as const,
      isWebchatConnect: () => false,
    };
    const deviceId = "assignment-issuer-device";
    const device = captureGatewayDeviceRevocation(
      context,
      { deviceId, role: "operator" },
      () => true,
      undefined,
      {
        isCurrent: () => true,
        subscribe: () => () => {},
      },
    );
    const issued = await captureGatewayOperatorRunAuthority({
      context,
      client,
      hasCurrentClientAuthority: device.isCurrent,
    });
    if (!issued) {
      throw new Error("Missing fixture operator");
    }
    await replaceSessionEntry(
      { agentId: "main", sessionKey: ownKey },
      {
        sessionId: ownId,
        updatedAt: Date.now(),
        ...(admin
          ? {
              permissionMode: "full" as const,
              toolOverrides: {
                mcpServers: { extra: true, blocked: false },
                skills: { extra: true },
                webSearch: true,
              },
            }
          : {}),
      },
    );
    let count = 0;
    const turn = async <T>(
      sessionKey: string,
      operator: boolean,
      task: () => Promise<T>,
      ownedWake = true,
    ) => {
      const runId = "assignment-run-" + ++count;
      const instance = createOperationalRunInstanceRef(runId);
      if (!operator && ownedWake) {
        bindWorkboardEventAuthority(
          instance,
          captureWorkboardEventProducer(() => {}),
        );
      }
      registerAgentRunContext(runId, {
        agentId: "main",
        sessionKey,
        sessionId: sessionKey === ownKey ? ownId : "unrelated-incarnation",
      });
      try {
        return await withPluginRuntimeGatewayRequestScope(
          {
            ...scope,
            ...(operator ? { client, hasCurrentClientAuthority: device.isCurrent } : {}),
          },
          () =>
            withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey,
                operationalRunInstance: instance,
                ...(operator ? { operatorAuthority: issued.authority } : {}),
                workerAssignmentCaller: operator ? "operator" : "event",
                receiptAuthority: () => true,
                sessionEventToolsAllow: ["workboard_assign", "sessions_create"],
                assertToolAllowed: () => {},
              },
              task,
            ),
        );
      } finally {
        clearAgentRunContext(runId);
      }
    };
    try {
      const held = await turn(ownKey, true, () =>
        createWorkboardWorkerAssignment({
          agentId: "main",
          toolCallId: "assign",
          label: "Assignment",
        }),
      );
      try {
        const birth = created.mock.calls[0]?.[0];
        expect(birth.permissionMode).toBeUndefined();
        if (admin) {
          expect(birth.toolOverrides).toEqual({ mcpServers: { blocked: false } });
        } else {
          expect(birth).not.toHaveProperty("toolOverrides");
        }
        expect(birth.label).toBe("Assignment");
        await expect(turn(otherKey, false, () => held.stop())).rejects.toThrow(
          /creating coordinator/,
        );
        await expect(turn(ownKey, false, () => held.stop(), false)).rejects.toThrow(
          /Workboard wake/,
        );
        expect(stop).not.toHaveBeenCalled();
        await turn(ownKey, false, () => held.stop());
        expect(stop).toHaveBeenCalledExactlyOnceWith({ key: worker.key, clearQueued: true });
        independentProcess = true;
        await expect(turn(ownKey, false, () => held.replace())).rejects.toThrow(
          /independent background process/,
        );
        expect(stop).toHaveBeenCalledTimes(2);
        independentProcess = false;
        const restrictions = {
          mcpServers: { blocked: false },
          skills: { disabled: false },
          webSearch: false,
        };
        const workerScope = { agentId: "main", sessionKey: worker.key };
        await upsertSessionEntryCore(workerScope, { permissionMode: "guarded" });
        await expect(turn(ownKey, false, () => held.replace())).rejects.toThrow(
          /default and explicit permissions/,
        );
        expect(stop).toHaveBeenCalledTimes(2);
        await upsertSessionEntryCore(workerScope, {
          permissionMode: "read-only",
          toolOverrides: {
            ...restrictions,
            skills: { ...restrictions.skills, explicitlyEnabledOnOldWorker: true },
          },
        });
        if (!admin) {
          // An existing deny cannot be dropped just to make the write-only issuer eligible.
          await expect(turn(ownKey, false, () => held.replace())).rejects.toThrow(/operator.admin/);
          expect(stop).toHaveBeenCalledTimes(2);
          await upsertSessionEntryCore(workerScope, { toolOverrides: {} });
        }
        await expect(turn(ownKey, false, () => held.replace())).resolves.toMatchObject({
          sessionId: successor.sessionId,
        });
        const replacement = created.mock.calls[1]?.[0];
        expect(replacement.permissionMode).toBe("read-only");
        if (admin) {
          expect(replacement.toolOverrides).toEqual(restrictions);
        } else {
          expect(replacement).not.toHaveProperty("toolOverrides");
        }
        expect(replacement.label).toBeUndefined();
        revokeAtStop = true;
        await expect(turn(ownKey, false, () => held.stop())).rejects.toThrow();
        await expect(turn(ownKey, false, () => held.replace())).rejects.toThrow();
        expect(stop).toHaveBeenCalledTimes(3);
      } finally {
        held.release();
      }
    } finally {
      issued.release();
      device.release();
    }
  });
}
