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

it("renders the orchestrator’s labels and sends the offered reply back to the same conversation", async () => {
  const fixture = workboardTestHost();
  Object.assign(fixture.connection, { connected: true, canWrite: true, canAdmin: true });
  Object.assign(fixture.host.agents, { defaultId: "coordinator" });
  const by = { agentId: "coordinator", sessionKey: "agent:coordinator:thread:review" };
  const url = "https://example.org/welcome";
  const actions = [
    { id: "read", label: "Read the draft", url },
    { id: "accept", label: "Approve wording", reply: "The wording is approved." },
  ];
  const cards = [
    {
      id: "card",
      title: "Welcome guide",
      status: "review",
      updatedAt: 1,
      sourceUrl: "https://github.com/acme/app/pull/27",
      metadata: { automation: { report: { by, actions } } },
    },
    {
      id: "empty",
      title: "Finished guide",
      status: "done",
      sourceUrl: "https://github.com/acme/app/pull/12",
      updatedAt: 1,
    },
  ];
  const request = vi.fn(async (method: string, _params?: unknown) => {
    if (method === "workboard.cards.list") {
      return { cards };
    }
    if (method === "sessions.list") {
      return { sessions: [] };
    }
    if (method === "question.list") {
      return { questions: [] };
    }
    if (method === "workboard.cards.pullRequests") {
      return { pullRequests: [] };
    }
    return {};
  });
  fixture.host.request = request as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const view = createTasksPage(container, createViewContext(fixture.host, {}));
  onTestFinished(() => view?.dispose?.());
  const item = (title: string) =>
    [...container.querySelectorAll(".switchboard-item")].find(
      (el) => el.querySelector("h3")?.textContent === title,
    );
  await vi.waitFor(() => expect(item("Welcome guide")).toBeDefined());
  const row = item("Welcome guide")!.querySelector(".workboard-report__actions")!;
  expect([...row.querySelectorAll("a,button")].map((el) => el.textContent?.trim())).toEqual([
    "Talk to orchestrator",
    "Read the draft",
    "Approve wording",
  ]);
  expect(row.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe(url);
  const button = row.querySelector("button")!;
  button.click();
  await vi.waitFor(() => expect(button.disabled).toBe(true));
  expect(request).toHaveBeenCalledWith(
    "chat.send",
    expect.objectContaining({
      ...by,
      message: expect.stringContaining(actions[1]!.reply!),
      idempotencyKey: "workboard:card:accept",
    }),
  );
  expect(request.mock.calls.some(([method]) => method === "workboard.cards.finish")).toBe(false);
  expect(item("Finished guide")!.querySelectorAll("button")).toHaveLength(0);
  expect(item("Finished guide")!.textContent).not.toMatch(/What’s next|No next step|Land/);
});
