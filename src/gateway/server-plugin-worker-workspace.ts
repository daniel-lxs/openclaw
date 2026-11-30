import { realpath } from "node:fs/promises";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveWorktreeBase } from "../agents/worktrees/base-ref.js";
import { resolveRepositoryPaths } from "../agents/worktrees/repository-paths.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { findGitRootAsync } from "../infra/git-root.js";
import { resolveWorkspaceProject } from "../projects/project-registry.js";
import {
  prepareSessionCreateFilesystemRoot,
  prepareSessionCreateRequestedCwd,
} from "./server-methods/session-create-root.js";
import {
  resolveSessionProjectRootForRecord,
  selectSessionWorktreeProjectSource,
} from "./session-project-source.js";

type AssignmentProject = {
  id: string;
  root: string;
  configuredRoot?: string;
  selection?: Awaited<ReturnType<typeof selectSessionWorktreeProjectSource>>;
};
type AssignmentCheckout = {
  cwd: string;
  workerAgent: string;
  project?: AssignmentProject;
  repoRoot?: string;
};

function changedProject(): never {
  throw new Error("The selected project no longer owns the coordinator's Git checkout.");
}

export function assertAssignmentProjectCurrent(
  source: AssignmentCheckout | undefined,
  cfg: OpenClawConfig,
) {
  const project = source?.project;
  if (
    project?.configuredRoot &&
    resolveWorkspaceProject(cfg, project.id)?.repoRoot !== project.configuredRoot
  ) {
    changedProject();
  }
}

/** Keep the selected project stable while Stop is dispatched. Native creation later takes its own lease. */
export async function withAssignmentStopSource<T>(
  source: AssignmentCheckout | undefined,
  assertCurrent: SessionSourceAssertion,
  run: (guard: SessionSourceAssertion) => Promise<T>,
): Promise<T> {
  const selected = source?.project?.selection;
  if (!selected) {
    return run(assertCurrent);
  }
  return selected.withCurrent((current) => {
    const guard = composeSessionSourceAssertion(
      [assertCurrent, current.assertCurrent],
      (assertSources) => {
        assertSources();
        if (
          !current.project ||
          current.project.repoRoot !== selected.project.repoRoot ||
          current.project.source !== selected.project.source ||
          current.project.originUrl !== selected.project.originUrl
        ) {
          changedProject();
        }
      },
    );
    guard();
    return run(guard);
  });
}

/** Workboard takes its source from the coordinator's checkout or the target agent's
 * configured repository when the coordinator has an operations workspace. */
export async function selectWorkerAssignmentCheckout(
  cfg: OpenClawConfig,
  coordinatorAgent: string,
  coordinator: Pick<SessionEntry, "sessionRoot" | "projectId" | "worktree">,
  workerAgent: string,
): Promise<AssignmentCheckout | undefined> {
  const cwd = coordinator.sessionRoot ?? resolveAgentWorkspaceDir(cfg, coordinatorAgent);
  if (await findGitRootAsync(cwd)) {
    const source: AssignmentCheckout = {
      cwd,
      workerAgent,
      repoRoot: coordinator.worktree?.repoRoot,
    };
    if (coordinator.projectId) {
      const id = coordinator.projectId;
      const selection = await selectSessionWorktreeProjectSource(id);
      const record = selection?.project ?? resolveWorkspaceProject(cfg, id);
      if (!record) {
        changedProject();
      }
      const root = await resolveSessionProjectRootForRecord(record, true);
      if (!root.ok) {
        throw new Error(root.error.message);
      }
      source.project = {
        id,
        root: root.value,
        selection,
        ...(selection ? {} : { configuredRoot: record.repoRoot }),
      };
    }
    return source;
  }
  if (coordinator.worktree) {
    throw new Error("The coordinator's selected project checkout is unavailable.");
  }
  if (coordinator.projectId) {
    // The project picker also offers ordinary agent workspaces with no Git checkout.
    // Only that same, still-configured workspace can fall back to the worker project.
    const workspace = resolveWorkspaceProject(cfg, coordinator.projectId);
    const root = workspace && (await resolveSessionProjectRootForRecord(workspace, false));
    if (!root?.ok || root.value !== (await realpath(cwd))) {
      throw new Error("The coordinator's selected project checkout is unavailable.");
    }
  }
  const workerCwd = resolveAgentWorkspaceDir(cfg, workerAgent);
  return workerCwd !== cwd && (await findGitRootAsync(workerCwd))
    ? { cwd: workerCwd, workerAgent }
    : undefined;
}

export async function prepareWorkerAssignmentWorkspace(
  source: AssignmentCheckout | undefined,
  readOnly: boolean,
  fallbackCwd: string | undefined,
  assertCurrent: () => void,
  cfg: OpenClawConfig,
  scopes: readonly string[],
) {
  if (!source) {
    return { cwd: fallbackCwd };
  }
  assertAssignmentProjectCurrent(source, cfg);
  const root = source.project?.root ?? source.repoRoot;
  if (root && root !== source.cwd) {
    const [checkout, repository] = await Promise.all([
      resolveRepositoryPaths(source.cwd),
      resolveRepositoryPaths(root),
    ]);
    assertCurrent();
    if (checkout.commonDir !== repository.commonDir) {
      changedProject();
    }
  }
  if (readOnly) {
    const access = await prepareSessionCreateRequestedCwd({
      cfg,
      requestedCwd: source.cwd,
      permissionMode: "read-only",
      clientPresent: true,
      clientScopes: scopes,
    });
    assertCurrent();
    if (access.ok) {
      const direct = await prepareSessionCreateFilesystemRoot({
        cfg,
        enforceSandboxContainment: true,
        sessionCwd: access.value,
        targetAgentId: source.workerAgent,
      });
      if (direct.ok) {
        return { cwd: direct.value.sessionCwd };
      }
      if (!source.project && !source.repoRoot) {
        throw new Error(direct.error.message);
      }
    } else if (!source.project && !source.repoRoot) {
      throw new Error(access.error.message);
    }
  }
  const base = await resolveWorktreeBase(source.cwd, "HEAD", undefined, assertCurrent);
  const selector = source.project ? { projectId: source.project.id } : { cwd: root ?? source.cwd };
  return { ...selector, worktree: true, worktreeBaseRef: base.commit };
}
