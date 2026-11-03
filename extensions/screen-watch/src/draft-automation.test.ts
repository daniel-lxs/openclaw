import { describe, expect, it } from "vitest";
import { buildDraftJob, findDraftJobProblem } from "./draft-automation.js";

const job = () => buildDraftJob({ watchId: "hannes", name: "Hannes", agentId: "main" });

describe("draft Automation", () => {
  it("can only read the window and save a draft, and delivers nothing", () => {
    const built = job();
    expect(built.payload.toolsAllow.toSorted()).toEqual([
      "screen_watch_draft",
      "screen_watch_read",
    ]);
    expect(built.delivery).toEqual({ mode: "none" });
    expect(built.failureAlert).toBe(false);
    expect(built.sessionTarget).toBe("isolated");
    expect(findDraftJobProblem(built, "hannes")).toBeUndefined();
  });

  it.each([
    [
      "an added tool",
      { payload: { ...job().payload, toolsAllow: [...job().payload.toolsAllow, "message"] } },
    ],
    ["tools removed from the list", { payload: { kind: "agentTurn", message: "x" } }],
    ["delivery turned on", { delivery: { mode: "announce", channel: "discord" } }],
    ["a default-tools marker", { payload: { ...job().payload, toolsAllowIsDefault: true } }],
    ["a model override", { payload: { ...job().payload, model: "other/model" } }],
    ["a failure destination", { delivery: { mode: "none", failureDestination: { to: "x" } } }],
    ["failure alerts turned on", { failureAlert: { after: 1 } }],
    ["a trigger script", { trigger: { script: "x" } }],
    ["a move into the main session", { sessionTarget: "main" }],
    ["a move to another watch", { schedule: { ...job().schedule, options: { watchId: "other" } } }],
  ])("refuses to run after %s", (_name, change) => {
    expect(findDraftJobProblem({ ...job(), ...change }, "hannes")).toBeDefined();
  });

  it("ignores the run results cron.get reports beside a job's settings", () => {
    const results = { nextRunAtMs: 1, lastRunStatus: "ok", deliverySuppressionReason: "x" };
    expect(findDraftJobProblem({ ...job(), ...results }, "hannes")).toBeUndefined();
  });

  it("appends the operator's instructions", () => {
    const built = buildDraftJob({
      watchId: "hannes",
      name: "Hannes",
      agentId: "main",
      instructions: "Keep replies short.",
    });
    expect(built.payload.message).toContain("Keep replies short.");
  });
});
