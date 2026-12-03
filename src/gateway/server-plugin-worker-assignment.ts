import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { SessionsProcessesListResult } from "../../packages/gateway-protocol/src/schema/session-processes.js";
import type { SessionsCreateParams } from "../../packages/gateway-protocol/src/schema/sessions-create.js";
import { assertAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { listAgentIds } from "../agents/agent-scope.js";
import { isSubagentSessionFromEntry } from "../agents/subagents/spawn/subagent-depth-policy.js";
import { resolveRequesterSpawnTargetPolicy } from "../agents/subagents/spawn/subagent-target-policy.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "../agents/tools/gateway-caller-context.js";
import {
  bindAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "../agents/tools/in-process-gateway.js";
import { prepareSessionControlTarget } from "../agents/tools/sessions-control-authority.js";
import { maybeSpawnVisibleSession } from "../agents/tools/sessions-spawn-visible.js";
import { narrowSessionEventSettings } from "../auto-reply/reply/session-event-policy-inheritance.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime, RuntimeWorkerAssignment } from "../plugins/runtime/types.js";
import { readWorkboardEventAuthority } from "../plugins/runtime/workboard-event-authority.js";
import {
  captureSessionControllerSettlement,
  isSessionControllerWorkActive,
} from "../sessions/session-controller.lifecycle.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import type { TrustedAgentToolCaller } from "./server-methods/client-types.js";
import {
  prepareSessionCreateFilesystemRoot,
  prepareSessionCreateRequestedCwd,
} from "./server-methods/session-create-root.js";
import { captureOperatorToolGatewayContinuationContext } from "./server-plugin-in-process-dispatch.js";
import {
  assertAssignmentProjectCurrent,
  withAssignmentStopSource,
  prepareWorkerAssignmentWorkspace,
  selectWorkerAssignmentCheckout,
} from "./server-plugin-worker-workspace.js";

// A later explicit restriction must survive replacement. Permission mode can be passed
// through ordinary creation; the other ceilings have no independent-creation equivalent.
const independentSessionFields = [
  "archivedAt",
  "createdVia",
  "spawnedBy",
  "spawnDepth",
  "inheritedToolPolicyVersion",
  "inheritedToolPolicySource",
  "inheritedToolAllow",
  "inheritedToolDeny",
  "delegatedToolPolicy",
  "toolOverrides",
  "permissionMode",
  "sandbox",
  "sandboxMode",
] as const;
const workerPolicyFields = [
  ...independentSessionFields,
  "execHost",
  "execNode",
  "deviceFolder",
  "repositoryWorkspaceId",
  "sessionRoot",
] as const;

const coordinatorPolicyFields = [...workerPolicyFields, "projectId"] as const;

function assertIndependentSession(key: string, entry: SessionEntry | undefined, managed = false) {
  if (
    !entry ||
    entry.archivedAt ||
    isSubagentSessionFromEntry(key, entry) ||
    (entry.createdVia === "spawn" && !(managed && entry.createdIndependently)) ||
    (entry.inheritedToolPolicyVersion && !(managed && entry.createdIndependently)) ||
    entry.inheritedToolPolicySource ||
    entry.inheritedToolAllow?.length ||
    entry.inheritedToolDeny?.length ||
    entry.delegatedToolPolicy
  ) {
    throw new Error(
      "A supervised, archived, or restricted session cannot issue or replace an independent worker.",
    );
  }
}

function currentCoordinator(pluginId: string) {
  const caller = getGatewayToolCallerIdentity();
  const assertCurrent = caller?.receiptAuthority;
  const instance = caller?.operationalRunInstance;
  if (
    !caller?.assertToolAllowed ||
    caller.workerCreationTool?.pluginId !== pluginId ||
    !instance ||
    !assertCurrent ||
    !caller.workerAssignmentCaller ||
    caller.workerAssignmentCaller === "restricted"
  ) {
    throw new Error(
      "Worker assignments require an admitted coordinator without child or sender restrictions.",
    );
  }
  assertCurrent();
  caller.assertToolAllowed(caller.workerCreationTool.name);
  const run = getAgentRunContext(instance.runId);
  if (!run?.sessionId || run.sessionKey !== caller.sessionKey || run.agentId !== caller.agentId) {
    throw new Error("The coordinator run has no current session identity.");
  }
  return { caller, instance, sessionId: run.sessionId, assertCurrent };
}

/** Wait for the run, queued inputs and write-capable effects owned by this session-wide Stop. */
async function stopWorkerAndWaitForSettlement(
  worker: RuntimeWorkerAssignment["worker"],
  target: { agentId: string; storePath: string },
  caller: TrustedAgentToolCaller & { assertCurrent: SessionSourceAssertion },
  source: Awaited<ReturnType<typeof selectWorkerAssignmentCheckout>>,
): Promise<SessionSourceAssertion> {
  const identities = [worker.sessionKey, worker.sessionId];
  const oldWork = { agentId: target.agentId, scope: target.storePath, identities };
  const beforeStop = captureSessionControllerSettlement(oldWork);
  const abort = await withAssignmentStopSource(source, caller.assertCurrent, (guard) =>
    bindAgentToolGatewayRequest()<{
      ok: boolean;
      status: string;
      warning?: string;
    }>({
      method: "sessions.abort",
      timeoutMs: null,
      params: { key: worker.sessionKey, clearQueued: true },
      agentToolCaller: { ...caller, assertCurrent: guard },
      sessionMutationCommitGuard: guard,
    }),
  );
  if (!abort.ok || abort.warning || !["aborted", "no-active-run"].includes(abort.status)) {
    throw new Error(abort.warning ?? "The Gateway could not confirm worker Stop.");
  }
  await beforeStop;
  await captureSessionControllerSettlement(oldWork);
  const afterStop = composeSessionSourceAssertion([caller.assertCurrent], (assertSources) => {
    assertSources();
    if (isSessionControllerWorkActive(target.storePath, identities, target.agentId)) {
      throw new Error("The old worker still owns execution. Retry after it has settled.");
    }
  });
  afterStop();
  // Request Stop intentionally leaves explicitly independent services running. The
  // native session observer follows worker placement and lists active processes first.
  const observed = await bindAgentToolGatewayRequest()<SessionsProcessesListResult>({
    method: "sessions.processes.list",
    params: { key: worker.sessionKey },
    timeoutMs: null,
    agentToolCaller: caller,
    assertDispatchCurrent: afterStop,
  });
  afterStop();
  if (
    observed.sessionId !== worker.sessionId ||
    (observed.truncated && !observed.processes.length)
  ) {
    throw new Error("The old worker's background process state could not be confirmed.");
  }
  if (observed.processes.some((process) => process.status === "running")) {
    throw new Error(
      "An independent background process is still running in the old worker. Stop it separately or wait for it to end, then retry.",
    );
  }
  return afterStop;
}

/** Issues a process-local capability. There is deliberately no procedure to adopt a supplied key. */
export async function createWorkboardWorkerAssignment({
  agentId,
  label,
  toolCallId,
  permissionMode,
}: Parameters<
  NonNullable<PluginRuntime["gateway"]["createWorkerAssignment"]>
>[0]): Promise<RuntimeWorkerAssignment> {
  const scope = getPluginRuntimeGatewayRequestScope();
  const gateway = getInProcessGatewayToolContext();
  if (
    !gateway ||
    !scope?.pluginId ||
    (scope.pluginOrigin !== "bundled" && !scope.pluginTrustedOfficialInstall)
  ) {
    throw new Error("Worker creation requires a trusted plugin runtime.");
  }
  const pluginId = scope.pluginId;
  const initial = currentCoordinator(pluginId);
  initial.caller.assertToolAllowed?.("sessions_create");
  if (!initial.caller.sessionEventToolsAllow?.includes("sessions_create")) {
    throw new Error("Independent session creation is unavailable in this coordinator turn.");
  }
  const selected = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
  const issuer = selected.operatorAuthority;
  if (
    !issuer ||
    initial.caller.workerAssignmentCaller !== "operator" ||
    !operatorScopeSatisfied("operator.sessions.write", issuer.scopes) ||
    !operatorScopeSatisfied("operator.write", issuer.scopes)
  ) {
    throw new Error(
      "Creating a managed assignment requires its live operator's session creation and stop authority.",
    );
  }
  assertAdmittedRunOperatorAuthority(issuer);
  selected.assertCurrent();

  const config = () => (gateway.getCommittedRuntimeConfig ?? gateway.getRuntimeConfig)();
  const coordinatorAgent = initial.caller.agentId;
  const coordinatorKey = initial.caller.sessionKey;
  const coordinatorId = initial.sessionId;
  const readCoordinator = (expected?: Partial<SessionEntry>) =>
    captureSessionEntryCurrentCheckAsyncInternal({
      config: config(),
      agentId: coordinatorAgent,
      sessionKey: coordinatorKey,
      fields: coordinatorPolicyFields,
      expected,
      errorMessage: "The creating coordinator session or its permissions changed.",
    });
  using enrollment = new DisposableStack();
  const coordinator = await readCoordinator();
  enrollment.defer(coordinator.release);
  const custody = await captureOperatorToolGatewayContinuationContext(undefined, {
    retainRequester: true,
  });
  try {
    const authority = custody?.operatorAuthority;
    if (
      !custody ||
      !authority ||
      authority.profileId !== issuer.profileId ||
      authority.source !== issuer.source ||
      coordinator.entry?.sessionId !== coordinatorId
    ) {
      throw new Error(
        "The creating operator and coordinator could not retain current assignment authority.",
      );
    }
    assertIndependentSession(coordinatorKey, coordinator.entry);
    if (coordinator.entry.sandbox || coordinator.entry.sandboxMode) {
      throw new Error("A restricted coordinator cannot create an independent assignment.");
    }
    if (
      coordinator.entry.execNode ||
      coordinator.entry.execHost === "node" ||
      coordinator.entry.deviceFolder ||
      coordinator.entry.repositoryWorkspaceId
    ) {
      throw new Error("A remote coordinator workspace cannot create a local worker assignment.");
    }
    const project = await selectWorkerAssignmentCheckout(
      config(),
      coordinatorAgent,
      coordinator.entry,
      agentId,
    );
    const managedSource = coordinator.entry.worktree
      ? await (
          await import("./session-project-source.js")
        ).readOwnedSessionWorktreeSource(coordinatorKey, coordinator.entry.worktree.id)
      : undefined;
    if (managedSource && project) {
      // The native session stores a canonical root; registry paths can use a filesystem alias.
      const [selectedRoot, ownedRoot] = await Promise.all([
        realpath(project.cwd),
        realpath(managedSource.worktree.path),
      ]);
      if (selectedRoot !== ownedRoot || managedSource.worktree.repoRoot !== project.repoRoot) {
        throw new Error("The creating coordinator's managed worktree binding changed.");
      }
    }
    const assertWorkspaceCurrent = () => {
      managedSource?.assertWorktreeCurrent();
      assertAssignmentProjectCurrent(project, config());
    };
    const expectedCoordinator = {
      sessionId: coordinatorId,
      lifecycleRevision: coordinator.entry.lifecycleRevision,
      ...Object.fromEntries(
        coordinatorPolicyFields.map((field) => [field, coordinator.entry?.[field]]),
      ),
    };
    const assertAuthority = composeSessionSourceAssertion(
      [custody.assertCurrent],
      (assertSources) => {
        assertSources();
        if (
          !operatorScopeSatisfied("operator.write", authority.scopes) ||
          !operatorScopeSatisfied("operator.sessions.write", authority.scopes)
        ) {
          throw new Error("The original operator no longer has worker assignment authority.");
        }
        const cfg = config();
        const policy = resolveRequesterSpawnTargetPolicy({
          cfg,
          requesterAgentId: coordinatorAgent,
          targetAgentId: agentId,
          requestedAgentId: agentId,
          configuredAgentIds: listAgentIds(cfg),
        });
        if (!policy.ok) {
          throw new Error(policy.error);
        }
      },
    );
    const prepareCreate = async (
      callId: string,
      settings: Pick<SessionsCreateParams, "permissionMode" | "cwd" | "toolOverrides" | "label">,
      assertCurrent: SessionSourceAssertion,
    ): Promise<SessionsCreateParams> => {
      const request: SessionsCreateParams = {
        agentId,
        label: settings.label,
        ...(await prepareWorkerAssignmentWorkspace(
          project,
          settings.permissionMode === "read-only",
          settings.cwd,
          assertCurrent,
          config(),
          authority.scopes,
        )),
        permissionMode: settings.permissionMode,
        // The native scope owner reserves explicit tool overrides for admins.
        ...(settings.toolOverrides !== undefined ? { toolOverrides: settings.toolOverrides } : {}),
        idempotencyKey:
          pluginId + "-assignment:" + createHash("sha256").update(callId).digest("hex"),
      };
      const access = authorizeOperatorScopesForMethod("sessions.create", authority.scopes, request);
      if (!access.allowed) {
        throw new Error(`Creating a worker with these settings requires ${access.missingScope}.`);
      }
      // Check the same configured-root policy before disturbing an existing writer.
      // The native sessions.create handler rechecks this when installing the successor.
      if (request.cwd) {
        const cwd = await prepareSessionCreateRequestedCwd({
          cfg: config(),
          requestedCwd: request.cwd,
          permissionMode: request.permissionMode,
          clientPresent: true,
          clientScopes: authority.scopes,
        });
        if (!cwd.ok) {
          throw new Error(cwd.error.message);
        }
      }
      const directRoot =
        request.cwd ??
        (request.projectId && project?.project?.configuredRoot ? project.project.root : undefined);
      if (directRoot) {
        const root = await prepareSessionCreateFilesystemRoot({
          cfg: config(),
          enforceSandboxContainment: true,
          sessionCwd: directRoot,
          requestedProjectId: request.projectId,
          targetAgentId: agentId,
        });
        if (!root.ok) {
          throw new Error(root.error.message);
        }
      }
      return request;
    };
    const create = async (request: SessionsCreateParams, assertCurrent: SessionSourceAssertion) => {
      const session = await maybeSpawnVisibleSession({
        raw: { ...request, visible: true },
        label: request.label ?? "",
        task: "",
        requestedAgentId: agentId,
        runtime: "subagent",
        sandbox: "inherit",
        expectsCompletionMessage: false,
        options: {
          ...initial.caller.workerSpawnContext,
          independent: true,
          agentSessionKey: coordinatorKey,
          requesterAgentIdOverride: coordinatorAgent,
          expectedParentSessionId: coordinatorId,
          assertActive: assertCurrent,
          config: config(),
          workerDestination: {
            settings: {
              permissionMode: request.permissionMode,
              ...(request.toolOverrides ? { toolOverrides: request.toolOverrides } : {}),
              idempotencyKey: request.idempotencyKey,
            },
            expectedProjectRoot: request.projectId ? project?.project?.root : undefined,
          },
        },
      });
      if (
        session?.status !== "created" ||
        !session.childSessionKey ||
        !session.sessionId ||
        session.runStarted ||
        session.runError
      ) {
        throw new Error(
          String(
            session?.error ??
              session?.runError ??
              "Workboard assignment creation expected an idle worker.",
          ),
        );
      }
      if (
        request.worktree &&
        !(session.worktree?.id && session.worktree.path && session.worktree.branch)
      ) {
        throw new Error(
          `Idle session ${session.childSessionKey} did not receive its managed worktree. No brief was dispatched.`,
        );
      }
      return {
        sessionKey: session.childSessionKey,
        sessionId: session.sessionId,
        lifecycleRevision: session.lifecycleRevision ?? null,
        ...(session.worktree
          ? { worktree: { ...session.worktree, baseCommit: request.worktreeBaseRef } }
          : {}),
      };
    };
    initial.assertCurrent();
    selected.assertCurrent();
    const initialGuard = composeSessionSourceAssertion([
      initial.assertCurrent,
      selected.assertCurrent,
      coordinator.source,
      assertWorkspaceCurrent,
      assertAuthority,
    ]);
    // Fresh destination settings start at the agent defaults. Retain only requester ceilings.
    const first = await prepareCreate(
      JSON.stringify([
        pluginId === "workboard" ? initial.instance.instanceId : coordinatorId,
        toolCallId,
      ]),
      { label, ...narrowSessionEventSettings(coordinator.entry, { permissionMode }) },
      initialGuard,
    );
    let worker = await custody.runWithRequester(() => create(first, initialGuard));
    let busy = false;
    const publicWorker = () =>
      Object.freeze({
        sessionKey: worker.sessionKey,
        sessionId: worker.sessionId,
        ...(worker.worktree ? { worktree: worker.worktree } : {}),
      });
    const control = async (replace: boolean) => {
      const user = currentCoordinator(pluginId);
      const requester = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
      const isEvent = user.caller.workerAssignmentCaller === "event";
      const wake = isEvent ? readWorkboardEventAuthority(user.instance) : undefined;
      if (isEvent && !wake) {
        throw new Error(
          "Delegated worker control requires a Workboard wake admitted by this Gateway.",
        );
      }
      if (
        getInProcessGatewayToolContext() !== gateway ||
        user.caller.agentId !== coordinatorAgent ||
        user.caller.sessionKey !== coordinatorKey ||
        user.sessionId !== coordinatorId ||
        (requester.operatorAuthority
          ? requester.operatorAuthority.profileId !== issuer.profileId ||
            (user.caller.workerAssignmentCaller !== "event" &&
              !operatorScopeSatisfied("operator.write", requester.operatorAuthority.scopes))
          : !wake)
      ) {
        throw new Error("Only this assignment's creating coordinator may control its worker.");
      }
      if (busy) {
        throw new Error("A change to this worker assignment is already in progress.");
      }
      busy = true;
      try {
        return await custody.runWithRequester(async () => {
          const current = composeSessionSourceAssertion([
            assertAuthority,
            user.assertCurrent,
            wake,
            requester.assertCurrent,
            ...(replace ? [assertWorkspaceCurrent] : []),
          ]);
          current();
          using resources = new DisposableStack();
          const old = worker;
          const chosen = await prepareSessionControlTarget({
            cfg: config(),
            agentId,
            sessionKey: old.sessionKey,
            expectedSessionId: old.sessionId,
            expectedLifecycleRevision: old.lifecycleRevision,
            operation: "stop",
            authority,
          });
          resources.defer(chosen.release);
          const target = {
            agentId,
            sessionKey: old.sessionKey,
            storePath: chosen.storePath,
          };
          const policy = replace
            ? await captureSessionEntryCurrentCheckAsyncInternal({
                ...target,
                config: config(),
                fields: workerPolicyFields,
              })
            : undefined;
          if (policy) {
            resources.defer(policy.release);
            const entry = policy.entry;
            assertIndependentSession(old.sessionKey, entry, true);
            if (
              !entry ||
              entry.sessionId !== old.sessionId ||
              entry.sandbox ||
              entry.sandboxMode ||
              entry.execHost ||
              entry.execNode ||
              entry.deviceFolder ||
              entry.repositoryWorkspaceId
            ) {
              throw new Error(
                "The worker has session-specific restrictions or placement that fresh creation cannot preserve.",
              );
            }
          }
          // Decide whether the new destination can retain every old restriction
          // before stopping the current writer. A separate session cannot inherit enables.
          const successor = policy
            ? await prepareCreate(
                JSON.stringify([old.sessionId, "replace"]),
                {
                  cwd: policy.entry?.sessionRoot,
                  ...narrowSessionEventSettings(policy.entry, { permissionMode }),
                },
                current,
              )
            : undefined;
          // Reacquire the row in this invocation. Another writer may have retired
          // the issuing turn's prepared SQLite view while its operator remained valid.
          const coordinatorNow = await readCoordinator(expectedCoordinator);
          resources.defer(coordinatorNow.release);
          if (
            coordinatorNow.entry?.projectId !== coordinator.entry?.projectId ||
            coordinatorNow.entry?.worktree?.id !== coordinator.entry?.worktree?.id
          ) {
            throw new Error("The creating coordinator's checkout changed.");
          }
          const guard = composeSessionSourceAssertion([
            current,
            coordinatorNow.source,
            chosen.assertCurrent,
            policy?.source,
          ]);
          guard();
          const afterStop = await stopWorkerAndWaitForSettlement(
            old,
            target,
            {
              agentId: coordinatorAgent,
              sessionKey: coordinatorKey,
              assertCurrent: guard,
            },
            replace ? project : undefined,
          );
          if (successor) {
            worker = await create(successor, afterStop);
          }
          return publicWorker();
        });
      } finally {
        busy = false;
      }
    };
    return {
      get worker() {
        return publicWorker();
      },
      stop: async () => {
        await control(false);
      },
      replace: () => control(true),
      release: custody.release,
    };
  } catch (error) {
    custody?.release();
    throw error;
  }
}
