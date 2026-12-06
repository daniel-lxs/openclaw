import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { listAgentIds, resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import type {
  OpenClawConfig,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import type { SwitchboardCard, SwitchboardConversation, SwitchboardWorker } from "./contract.js";
import type { SwitchboardStore } from "./store.js";

export async function assignWorker(
  store: SwitchboardStore,
  runtime: OpenClawPluginApi["runtime"],
  config: OpenClawConfig,
  context: OpenClawPluginToolContext,
  by: SwitchboardConversation,
  input: { cardId: string; agentId: string; brief: string; label?: string; cwd?: string },
) {
  const { cardId: id, brief, label } = input;
  const agentId = input.agentId.trim().toLowerCase();
  const card = await store.execute("read", { id });
  if (card.archivedAt) {
    throw new Error("Restore the card before assigning a worker.");
  }
  const assignment = (record: SwitchboardCard) =>
    record.workers?.find((worker) => worker.agentId === agentId && worker.label === label);
  const saved = assignment(card);
  const link = (worker: SwitchboardWorker) =>
    store.execute("mutate", { kind: "assign", id, by, worker });
  // Older assignments already have a session that may have received its brief.
  if (saved?.runId || saved?.sessionId) {
    return {
      status: "assigned",
      worker: saved,
      card: card.sessionKeys.includes(saved.sessionKey) ? card : await link(saved),
    };
  }
  const allowed = resolveAgentConfig(config, by.agentId)?.subagents?.allowAgents ??
    config.agents?.defaults?.subagents?.allowAgents ?? [by.agentId];
  if (
    !listAgentIds(config).includes(agentId) ||
    !allowed.some((target) => target === "*" || target.trim().toLowerCase() === agentId)
  ) {
    throw new Error("Choose a worker this orchestrator is allowed to assign.");
  }
  if (context.sandboxed || context.fsPolicy?.workspaceOnly) {
    throw new Error("This conversation cannot start a worker outside its workspace.");
  }
  if (
    input.cwd &&
    (!path.isAbsolute(input.cwd) || !(await stat(input.cwd).catch(() => undefined))?.isDirectory())
  ) {
    throw new Error("Give the absolute path to an existing directory for this worker.");
  }
  const key = createHash("sha256")
    .update(JSON.stringify([id, agentId, label]))
    .digest("hex");
  const sessionKey = saved?.sessionKey ?? `agent:${agentId}:subagent:switchboard-${key}`;
  const targetDir = runtime.agent.resolveAgentWorkspaceDir(config, agentId);
  let cwd = saved?.worktree?.path ?? saved?.cwd ?? input.cwd ?? targetDir;
  let worktree = saved?.worktree;
  if (!worktree && !saved?.cwd && !input.cwd) {
    const source =
      (context.workspaceDir &&
        (await runtime.worktrees.resolveCheckoutRoot({ path: context.workspaceDir }))) ??
      (await runtime.worktrees.resolveCheckoutRoot({ path: targetDir }));
    if (source) {
      const head = await runtime.system.runCommandWithTimeout(
        ["git", "-C", source, "rev-parse", "--verify", "HEAD^{commit}"],
        { timeoutMs: 10000 },
      );
      if (head.code !== 0) {
        throw new Error("The selected checkout has no base commit for the worker.");
      }
      const baseCommit = head.stdout.trim();
      const checkout = await runtime.worktrees.create({
        repoRoot: source,
        baseRef: baseCommit,
        name: `switchboard-${key.slice(0, 16)}`,
        ownerKind: "workboard",
        ownerId: `switchboard:${key}`,
      });
      // subagent.run acquires its own Git removal guard when the worker starts.
      await runtime.worktrees.release({ path: checkout.path });
      worktree = { ...checkout, baseCommit };
      cwd = checkout.path;
    }
  }
  // Link before admission so even a fast worker can report. Concurrent calls use the first checkout.
  const linked = await link({ agentId, label, sessionKey, cwd, worktree });
  const worker = assignment(linked)!;
  if (worker.runId) {
    return { status: "assigned", worker, card: linked };
  }
  const run = await runtime.subagent.run({
    sessionKey: worker.sessionKey,
    message: [
      `Switchboard card: ${card.title}`,
      brief,
      "Record your result on this card with switchboard_result before your final reply. Start it with a headline: one short line that says what is done or what the person needs to do.",
    ].join("\n\n"),
    cwd: worker.cwd,
    idempotencyKey: `switchboard:${key}`,
    toolsAlsoAllow: ["switchboard_result"],
    lightContext: true,
    deliver: false,
  });
  const accepted = { ...worker, sessionKey: run.sessionKey ?? worker.sessionKey, runId: run.runId };
  return { status: "assigned", worker: accepted, card: await link(accepted) };
}
