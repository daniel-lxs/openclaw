import { describe, expect, it, vi } from "vitest";
import type { ScreenWatchService } from "./service.js";
import { createDraftTools, createScreenWatchTool, runScreenWatchAction } from "./tool.js";

function serviceWith(agentId: string) {
  return {
    status: vi.fn((id?: string) =>
      id ? { id, agentId } : { watches: [{ id: "theirs", agentId }] },
    ),
    update: vi.fn(async () => ({})),
    pause: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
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

  it("refuses a non-owner read and draft", async () => {
    const tools = createDraftTools({ agentId: "main", senderIsOwner: false }, service) ?? [];
    expect(tools.map((tool) => tool.name)).toEqual(["screen_watch_read", "screen_watch_draft"]);
    for (const tool of tools) {
      await expect(tool.execute("call", { watchId: "theirs", text: "hi" })).rejects.toThrow(
        "owner's authority",
      );
    }
  });

  it("will not read another agent's watch", async () => {
    const [read] = createDraftTools({ agentId: "attacker" }, () => serviceWith("victim")) ?? [];
    await expect(read?.execute("call", { watchId: "theirs" })).rejects.toThrow(
      "No screen watch named theirs",
    );
  });
});
