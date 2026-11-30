import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionRow } from "@openclaw/gateway-protocol";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { workboardCardPullRequestUrls } from "@openclaw/workboard-contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildSwitchboard, cardProof } from "../browser/pages/workboard/switchboard-model.js";
import { finishCardPullRequest } from "./pull-requests.js";
import { recordWorkboardAnswer, reportWorkboardCard } from "./report.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const URL = "https://github.com/acme/app/pull/7";
const card = (id: string, patch: Partial<WorkboardCard> = {}): WorkboardCard => ({
  id,
  title: id,
  status: "running",
  priority: "normal",
  labels: [],
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

describe("Switchboard view", () => {
  it("groups visible cards, independent session tasks and questions by who acts next", () => {
    const by = { sessionKey: "agent:main:main", agentId: "main" };
    const follow = {
      ...by,
      sessionId: "s",
      workerSessionKey: "worker",
      startedAt: 1,
      silenceMinutes: 5,
      deadlineAt: 9,
    };
    const asks = [{ id: "a", kind: "ship" as const, text: "Ship?", at: 1 }];
    const task = (
      key: string,
      state: NonNullable<SessionRow["task"]>["state"],
      status?: SessionRow["status"],
    ) => ({
      key,
      kind: "direct" as const,
      agentId: "main",
      status,
      task: { state, line: key, revision: 1, updatedAt: 1 },
    });
    const columns = buildSwitchboard(
      [
        card("inbox", { status: "triage" }),
        card("idea", { status: "backlog" }),
        card("next", { status: "todo" }),
        card("later", { status: "scheduled" }),
        card("queued", { status: "ready" }),
        card("decision", { status: "done", metadata: { automation: { report: { by, asks } } } }),
        card("blocked question", {
          status: "blocked",
          metadata: { automation: { report: { by, asks } } },
        }),
        card("worker", { sessionKey: "worker" }),
        card("checking", { status: "review", metadata: { automation: { follow } } }),
        card("failed", { status: "blocked", metadata: { automation: { follow } } }),
        card("stale", {
          metadata: { stale: { detectedAt: 1, reason: "Worker stopped reporting" } },
        }),
        card("reviewed", { status: "review" }),
        card("finished", { status: "done" }),
        card("closed", { status: "done", metadata: { archivedAt: 2 } }),
      ],
      [
        task("paused", "parked"),
        task("ask", "waiting"),
        task("active", "active"),
        task("timed out", "active", "timeout"),
        task("shipped", "done"),
        task("abandoned", "dropped"),
        task(by.sessionKey, "waiting"),
        task("worker", "done"),
      ],
      [{ id: "q", status: "pending", questions: [], createdAtMs: 1, expiresAtMs: 2 }],
    );
    expect(
      Object.fromEntries(
        Object.entries(columns).map(([column, entries]) => [
          column,
          entries.map((entry) => entry.key),
        ]),
      ),
    ).toEqual({
      parked: [
        "card:inbox",
        "card:idea",
        "card:next",
        "card:later",
        "card:queued",
        "session:main:paused",
      ],
      needs: [
        "card:decision",
        "card:blocked question",
        "card:failed",
        "session:main:ask",
        "question:q",
      ],
      working: ["card:worker", "card:checking", "session:main:active"],
      stalled: ["card:stale", "session:main:timed out"],
      done: ["card:reviewed", "card:finished", "session:main:shipped"],
    });
  });

  it("stores only the reporting orchestrator's buttons, preserving offers on refresh and clearing them explicitly", async () => {
    const store = createWorkboardSqliteTestStore();
    const by = { agentId: "main", sessionKey: "agent:main:main" };
    const created = await store.create({ title: "Guide", sessionKey: "agent:worker:one" });
    const save = (input: Record<string, unknown>, sessionKey = by.sessionKey) =>
      reportWorkboardCard({
        store,
        id: created.id,
        input,
        caller: { agentId: by.agentId, sessionKey },
      });
    const actions = [
      { label: "Preview", url: "https://example.org/guide" },
      { label: "Use this wording", reply: "Please use the proposed wording." },
    ];
    await expect(save({ actions }, "agent:worker:one")).rejects.toThrow(/worker cannot report/);
    const first = (await save({ actions })).metadata!.automation!.report!.actions!;
    expect(first).toMatchObject(actions);
    expect(new Set(first.map((action) => action.id)).size).toBe(2);
    expect((await save({ line: "Draft checked." })).metadata!.automation!.report!.actions).toEqual(
      first,
    );
    expect((await save({ actions })).metadata!.automation!.report!.actions).toEqual(first);
    await expect(
      save({ actions: [{ label: "Open", url: "javascript:alert(1)" }] }),
    ).rejects.toThrow(/link/);
    await expect(
      save({ actions: [{ label: "Both", url: actions[0]!.url, reply: "yes" }] }),
    ).rejects.toThrow(/either/);
    const changed = (
      await save({ actions: [actions[0], { ...actions[1], reply: "Use the revised wording." }] })
    ).metadata!.automation!.report!.actions!;
    expect(changed[0]).toEqual(first[0]);
    expect(changed[1]!.id).not.toBe(first[1]!.id);
    await save({ actions: [] });
    expect((await store.get(created.id))!.metadata!.automation!.report!.actions).toBeUndefined();
  });

  it("marks only what the orchestrator verified", async () => {
    const store = createWorkboardSqliteTestStore();
    const created = await store.create({ title: "Fix", sessionKey: "agent:worker:a" });
    const proven = await store.addProof(created.id, { status: "passed", command: "npm test" });
    const proofId = proven.metadata!.proof![0]!.id;
    const report = (sessionKey: string) =>
      reportWorkboardCard({
        store,
        id: created.id,
        input: { verified: [proofId] },
        caller: { sessionKey, agentId: "main" },
      });
    expect(cardProof(proven).checks[0]!.verified).toBe(false);
    await expect(report("agent:worker:a")).rejects.toThrow(/worker cannot report/);
    expect(cardProof(await report("agent:main:main")).checks[0]!.verified).toBe(true);
    await expect(report("agent:other:main")).rejects.toThrow(/Another orchestrator/);
  });

  it("drops a spent next step once the person says ship", async () => {
    const store = createWorkboardSqliteTestStore();
    const created = await store.create({ title: "Fix" });
    const reported = await reportWorkboardCard({
      store,
      id: created.id,
      input: { ask: { kind: "ship", text: "Ship it?" }, next: { kind: "merge_branch" } },
      caller: { sessionKey: "agent:main:main", agentId: "main" },
    });
    const answered = await recordWorkboardAnswer({
      store,
      id: created.id,
      askId: reported.metadata!.automation!.report!.asks![0]!.id,
      answer: "Ship it",
      accepted: true,
    });
    const report = answered.metadata!.automation!.report!;
    expect(report.next).toBeUndefined();
    expect(report.asks).toBeUndefined();
    expect(report.line).toBe('You answered "Ship it". The orchestrator moves next.');
  });

  it("keeps an approved merge on its card, working until it finishes", async () => {
    const store = createWorkboardSqliteTestStore();
    const column = async () => {
      const columns = buildSwitchboard(await store.list(), [], []);
      return Object.entries(columns)
        .filter(([, entries]) => entries.length)
        .map(([name]) => name);
    };
    const created = await store.create({ title: "Footer", status: "done" });
    const offer = () =>
      reportWorkboardCard({
        store,
        id: created.id,
        input: { ask: { kind: "merge", text: "Merge it?" } },
        caller: { sessionKey: "agent:main:main", agentId: "main" },
      });
    const reply = async (accepted: boolean) => {
      const asked = await offer();
      return await recordWorkboardAnswer({
        store,
        id: created.id,
        askId: asked.metadata!.automation!.report!.asks![0]!.id,
        answer: accepted ? "Yes, merge" : "Not yet",
        accepted,
      });
    };

    expect((await reply(false)).status).toBe("done");
    expect(await column()).toEqual(["done"]);

    expect((await reply(true)).status).toBe("review");
    expect(await column()).toEqual(["working"]);

    await store.move(created.id, "blocked", undefined);
    expect(await column()).toEqual(["needs"]);

    await store.move(created.id, "done", undefined);
    expect(await column()).toEqual(["done"]);
  });

  it("resumes or closes a failed merge once the person answers", async () => {
    const store = createWorkboardSqliteTestStore();
    const column = async () => {
      const columns = buildSwitchboard(await store.list(), [], []);
      return Object.entries(columns)
        .filter(([, entries]) => entries.length)
        .map(([name]) => name);
    };
    const created = await store.create({ title: "Sale price", status: "blocked" });
    const answer = async (kind: "question" | "merge", accepted: boolean) => {
      const asked = await reportWorkboardCard({
        store,
        id: created.id,
        input: { ask: { kind, text: "What now?" } },
        caller: { sessionKey: "agent:main:main", agentId: "main" },
      });
      return await recordWorkboardAnswer({
        store,
        id: created.id,
        askId: asked.metadata!.automation!.report!.asks![0]!.id,
        answer: "Keep the sale price",
        accepted,
      });
    };

    await answer("question", true);
    expect(await column()).toEqual(["working"]);

    await store.move(created.id, "blocked", undefined);
    await answer("merge", false);
    expect(await column()).toEqual(["done"]);
  });

  it("counts every recorded worker of a managed card as its worker", async () => {
    const coordinator = "agent:main:main";
    const first = "agent:worker:first";
    const second = "agent:worker:second";
    const managed = card("managed", {
      sessionKey: second,
      metadata: {
        attempts: [{ id: "1", status: "failed", startedAt: 1, sessionKey: first, runId: "r1" }],
        automation: {
          assignment: {
            sessionKey: coordinator,
            sessionId: "s",
            agentId: "main",
            workerSessionKey: second,
          },
        },
      },
    });
    const rows = [coordinator, first, second].map((key) => ({
      key,
      task: { state: "done", line: "Ready.", revision: 1, updatedAt: 1 },
    }));
    const columns = buildSwitchboard([managed], rows as never, []);
    expect(
      Object.values(columns)
        .flat()
        .map((entry) => entry.key),
    ).toEqual(["card:managed"]);

    const store = {
      updateReport: async (_id: string, next: (c: WorkboardCard) => unknown) => next(managed),
    };
    for (const sessionKey of [first, second]) {
      await expect(
        reportWorkboardCard({
          store: store as unknown as WorkboardStore,
          id: "managed",
          input: { verified: ["x"] },
          caller: { sessionKey, agentId: "worker" },
        }),
      ).rejects.toThrow(/worker cannot report/);
    }
  });

  it("copies proof from the managed worktree and keeps checked IDs tied to the reviewed bytes", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sb-home-"));
    const worktree = await mkdtemp(path.join(tmpdir(), "sb-tree-"));
    onTestFinished(() =>
      Promise.all([home, worktree].map((dir) => rm(dir, { recursive: true }))).then(() => {}),
    );
    await writeFile(path.join(worktree, "test.log"), "ok 1");
    const store = createWorkboardSqliteTestStore();
    const created = await store.create({ title: "Fix" });
    const proof = createWorkboardTools({
      context: {
        workspaceDir: await realpath(home),
        sessionKey: "agent:worker:a",
        agentId: "worker",
      },
      store,
      worktreeDir: async () => await realpath(worktree),
    }).find((tool) => tool.name === "workboard_proof")!;
    const log = { id: created.id, label: "Validation", artifactPath: "test.log" };
    await proof.execute("first", { ...log, status: "passed" });
    const recorded = (await store.get(created.id))!.metadata!;
    const attachment = recorded.attachments![0]!;
    expect(attachment.fileName).toBe("test.log");
    await reportWorkboardCard({
      store,
      id: created.id,
      input: { verified: [recorded.proof![0]!.id, attachment.id] },
      caller: { sessionKey: "agent:main:main", agentId: "main" },
    });
    await writeFile(path.join(worktree, "test.log"), "second result failed");
    await proof.execute("second", { ...log, status: "failed" });
    const view = cardProof((await store.get(created.id))!);
    expect(view.files.map((file) => file.verified)).toEqual([true, false]);
    expect(view.checks.map((check) => [check.status, check.verified])).toEqual([
      ["passed", true],
      ["failed", false],
    ]);
  });

  it("lands only the commit the person was shown, never by rebase", async () => {
    const target = card("land", {
      status: "done",
      metadata: { proof: [{ id: "p", status: "passed", createdAt: 1, url: `${URL}/files` }] },
    });
    expect(workboardCardPullRequestUrls(target)).toEqual([URL]);
    const archive = vi.fn(async () => target);
    const store = { get: async () => target, archive } as unknown as WorkboardStore;
    let state = "OPEN";
    const gh = vi.fn(async (args: string[]) => {
      if (args[0] === "api") {
        return JSON.stringify({ allow_squash_merge: false, allow_merge_commit: true });
      }
      if (args[1] === "merge") {
        state = "MERGED";
        return "";
      }
      return JSON.stringify({
        state,
        headRefOid: "abc",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      });
    });
    const land = (head: string) =>
      finishCardPullRequest({ store, cardId: "land", url: URL, action: "land", head, gh });

    await expect(land("old")).rejects.toThrow(/changed since you looked/);
    expect(gh.mock.calls.every(([args]) => args[1] === "view")).toBe(true);

    await expect(land("abc")).resolves.toEqual({ outcome: "merged", removed: true });
    expect(gh).toHaveBeenCalledWith(["pr", "merge", URL, "--merge", "--match-head-commit", "abc"]);
    expect(archive).toHaveBeenCalledWith("land", true, { expectedUpdatedAt: target.updatedAt });
  });
});
