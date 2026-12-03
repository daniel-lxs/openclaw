import path from "node:path";
import { expect, it, vi } from "vitest";
import { createOpenAiResponsesModelConfig } from "../../test/helpers/openai-responses-model-fixture.js";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { git, initializeGitFixture } from "../agents/worktrees/git-fixture.test-support.js";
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
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";
import { createWorkboardWorkerAssignment } from "./server-plugin-worker-assignment.js";

it.each(["operator.admin", "operator.write"])(
  "a %s issuer keeps scoped stop and replacement on a later coordinator turn",
  (scope) => exerciseIssuer(scope),
);

it("branches a standard operator's managed project at the coordinator checkout commit", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const repo = await initializeGitFixture(state.root, "assigned-project", "file.txt", "initial");
    const selected = path.join(state.root, "coordinator-checkout");
    await git(repo, "worktree", "add", "-b", "draft", selected);
    await git(selected, "commit", "--allow-empty", "-m", "coordinator revisions");
    const cfg = {
      agents: { entries: { main: { workspace: state.workspaceDir }, worker: { workspace: repo } } },
    };
    const { selectWorkerAssignmentCheckout, prepareWorkerAssignmentWorkspace } =
      await import("./server-plugin-worker-workspace.js");
    const source = await selectWorkerAssignmentCheckout(
      cfg,
      "main",
      {
        sessionRoot: selected,
        projectId: "workspace:worker",
        worktree: { id: "coordinator-tree", branch: "draft", repoRoot: repo },
      },
      "worker",
    );
    const prepare = () =>
      prepareWorkerAssignmentWorkspace(source, false, undefined, () => {}, cfg, ["operator.write"]);
    await expect(prepare()).resolves.toEqual({
      projectId: "workspace:worker",
      worktree: true,
      worktreeBaseRef: (await git(selected, "rev-parse", "HEAD")).trim(),
    });
    cfg.agents.entries.worker.workspace = await initializeGitFixture(
      state.root,
      "other-project",
      "unrelated.txt",
      "other",
    );
    await expect(prepare()).rejects.toThrow(/no longer owns/);
  }));

it("checks the registered checkout before stop and the target sandbox before reusing a direct cwd", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { registerProjectRegistry, removeProjectRegistry } =
      await import("../projects/project-registry.js");
    const {
      selectWorkerAssignmentCheckout,
      prepareWorkerAssignmentWorkspace,
      withAssignmentStopSource,
    } = await import("./server-plugin-worker-workspace.js");
    const original = await initializeGitFixture(state.root, "original", "one.txt", "one");
    const other = await initializeGitFixture(state.root, "other", "two.txt", "two");
    const cfg = {
      agents: {
        entries: {
          main: { workspace: original },
          worker: { workspace: other, sandbox: { mode: "all" as const } },
        },
      },
    };
    const old = await registerProjectRegistry({ path: original, name: "Shared project" });
    const source = await selectWorkerAssignmentCheckout(
      cfg,
      "main",
      { sessionRoot: original, projectId: old.id },
      "worker",
    );
    await expect(
      prepareWorkerAssignmentWorkspace(source, true, undefined, () => {}, cfg, ["operator.write"]),
    ).resolves.toMatchObject({ projectId: old.id, worktree: true });
    const raw = await selectWorkerAssignmentCheckout(
      cfg,
      "main",
      { sessionRoot: original },
      "worker",
    );
    await expect(
      prepareWorkerAssignmentWorkspace(raw, true, undefined, () => {}, cfg, ["operator.write"]),
    ).rejects.toThrow("outside the sandboxed agent workspace");
    await removeProjectRegistry(old);
    const replacement = await registerProjectRegistry({ path: other, name: "Shared project" });
    expect(replacement.id).toBe(old.id);
    const stop = vi.fn(async (guard: () => void) => guard());
    await expect(withAssignmentStopSource(source, () => {}, stop)).rejects.toThrow(
      "no longer owns",
    );
    expect(stop).not.toHaveBeenCalled();
  }));

it("can dispatch from a plain configured workspace project to the worker's Git checkout", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const repo = await initializeGitFixture(
      state.root,
      "worker-repository",
      "input.txt",
      "initial",
    );
    const cfg = {
      agents: { entries: { main: { workspace: state.workspaceDir }, worker: { workspace: repo } } },
    };
    const { selectWorkerAssignmentCheckout } = await import("./server-plugin-worker-workspace.js");
    const checkout = await selectWorkerAssignmentCheckout(
      cfg,
      "main",
      { sessionRoot: state.workspaceDir, projectId: "workspace:main" },
      "worker",
    );
    expect(checkout?.cwd).toBe(repo);
  }));

it("isolates identical retry keys across plugin owners and reuses them across turns", () =>
  exerciseIssuer("operator.admin", true));

function exerciseIssuer(scopeName: string, checkPluginRetries = false) {
  return withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      await captureRuntimeConfigAsyncReader()();
      const ownKey = "agent:main:dashboard:coordinator";
      const otherKey = "agent:main:dashboard:unrelated";
      const worker = { key: "agent:main:dashboard:worker", sessionId: "worker-incarnation" };
      const ownId = "coordinator-incarnation";
      const admin = scopeName === "operator.admin";
      const workspace = admin
        ? state.workspaceDir
        : await initializeGitFixture(state.root, "assignment-source", "source.txt", "base");
      if (!admin) {
        await git(workspace, "switch", "-c", "current-project");
        await git(workspace, "commit", "--allow-empty", "-m", "current project work");
      }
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
      let omitWorktree = false;
      const modelConfig = createOpenAiResponsesModelConfig({
        baseUrl: "http://127.0.0.1:1",
        providerId: "test-provider",
        modelId: "scope-model",
        reasoning: false,
        toolProfile: "full",
      });
      const context = createContext(
        [
          [
            "sessions.create",
            "dynamic",
            "sessions",
            async ({ params, respond, client: creatingClient }: GatewayRequestHandlerOptions) => {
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
              respond(true, {
                ...next,
                entry,
                runStarted: false,
                ...(params.worktree && !omitWorktree
                  ? {
                      worktree: {
                        id: "assigned-tree",
                        path: state.path("assigned-tree"),
                        branch: "worker-assignment",
                      },
                    }
                  : {}),
              });
            },
          ],
          [
            "sessions.processes.list",
            "operator.sessions.read",
            "sessions",
            ({ params, respond }: GatewayRequestHandlerOptions) => {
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
            ({ params, sessionMutationCommitGuard, respond }: GatewayRequestHandlerOptions) => {
              if (revokeAtStop) {
                invalidateGatewayDeviceRevocation(context, deviceId, "operator");
              }
              sessionMutationCommitGuard?.();
              stop(params);
              respond(true, { ok: true, status: "no-active-run" });
            },
          ],
        ],
        () => ({
          ...(checkPluginRetries ? modelConfig : {}),
          agents: {
            defaults: {
              ...(checkPluginRetries ? modelConfig.agents?.defaults : undefined),
              workspace,
            },
          },
        }),
      );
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
      const issued = await prepareGatewayOperatorRunAuthority({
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
        pluginId = "workboard",
      ) => {
        const toolName = pluginId === "workboard" ? "workboard_assign" : "allocate";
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
              pluginId,
              ...(operator ? { client, hasCurrentClientAuthority: device.isCurrent } : {}),
            },
            () =>
              withGatewayToolCallerIdentity(
                {
                  agentId: "main",
                  sessionKey,
                  operationalRunInstance: instance,
                  ...(operator ? { operatorAuthority: issued.authority } : {}),
                  workerCreationTool: { pluginId, name: toolName },
                  workerAssignmentCaller: operator ? "operator" : "event",
                  receiptAuthority: () => true,
                  sessionEventToolsAllow: [toolName, "sessions_create"],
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
        if (checkPluginRetries) {
          for (const pluginId of ["first", "first", "second"]) {
            const grant = await turn(
              ownKey,
              true,
              () =>
                createWorkboardWorkerAssignment({
                  agentId: "main",
                  toolCallId: "same-operation",
                }),
              true,
              pluginId,
            );
            grant.release();
          }
          const [first, replay, second] = created.mock.calls.map(
            ([params]) => params.idempotencyKey,
          );
          expect(first).toEqual(expect.any(String));
          expect(replay).toBe(first);
          expect(second).not.toBe(first);
          return;
        }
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
            expect(held.worker.worktree).toMatchObject({
              id: "assigned-tree",
              branch: "worker-assignment",
              path: state.path("assigned-tree"),
            });
            expect(birth).toMatchObject({
              cwd: workspace,
              worktree: true,
              worktreeBaseRef: await git(workspace, "rev-parse", "current-project"),
            });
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
            await expect(turn(ownKey, false, () => held.replace())).rejects.toThrow(
              /operator.admin/,
            );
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
          if (!admin) {
            omitWorktree = true;
            await expect(
              turn(ownKey, true, () =>
                createWorkboardWorkerAssignment({
                  agentId: "main",
                  toolCallId: "missing-worktree",
                }),
              ),
            ).rejects.toThrow(/did not receive its managed worktree/);
          }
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
    },
  );
}
