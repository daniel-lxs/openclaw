import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type {
  OpenClawPluginApi,
  OpenClawPluginServiceContextV2,
} from "openclaw/plugin-sdk/plugin-entry";
import type { SwitchboardCard } from "./contract.js";
import type { SwitchboardStore } from "./store.js";

const MINUTE = 60_000;

export function registerWorkerNotices(api: OpenClawPluginApi, store: SwitchboardStore) {
  let service: OpenClawPluginServiceContextV2 | undefined;
  const sending = new Set<string>();
  const live = new Map<string, { runId: string; at: number; quiet: boolean; reported: boolean }>();
  const changed = () => service?.gatewayEvents?.emit("changed", {}, { scope: "operator.read" });

  function followUp(card: SwitchboardCard, wake = true, tries = 0) {
    const pending = card.followUp;
    const owner = service?.scheduler;
    if (!owner || !pending || pending.heard >= pending.revision) return;
    const key = `switchboard:result:${card.id}:${pending.revision}`;
    if (sending.has(key)) return;
    owner.schedule({
      id: key,
      delayMs: 0,
      async run() {
        if (sending.has(key)) return;
        sending.add(key);
        try {
          const { agentId, sessionKey } = pending.to;
          const text = `Worker update on “${card.title}”: ${card.comments?.at(-1)?.body}`;
          if (wake) {
            const expectedTarget = await api.runtime.system.captureSessionEventTarget(
              agentId,
              sessionKey,
            );
            const receipt = api.runtime.system.enqueueSessionEvent(text, {
              agentId,
              sessionKey,
              contextKey: key,
              expectedTarget,
            });
            const accepted = await receipt.accepted;
            if (!accepted.ok) throw new Error(accepted.error);
            const outcome = await receipt.settled;
            if (outcome.status !== "completed" || !outcome.executionStarted) {
              throw new Error(outcome.error ?? outcome.status);
            }
          } else {
            api.runtime.system.enqueueSystemEvent(text, { agentId, sessionKey, contextKey: key });
          }
          await store.execute("mutate", { kind: "heard", id: card.id, revision: pending.revision });
        } catch (error) {
          api.logger.warn(
            `Switchboard could not tell the orchestrator about card ${card.id}: ${formatErrorMessage(error)}`,
          );
          if (!owner.signal.aborted && tries < 20) {
            owner.schedule({
              id: key,
              delayMs: 30_000,
              async run() {
                const current = await store.execute("read", { id: card.id });
                if (current.followUp?.revision === pending.revision)
                  followUp(current, wake, tries + 1);
              },
            });
          }
        } finally {
          sending.delete(key);
        }
      },
    });
  }

  async function stopped(
    card: SwitchboardCard,
    sessionKey: string,
    runId: string,
    note: string,
    ended: boolean,
  ) {
    const next = await store.execute("mutate", {
      kind: "stopped",
      id: card.id,
      sessionKey,
      runId,
      note,
      ended,
    });
    if (
      next.followUp &&
      next.followUp.revision !== card.followUp?.revision &&
      next.comments?.at(-1)?.body === note
    ) {
      changed();
      followUp(next);
    }
  }

  function track(sessionKey: string, runId: string, reported = false) {
    const owner = service?.scheduler;
    if (!owner) return;
    const seen = live.get(sessionKey);
    if (seen?.runId === runId) {
      seen.at = owner.now();
      seen.quiet = false;
      seen.reported ||= reported;
      return;
    }

    const current = { runId, at: owner.now(), quiet: false, reported };
    live.set(sessionKey, current);
    // Waiting and notification belong to the service, including after the assigning turn ends.
    async function watch() {
      if (!owner || owner.signal.aborted || live.get(sessionKey) !== current) return;
      const start = owner.now();
      const wait = await api.runtime.subagent
        .waitForRun({ runId, timeoutMs: MINUTE })
        .catch(() => undefined);
      if (owner.signal.aborted || live.get(sessionKey) !== current) return;
      const ended = wait?.status === "ok" || wait?.status === "error";
      const quiet = Math.floor((owner.now() - current.at) / MINUTE);
      if (ended || wait?.yielded) live.delete(sessionKey);
      if (wait?.yielded) return;
      if (ended || (!current.quiet && quiet >= 15)) {
        current.quiet = true;
        const note = ended
          ? wait.status === "ok"
            ? "Worker finished without recording a result."
            : `Worker stopped before it recorded a result: ${wait.error ?? "the run failed"}.`
          : `Worker has shown no activity for ${quiet} minutes and has not recorded a result. Nothing was stopped.`;
        for (const card of await store.execute("list", {})) {
          if (card.runs?.[sessionKey] === runId)
            await stopped(card, sessionKey, runId, note, ended);
        }
      }
      if (!ended && !owner.signal.aborted && live.get(sessionKey) === current) {
        owner.schedule({
          id: "watch:" + runId,
          delayMs: Math.max(0, start + MINUTE - owner.now()),
          run: watch,
        });
      }
    }
    owner.schedule({
      id: "track:" + runId,
      delayMs: 0,
      async run() {
        if (live.get(sessionKey) !== current) return;
        const linked = (await store.execute("list", {})).filter(
          (card) => card.linkedBy?.[sessionKey],
        );
        if (owner.signal.aborted || live.get(sessionKey) !== current) return;
        if (!linked.length) {
          live.delete(sessionKey);
          return;
        }
        for (const card of linked) {
          if (!current.reported && card.runs?.[sessionKey] !== runId) {
            await store.execute("mutate", { kind: "run", id: card.id, sessionKey, runId });
          }
        }
        await watch();
      },
    });
  }

  api.on("after_tool_call", (event, ctx) => {
    if (ctx.sessionKey && ctx.runId)
      track(ctx.sessionKey, ctx.runId, event.toolName === "switchboard_result" && !event.error);
  });
  api.registerService({
    apiVersion: 2,
    id: "switchboard-events",
    start(ctx) {
      service = ctx;
      ctx.scheduler.schedule({
        id: "recover-worker-notices",
        delayMs: 0,
        async run() {
          for (const card of await store.execute("list", {})) {
            let recovering = false;
            for (const [key, id] of Object.entries(card.runs ?? {})) {
              if (live.get(key)?.runId === id) continue;
              recovering = true;
              await stopped(
                card,
                key,
                id,
                "Worker stopped when the Gateway restarted, before it recorded a result.",
                true,
              );
            }
            if (!recovering) followUp(card);
          }
        },
      });
    },
    stop() {
      service = undefined;
      live.clear();
    },
  });
  return { changed, followUp, track };
}
