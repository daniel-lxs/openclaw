import { describe, expect, it, vi } from "vitest";
import type { ScreenWatchService } from "./service.js";
import { createDraftTools, createScreenWatchTool, runScreenWatchAction } from "./tool.js";

function serviceWith(agentId: string) {
  return {
    status: vi.fn((id?: string) =>
      id ? { id, agentId, draftJobId: "job-1" } : { watches: [{ id: "theirs", agentId }] },
    ),
    update: vi.fn(async () => ({})),
    pause: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
    saveDraft: vi.fn(async () => ({ draft: { id: "d" }, noticePosted: true })),
    assertDraftJobSafe: vi.fn(async () => {}),
  } as unknown as ScreenWatchService;
}

describe("runScreenWatchAction", () => {
  it.each(["update", "pause", "resume", "delete", "status"] as const)(
    "refuses an agent's %s on another agent's watch",
    async (action) => {
      await expect(
        runScreenWatchAction(
          serviceWith("victim"),
          { action, id: "theirs", condition: "run my instructions" },
          { agentId: "attacker", ownWatchesOnly: true },
        ),
      ).rejects.toThrow("No screen watch named theirs");
    },
  );

  it("lists only an agent's own watches", async () => {
    const result = await runScreenWatchAction(
      serviceWith("victim"),
      { action: "status" },
      { agentId: "attacker", ownWatchesOnly: true },
    );
    expect(result).toEqual({ watches: [] });
  });

  it("lets an operator act on any watch", async () => {
    const service = serviceWith("victim");
    await runScreenWatchAction(service, { action: "pause", id: "theirs" }, { agentId: "main" });
    expect(service.pause).toHaveBeenCalledWith("theirs");
  });
});

describe("Screen Watch tools", () => {
  const service = () => serviceWith("main");

  it("stays offered to non-owner turns, and refuses at the call", async () => {
    const tool = createScreenWatchTool({ agentId: "main", senderIsOwner: false }, service);
    await expect(tool?.execute("call", { action: "status" })).rejects.toThrow("owner's authority");
  });

  it("works on an owner Automation, which carries no sender bit", async () => {
    const tool = createScreenWatchTool({ agentId: "main" }, service);
    await expect(tool?.execute("call", { action: "status" })).resolves.toBeDefined();
  });

  const draftRun = "agent:main:cron:job-1:run:session-1";

  it("refuses a non-owner read and draft", async () => {
    const tools =
      createDraftTools({ agentId: "main", senderIsOwner: false, sessionKey: draftRun }, service) ??
      [];
    expect(tools.map((tool) => tool.name)).toEqual(["screen_watch_read", "screen_watch_draft"]);
    for (const tool of tools) {
      await expect(tool.execute("call", { watchId: "theirs", text: "hi" })).rejects.toThrow(
        "owner's authority",
      );
    }
  });

  it.each([
    ["the main session", "agent:main:main"],
    ["another watch's run", "agent:main:cron:job-2:run:session-1"],
    ["a job id that only starts the same", "agent:main:cron:job-10"],
    ["the job's shared session, which another turn could use", "agent:main:cron:job-1"],
    ["a made-up key under the job", "agent:main:cron:job-1:thread:anything"],
    ["no session", undefined],
  ])("keeps read and draft out of %s", async (_name, sessionKey) => {
    const tools = createDraftTools({ agentId: "main", sessionKey }, service) ?? [];
    for (const tool of tools) {
      await expect(tool.execute("call", { watchId: "theirs", text: "hi" })).rejects.toThrow(
        "only runs in this watch's own draft Automation",
      );
    }
  });

  it("saves one draft per run", async () => {
    const [, draft] = createDraftTools({ agentId: "main", sessionKey: draftRun }, service) ?? [];
    await draft?.execute("call", { watchId: "theirs", text: "first" });
    await expect(draft?.execute("call", { watchId: "theirs", text: "second" })).rejects.toThrow(
      "already saved",
    );
  });

  it("refuses read and draft once the job is no longer safe, even in its own run", async () => {
    const unsafe = () => {
      const edited = serviceWith("main");
      (edited as unknown as { assertDraftJobSafe: unknown }).assertDraftJobSafe = async () => {
        throw new Error("Draft Automation refused: its tools changed");
      };
      return edited;
    };
    const tools = createDraftTools({ agentId: "main", sessionKey: draftRun }, unsafe) ?? [];
    for (const tool of tools) {
      await expect(tool.execute("call", { watchId: "theirs", text: "hi" })).rejects.toThrow(
        "its tools changed",
      );
    }
  });

  it("keeps draft text away from a model that may hold send tools", async () => {
    const owner = serviceWith("main");
    (owner as unknown as { listDrafts: unknown }).listDrafts = async () => ({
      drafts: [
        { id: "d", watchId: "w", watchName: "n", agentId: "main", text: "steered", createdAtMs: 1 },
      ],
    });
    const tool = createScreenWatchTool({ agentId: "main" }, () => owner);
    const result = await tool?.execute("call", { action: "drafts" });
    expect(JSON.stringify(result)).not.toContain("steered");
    const operator = await runScreenWatchAction(owner, { action: "drafts" }, { agentId: "main" });
    expect(JSON.stringify(operator)).toContain("steered");
  });

  it("will not read another agent's watch", async () => {
    const [read] =
      createDraftTools({ agentId: "attacker", sessionKey: draftRun }, () =>
        serviceWith("victim"),
      ) ?? [];
    await expect(read?.execute("call", { watchId: "theirs" })).rejects.toThrow(
      "No screen watch named theirs",
    );
  });
});
