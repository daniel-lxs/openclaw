import "../../test/dom.setup.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { workboardTestHost } from "../../test/host.setup.ts";
import { createViewContext } from "../../test/host.ts";
import { createTasksPage } from "./tasks-page.tsx";

it("shows the five summary columns in order with access to the Cards board below them", async () => {
  const fixture = workboardTestHost();
  Object.assign(fixture.connection, { connected: true, canWrite: false, canAdmin: false });
  const pages: Record<string, unknown> = {
    "workboard.cards.list": { cards: [{ id: "idea", title: "Plan the move", status: "todo" }] },
    "sessions.list": { sessions: [] },
    "question.list": { questions: [] },
  };
  fixture.host.request = vi.fn(
    async (method: string) => pages[method],
  ) as typeof fixture.host.request;
  const container = document.createElement("div");
  const view = createTasksPage(container, createViewContext(fixture.host, {}));
  onTestFinished(() => view?.dispose?.());

  await vi.waitFor(() => expect(container.querySelector("h2")).toBeTruthy());
  expect([...container.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "Parked 1",
    "Needs my attention 0",
    "Working 0",
    "Stalled 0",
    "Done 0",
  ]);
  expect(container.querySelector("h3")?.textContent).toBe("Plan the move");
  const cards = container.querySelector('a[href="/workboard"]');
  expect(cards?.textContent).toBe("Open Cards board");
  expect([...container.querySelectorAll("h2")].at(-1)!.compareDocumentPosition(cards!)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

it("keeps an unreadable pull request on the board and refreshes it after a refused Land", async () => {
  const url = "https://github.com/acme/app/pull/7";
  const card = {
    id: "card",
    title: "Returns note",
    status: "done",
    labels: [],
    updatedAt: 1,
    metadata: { proof: [{ id: "p", status: "passed", createdAt: 1, url }] },
  };
  let head = "old";
  let readable = false;
  const replies: Record<string, (params?: { head?: string }) => unknown> = {
    "workboard.cards.list": () => ({ cards: [card] }),
    "sessions.list": () => ({ sessions: [] }),
    "question.list": () => ({ questions: [] }),
    "workboard.cards.pullRequests": () => ({
      pullRequests: readable
        ? [
            {
              url,
              title: "Note",
              state: "open",
              head,
              checks: { passed: 0, failed: 0, pending: 0 },
            },
          ]
        : [{ url, error: "Pull request read failed" }],
    }),
    "workboard.cards.finish": (params) => {
      if (params?.head !== "new") {
        head = "new";
        throw new Error("The pull request changed since you looked.");
      }
      return { outcome: "merged", removed: true };
    },
  };
  const fixture = workboardTestHost();
  Object.assign(fixture.connection, { connected: true, canWrite: true, canAdmin: true });
  const request = vi.fn(async (method: string, params?: { head?: string }) =>
    replies[method]!(params),
  );
  fixture.host.request = request as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const view = createTasksPage(container, createViewContext(fixture.host, {}));
  onTestFinished(() => view?.dispose?.());
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  const land = () => button("Land");
  const finishes = () =>
    request.mock.calls.filter(([method]) => method === "workboard.cards.finish");

  await vi.waitFor(() => expect(container.textContent).toContain("Pull request read failed"));
  expect(button("Close")).toBeUndefined();
  readable = true;
  button("Refresh")!.click();
  await vi.waitFor(() => expect(land()).toBeDefined());
  land()!.click();
  await vi.waitFor(() => expect(container.textContent).toContain("changed since you looked"));
  await vi.waitFor(() => {
    expect(land()?.disabled).toBe(false);
    land()!.click();
    expect(finishes().at(-1)?.[1]).toMatchObject({ head: "new" });
  });
});

it("offers the open pull request decisions and sends Park to the reporting orchestrator", async () => {
  const url = "https://github.com/acme/app/pull/27";
  const by = { agentId: "coordinator", sessionKey: "agent:coordinator:thread:review" };
  const card = {
    id: "handoff",
    title: "Publish the guide",
    status: "blocked",
    agentId: "writer",
    updatedAt: 1,
    sourceUrl: url,
    metadata: {
      automation: {
        report: { by, asks: [{ id: "merge", kind: "merge", text: "Land the guide?", at: 1 }] },
      },
    },
  };
  const fixture = workboardTestHost();
  Object.assign(fixture.connection, { connected: true, canWrite: true, canAdmin: true });
  Object.assign(fixture.host.agents, { defaultId: "coordinator" });
  const replies: Record<string, unknown> = {
    "workboard.cards.list": { cards: [card] },
    "sessions.list": { sessions: [] },
    "question.list": { questions: [] },
    "workboard.cards.pullRequests": {
      pullRequests: [
        {
          url,
          title: "Guide",
          head: "reviewed",
          state: "open",
          checks: { passed: 1, pending: 0, failed: 0 },
        },
      ],
    },
  };
  const request = vi.fn(async (method: string, _params?: unknown) => replies[method] ?? {});
  fixture.host.request = request as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const view = createTasksPage(container, createViewContext(fixture.host, {}));
  onTestFinished(() => view?.dispose?.());
  const item = () => container.querySelector(".switchboard-item");
  await vi.waitFor(() => expect(item()?.textContent).toContain("Close PR"));
  expect(item()?.querySelector('a[href="/chat/coordinator"]')).toBeTruthy();
  expect(item()?.querySelector('a[href="' + url + '"]')).toBeTruthy();
  const buttons = [...item()!.querySelectorAll("button")];
  expect(buttons.map((b) => b.textContent?.trim())).toEqual(
    expect.arrayContaining(["Land", "Park", "Close PR"]),
  );
  buttons.find((b) => b.textContent?.trim() === "Park")!.click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("workboard.cards.answered", {
      id: "handoff",
      askId: "merge",
      answer: "Park",
      accepted: false,
    }),
  );
  expect(request).toHaveBeenCalledWith("chat.send", expect.objectContaining(by));
  expect(request.mock.calls.some(([method]) => method === "workboard.cards.finish")).toBe(false);
});
