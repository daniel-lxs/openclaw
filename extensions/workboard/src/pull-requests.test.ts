import { expect, it } from "vitest";
import { finishCardPullRequest, type RunGh } from "./pull-requests.js";
import { reportWorkboardCard } from "./report.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

it("keeps the other merge decision on the board after landing one pull request", async () => {
  const store = createWorkboardSqliteTestStore();
  const { id } = await store.create({ title: "Update two packages" });
  const urls = [1, 2].map((number) => `https://github.com/acme/packages/pull/${number}`);
  const asks = [];
  for (const url of urls) {
    await store.addProof(id, { status: "passed", url });
    const card = await reportWorkboardCard({
      store,
      id,
      caller: { agentId: "main", sessionKey: "agent:main:coord" },
      input: { ask: { kind: "merge", text: `Land ${url}?` } },
    });
    asks.push(card.metadata!.automation!.report!.asks!.at(-1)!);
  }
  await store.move(id, "done", undefined);
  const merged = new Set<string>();
  const gh: RunGh = async ([command, action, url]) => {
    if (command === "api") {
      return JSON.stringify({ allow_squash_merge: true });
    }
    if (action === "merge") {
      merged.add(url);
      return "";
    }
    return JSON.stringify({
      state: merged.has(url) ? "MERGED" : "OPEN",
      headRefOid: "shown-head",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
    });
  };
  await expect(
    finishCardPullRequest({
      store,
      cardId: id,
      url: urls[0]!,
      action: "land",
      head: "shown-head",
      askId: asks[0]!.id,
      gh,
    }),
  ).resolves.toEqual({ outcome: "merged", removed: false });
  expect((await store.get(id))?.metadata?.automation?.report?.asks).toEqual([asks[1]]);
  expect(merged).toEqual(new Set([urls[0]]));
});
