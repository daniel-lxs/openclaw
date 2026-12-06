import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import type { SwitchboardCard, SwitchboardSnapshot } from "./contract.js";
import { openSwitchboardDatabase } from "./database.js";
import { importSwitchboardSnapshot } from "./import.js";
import { readSwitchboardProof } from "./proof-file.js";
import { createSwitchboardStore } from "./store.js";
import { createSwitchboardTools, resolveOrchestratorAgentId } from "./tools.js";
import { registerWorkerNotices } from "./worker-notices.js";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-switchboard-test-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function testStore() {
  const packageRoot = path.resolve(import.meta.dirname, "..");
  return createSwitchboardStore({
    openKeyedStoreV2: (options) =>
      createPluginStateKeyedStoreV2ForTests(
        "daniel-lxs-switchboard",
        options,
        { assertCurrent: () => {} },
        {
          resolve: (moduleName) => ({
            pluginId: "daniel-lxs-switchboard",
            origin: "global",
            boundaryRoot: packageRoot,
            modulePath: path.join(packageRoot, moduleName.replace(/\.js$/, ".ts")),
          }),
        },
      ),
  });
}

it("reopens a large card and deletes its proof with the card", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", directory());
  const board = testStore();
  const notes = "release notes".repeat(100000);
  const card = await board.execute("mutate", {
    kind: "create",
    fields: { title: "Release notes", notes },
  });
  const withProof = await board.execute("mutate", {
    kind: "proof",
    id: card.id,
    proof: { status: "passed" },
    file: { fileName: "proof.txt", mimeType: "text/plain", bytes: Buffer.from("ready") },
  });
  const attachmentId = withProof.attachments![0]!.id;
  const reopened = testStore();
  expect((await reopened.execute("read", { id: card.id })).notes).toBe(notes);
  expect((await reopened.execute("attachment", { id: attachmentId })).contentBase64).toBe(
    Buffer.from("ready").toString("base64"),
  );
  await reopened.execute("delete", { id: card.id });
  await expect(board.execute("attachment", { id: attachmentId })).rejects.toThrow("not found");
});

it("only the orchestrator gets card tools in a multi-agent fleet", () => {
  const store = testStore();
  const config = {
    agents: {
      ownership: "explicit" as const,
      defaults: { systemAgent: { agentId: "worker" } },
      entries: { coordinate: { tools: { allow: ["switchboard_assign"] } }, worker: {} },
    },
  };
  const runtime = createPluginRuntimeMock();
  const tools = (agentId: string, sessionKey: string, backgroundRun = false) =>
    createSwitchboardTools(
      {
        agentId,
        sessionKey,
        config,
        ...(backgroundRun ? { backgroundRun: { sourceSessionKey: "agent:coordinate:home" } } : {}),
      },
      store,
      runtime,
      () => {},
      () => {},
      () => {},
    ).map((tool) => tool.name);
  expect(tools("worker", "agent:worker:a")).toEqual(["switchboard_result"]);
  expect(tools("coordinate", "agent:coordinate:subagent:one")).toEqual([]);
  expect(tools("coordinate", "agent:coordinate:home", true)).toEqual([]);
  expect(tools("coordinate", "agent:coordinate:other")).toContain("switchboard_move");
});

it("links a worker before its first result and reuses the accepted run on a repeat assignment", async () => {
  const workspaceDir = directory();
  vi.stubEnv("OPENCLAW_STATE_DIR", workspaceDir);
  const store = testStore();
  const runtime = createPluginRuntimeMock();
  vi.mocked(runtime.agent.resolveAgentWorkspaceDir).mockReturnValue(workspaceDir);
  vi.mocked(runtime.worktrees.resolveCheckoutRoot).mockResolvedValue(workspaceDir);
  vi.mocked(runtime.system.runCommandWithTimeout).mockResolvedValue({
    code: 1,
    stdout: "",
    stderr: "",
    signal: null,
    killed: false,
    termination: "exit",
  });
  const agentId = "research";
  const config = {
    agents: {
      entries: {
        desk: { tools: { allow: ["switchboard_assign"] }, subagents: { allowAgents: [agentId] } },
        research: {},
      },
    },
  };
  const track = vi.fn();
  const tools = (sessionKey: string) =>
    createSwitchboardTools(
      {
        agentId: sessionKey.split(":")[1],
        sessionKey,
        runId: "accepted-run",
        config,
        workspaceDir,
      },
      store,
      runtime,
      vi.fn(),
      vi.fn(),
      track,
    );
  const { id } = await store.execute("mutate", {
    kind: "create",
    fields: { title: "Check the draft" },
  });
  vi.mocked(runtime.subagent.run).mockImplementation(
    async ({ sessionKey, toolsAlsoAllow, message, cwd, lightContext }) => {
      expect(lightContext).not.toBe(true);
      expect(cwd).toBe(workspaceDir);
      expect(message).toContain("Read the opening paragraph.");
      expect(toolsAlsoAllow).toEqual(["switchboard_result"]);
      const result = tools(sessionKey).find((tool) => tool.name === "switchboard_result")!;
      await result.execute("result", { note: "The opening is clear.", changesOutcome: false });
      return { sessionKey, runId: "accepted-run" };
    },
  );
  const assign = tools("agent:desk:main").find((tool) => tool.name === "switchboard_assign")!;
  const input = { cardId: id, agentId, brief: "Read the opening paragraph." };
  await assign.execute("first", input);
  await assign.execute("repeat", input);
  expect(runtime.subagent.run).toHaveBeenCalledTimes(1);
  expect(track.mock.calls).toEqual([
    [expect.stringContaining("agent:research:subagent:"), "accepted-run"],
  ]);
  const card = await store.execute("read", { id });
  expect(card.workers).toMatchObject([{ sessionKey: card.sessionKeys[0], runId: "accepted-run" }]);
  expect(card.comments?.map((comment) => comment.body)).toEqual(["The opening is clear."]);
  expect(Object.values(card.runs ?? {})).not.toContain("accepted-run");
});

it("wakes the assigning conversation when a worker stops without filing a result", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", directory());
  const store = testStore();
  const runtime = createPluginRuntimeMock();
  vi.mocked(runtime.subagent.waitForRun).mockResolvedValue({ status: "error", error: "aborted" });
  const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
  const api = createTestPluginApi({ runtime, registerService });
  const notices = registerWorkerNotices(api, store);
  const service = registerService.mock.calls[0]?.[0];
  if (service?.apiVersion !== 2) throw new Error("Missing worker notice service");
  const scheduler = createTestPluginServiceScheduler();
  const ctx = { config: {}, stateDir: directory(), logger: api.logger, scheduler };
  const by = { agentId: "desk", sessionKey: "agent:desk:original" };
  const sessionKey = "agent:research:subagent:switchboard-silent";
  try {
    await service.start(ctx);
    const { id } = await store.execute("mutate", {
      kind: "create",
      fields: { title: "Check the signoff" },
    });
    await store.execute("mutate", {
      kind: "assign",
      id,
      by,
      worker: { agentId: "research", sessionKey, runId: "silent-run" },
    });
    notices.track(sessionKey, "silent-run");
    await vi.waitFor(
      async () => {
        const card = await store.execute("read", { id });
        expect(card.followUp).toMatchObject({ to: by, heard: 1, revision: 1 });
        expect(card.comments?.map((comment) => comment.body)).toEqual([
          "Worker stopped before it recorded a result: aborted.",
        ]);
        expect(card.runs?.[sessionKey]).toBeUndefined();
      },
      { timeout: 10_000 },
    );
    expect(runtime.system.enqueueSessionEvent).toHaveBeenCalledWith(
      expect.stringContaining("aborted"),
      expect.objectContaining(by),
    );
  } finally {
    await service.stop?.(ctx);
    await scheduler.stop();
  }
});

it("uses a sole agent when no system agent is set and leaves an ambiguous board unowned", () => {
  expect(resolveOrchestratorAgentId({ agents: { entries: { solo: {} } } })).toBe("solo");
  expect(resolveOrchestratorAgentId({ agents: { entries: { a: {}, b: {} } } })).toBeUndefined();
});

it("supports direct placement with multiple sessions and keeps each outstanding reply addressed to the conversation that offered it", () => {
  const file = path.join(directory(), "switchboard.sqlite");
  const first = { agentId: "coordinate", sessionKey: "agent:coordinate:first" };
  const second = { agentId: "coordinate", sessionKey: "agent:coordinate:second" };
  const db = openSwitchboardDatabase(file);
  let id: string;
  try {
    const draft = db.mutate({ kind: "create", fields: { title: "Design" } });
    id = draft.id;
    expect(draft.column).toBe("Parked");
    const pending = db.mutate({
      kind: "report",
      id,
      by: first,
      fields: {
        column: "Needs my attention",
        sessionKeys: ["one", "two"],
        actions: [{ label: "Approve draft", reply: "Approve it" }],
        asks: [{ kind: "question", text: "Is the draft ready?", options: ["Yes", "Not yet"] }],
      },
    });
    const offer = pending.report!.actions![0]!;
    const ongoing = db.mutate({
      kind: "report",
      id,
      by: second,
      fields: { line: "Reviewing the revised draft", column: "Working" },
    });
    expect(ongoing.report).toMatchObject({
      by: second,
      actions: [{ ...offer, by: first }],
      asks: [{ by: first, options: ["Yes", "Not yet"] }],
    });
    const [ask] = pending.report!.asks!;
    db.mutate({ kind: "answer", id, answers: [{ id: ask!.id, answer: "Yes" }] });
    expect(db.read(id).report?.asks).toMatchObject([{ answer: "Yes" }]);
    const answered = db.mutate({
      kind: "report",
      id,
      by: second,
      fields: { withdraw: [ask!.id] },
    });
    expect(answered.report?.asks).toBeUndefined();
    db.mutate({ kind: "proof", id, proof: { label: "Check", status: "passed" } });
    db.mutate({ kind: "update", id, fields: { sessionKeys: ["two", "three"] } });
    db.mutate({ kind: "archive", id, archived: true });
    expect(db.list({})).toEqual([]);
    db.mutate({ kind: "archive", id, archived: false });
  } finally {
    db.close();
  }
  const reopened = openSwitchboardDatabase(file);
  try {
    expect(reopened.read(id)).toMatchObject({
      column: "Working",
      sessionKeys: ["two", "three"],
      proof: [{ status: "passed" }],
    });
  } finally {
    reopened.close();
  }
});

it("a linked worker's later result stays on a Done card and stays pending until the orchestrator chat hears it", () => {
  const db = openSwitchboardDatabase(path.join(directory(), "switchboard.sqlite"));
  const chat = { agentId: "main", sessionKey: "agent:main:main" };
  try {
    const { id } = db.mutate({ kind: "create", by: chat, fields: { title: "Fix login" } });
    db.mutate({
      kind: "report",
      id,
      by: chat,
      fields: { column: "Done", sessionKeys: [chat.sessionKey, "agent:worker:a"] },
    });
    const result = { kind: "result" as const, sessionKey: "agent:worker:a", note: "Wrong port." };
    expect(() => db.mutate({ ...result, sessionKey: "agent:worker:b" })).toThrow("not linked");
    db.mutate(result);
    db.mutate(result);
    const card = db.mutate({ ...result, note: "Proof", proof: { status: "passed" } });
    expect(card).toMatchObject({
      column: "Done",
      linkedBy: { "agent:worker:a": chat },
      followUp: { revision: 2, heard: 0, to: chat },
      proof: [{ status: "passed" }],
    });
    expect(db.mutate({ kind: "heard", id, revision: 2 }).followUp?.heard).toBe(2);
  } finally {
    db.close();
  }
});

it("imports source history and exact attachment bytes atomically and preserves later moves when replayed", () => {
  const file = path.join(directory(), "switchboard.sqlite");
  const attachment = {
    id: "proof-1",
    cardId: "a",
    fileName: "before.png",
    mimeType: "image/png",
    createdAt: 12,
    byteSize: 4,
  };
  const card: SwitchboardCard = {
    id: "a",
    title: "Design",
    column: "Done",
    position: 1,
    sessionKeys: ["one", "two"],
    createdAt: 10,
    updatedAt: 12,
    attachments: [attachment],
  };
  const snapshot: SwitchboardSnapshot = {
    cards: [card],
    attachments: [{ attachment, contentBase64: "AAEC/w==" }],
    sourceRecords: [
      { id: "a", record: { metadata: { claim: { ownerId: "old", token: "secret" } } } },
    ],
  };
  expect(() =>
    importSwitchboardSnapshot(file, {
      ...snapshot,
      cards: [{ ...card, id: "new", attachments: [] }, card],
      attachments: [],
    }),
  ).toThrow("Attachment record mismatch");
  expect(importSwitchboardSnapshot(file, snapshot)).toEqual({
    imported: 1,
    existing: 0,
    attachments: 1,
  });
  const db = openSwitchboardDatabase(file);
  try {
    expect(db.list({})).toEqual([card]);
    expect(db.attachment("proof-1")).toEqual(snapshot.attachments[0]);
    expect(
      db.db.prepare("SELECT source_record FROM switchboard_cards").get()?.source_record,
    ).toContain("old");
    expect(
      db.db.prepare("SELECT source_record FROM switchboard_cards").get()?.source_record,
    ).not.toContain("secret");
    db.mutate({ kind: "update", id: "a", fields: { column: "Parked" } });
  } finally {
    db.close();
  }
  expect(importSwitchboardSnapshot(file, snapshot)).toMatchObject({ imported: 0, existing: 1 });
  const final = openSwitchboardDatabase(file);
  try {
    expect(final.read("a").column).toBe("Parked");
    expect(final.delete("a")).toEqual({ deleted: true });
    expect(() => final.attachment("proof-1")).toThrow("not found");
  } finally {
    final.close();
  }
});

it("copies exact small proof bytes and identifies the retained tail of an oversized log", async () => {
  const root = directory();
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
  writeFileSync(path.join(root, "check.png"), bytes);
  expect(await readSwitchboardProof(root, "check.png")).toEqual({
    fileName: "check.png",
    mimeType: "image/png",
    bytes,
  });
  const log = Buffer.alloc(300 * 1024, 32);
  log.write("PASS", log.length - 4);
  writeFileSync(path.join(root, "check.log"), log);
  const copied = await readSwitchboardProof(root, "check.log");
  expect(copied.copyNote).toContain("Last 256 KiB");
  expect(Buffer.from(copied.bytes)).toEqual(log.subarray(-256 * 1024));
  await expect(readSwitchboardProof(root, "../outside")).rejects.toThrow();
});
