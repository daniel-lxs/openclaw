import { expect, it } from "vitest";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

it("retains the original report on pre-split cards when a worker updates its assignment", async () => {
  const { store, stores } = createWorkboardSqliteTestHarness();
  const card = await store.create({ title: "Existing assignment" });
  const report = {
    by: { agentId: "main", sessionKey: "agent:main:review" },
    actions: [{ id: "choice", label: "Approve", reply: "Go ahead" }],
  };
  await stores.cards.register(card.id, {
    version: 1,
    card: {
      ...card,
      metadata: { ...card.metadata, automation: { ...card.metadata?.automation, report } },
    },
  });
  await store.update(card.id, {
    notes: "Worker progress",
    metadata: { automation: { report: { line: "Replacement" } } },
  });
  expect((await store.get(card.id))?.metadata?.automation?.report).toEqual(report);
});
