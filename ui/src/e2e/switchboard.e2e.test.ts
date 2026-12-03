import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { createControlUiMockSessionRow } from "../test-helpers/control-ui-mock-session-row.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { openSidebarPages } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Standalone Switchboard native page" });
const nativePlugins = [
  {
    pluginId: "switchboard",
    rootDir: path.resolve(import.meta.dirname, "../../../extensions/switchboard"),
    source: "browser/index.tsx",
  },
];
const tab = {
  pluginId: "switchboard",
  id: "switchboard",
  label: "Switchboard",
  icon: "kanban",
  group: "control",
};
const sessionKeys = ["agent:writer:draft", "agent:reviewer:editorial"];
const orchestrator = { agentId: "editor", sessionKey: "agent:editor:main" };
const offeredBy = { agentId: "main", sessionKey: "agent:main:original-draft" };
const report = {
  by: { agentId: "main", sessionKey: "agent:main:continued-draft" },
  line: "Both introductions are ready to review.",
  asks: [
    {
      id: "question",
      text: "Which introduction should we publish?",
      at: 1,
      kind: "question",
      options: ["Short", "Long"],
    },
    { id: "tone", text: "Which tone fits?", at: 1, kind: "question", options: ["Plain", "Warm"] },
  ],
  actions: [
    { id: "read", label: "Read the drafts", url: "https://example.org/drafts" },
    {
      id: "approve",
      label: "Use the shorter introduction",
      reply: "Please publish the short introduction.",
      by: offeredBy,
    },
  ],
  verified: ["editor-check", "release-note"],
};
const file = {
  id: "release-note",
  cardId: "editorial",
  fileName: "readback.txt",
  note: "Editor’s readback",
  mimeType: "text/plain",
  byteSize: 16,
  createdAt: 1,
};
const card = {
  id: "editorial",
  title: "Choose the release introduction",
  column: "Needs my attention",
  position: 0,
  createdAt: 1,
  updatedAt: 2,
  sessionKeys,
  report,
  proof: [{ id: "editor-check", label: "Read both introductions", status: "passed", createdAt: 1 }],
  attachments: [file],
  events: [
    { id: "queue-finished", kind: "moved", at: 1, fromStatus: "running", toStatus: "done" },
    { id: "ask-placed", kind: "placed", at: 2, fromColumn: "Parked", column: "Needs my attention" },
  ],
};
const legacyAsk = {
  ...card,
  id: "window",
  title: "Confirm the release window",
  column: "Stalled",
  report: {
    by: report.by,
    asks: [
      {
        id: "window-question",
        kind: "question",
        text: "What time should publishing start?",
        at: 2,
        by: offeredBy,
      },
    ],
  },
  sessionKeys: [],
  proof: [],
  attachments: [],
};
const sessions = sessionKeys.map((key, index) =>
  createControlUiMockSessionRow(key, index ? "Editorial review" : "Drafting", 20, {
    status: "done",
    hasActiveRun: false,
  }),
);
const url = "plugin?plugin=switchboard&id=switchboard";

suite.define(() => {
  it("shows saved placement beside the report, opens evidence and replies to the original offer", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1480, height: 920 } },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins,
          controlUiTabs: [tab],
          defaultAgentId: orchestrator.agentId,
          sessionScope: "per-sender",
          sessions: [
            ...sessions,
            createControlUiMockSessionRow(orchestrator.sessionKey, "Editorial desk", 20),
          ],
          methodResponses: {
            "switchboard.cards.list": { cards: [card, legacyAsk], orchestrator },
            "switchboard.attachments.get": {
              attachment: file,
              contentBase64: Buffer.from("Both drafts were read.").toString("base64"),
            },
            "chat.send": { runId: "editorial-reply", status: "started" },
            "switchboard.asks.answer": {},
          },
        });
        await page.goto(suite.server.baseUrl + url);
        const board = page.locator(".switchboard");
        const tile = board.locator('[data-column="needs"] [data-card-id="editorial"]');
        await tile.waitFor();
        expect(await page.title()).toContain("Switchboard");
        expect(await board.getByRole("heading", { level: 1 }).textContent()).toBe("Switchboard");
        const pages = await openSidebarPages(page);
        const link = pages.getByRole("link", { name: "Switchboard", exact: true });
        await expect.poll(() => link.count()).toBe(1);
        await link.click();
        await pages.waitFor({ state: "hidden" });
        await tile.waitFor();
        expect(await board.getByRole("heading", { level: 2 }).allTextContents()).toEqual([
          "Parked",
          "Needs my attention",
          "Working",
          "Stalled",
          "Done",
        ]);
        const dots = await board
          .locator(".switchboard-column-heading [aria-hidden=true]")
          .evaluateAll(
            (markers, tokens) =>
              markers.map((marker, index) => {
                const probe = document.createElement("span");
                probe.style.color = `var(${tokens[index]})`;
                marker.after(probe);
                const expected = getComputedStyle(probe).color;
                probe.remove();
                const { width, height } = marker.getBoundingClientRect();
                return { color: getComputedStyle(marker).backgroundColor, expected, width, height };
              }),
            ["--muted", "--warn", "--info", "--danger", "--ok"],
          );
        expect(dots).toHaveLength(5);
        for (const dot of dots) {
          expect(dot).toMatchObject({ color: dot.expected, width: 8, height: 8 });
        }
        expect(await tile.locator("[data-placement]").textContent()).toBe("Needs my attention");
        const proofRoot =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("switchboard-placement")
            : undefined;
        if (proofRoot) {
          await board.screenshot({
            path: path.join(proofRoot, "board.png"),
            animations: "disabled",
          });
        }
        await tile.getByRole("link").click();
        const drawer = page.locator("#switchboard-card-detail");
        await drawer.waitFor();
        expect(await drawer.locator("[data-placement]").textContent()).toBe("Needs my attention");
        expect(await drawer.locator(".switchboard-linked-sessions a").count()).toBe(2);
        expect(
          await drawer.getByRole("link", { name: "Read the drafts" }).getAttribute("href"),
        ).toBe("https://example.org/drafts");
        await drawer.getByText("Which introduction should we publish?", { exact: true }).waitFor();
        await drawer.getByText("Details", { exact: true }).click();
        if (proofRoot) {
          await drawer.screenshot({
            path: path.join(proofRoot, "card.png"),
            animations: "disabled",
          });
        }
        await drawer.locator(".switchboard-activity summary").click();
        await drawer
          .getByText("Worker queue changed from running to done", { exact: true })
          .waitFor();
        await drawer
          .getByText("Orchestrator moved the card from Parked to Needs my attention", {
            exact: true,
          })
          .waitFor();
        expect(await drawer.locator("[data-placement]").textContent()).toBe("Needs my attention");
        await drawer.locator(".switchboard-attachment summary").click();
        await drawer.locator("pre", { hasText: "Both drafts were read." }).waitFor();
        expect((await gateway.waitForRequest("switchboard.attachments.get")).params).toEqual({
          id: file.id,
        });
        await drawer.getByRole("button", { name: "Use the shorter introduction" }).click();
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          ...offeredBy,
          message: expect.stringContaining("Please publish the short introduction."),
          idempotencyKey: "switchboard:editorial:approve",
        });
        await drawer.getByText("Reply sent.", { exact: true }).waitFor();
        expect(await drawer.locator("[data-placement]").textContent()).toBe("Needs my attention");
        await gateway.setMethodResponse("switchboard.cards.list", {
          cards: [{ ...card, column: "Working", updatedAt: 3 }, legacyAsk],
          orchestrator,
        });
        await gateway.emitGatewayEvent("plugin.switchboard.changed", {});
        await expect.poll(() => drawer.locator("[data-placement]").textContent()).toBe("Working");
        await drawer.getByRole("button", { name: "Close card" }).click();
        await board.locator('[data-column="working"] [data-card-id="editorial"]').waitFor();
        await board.locator('[data-card-id="window"]').getByRole("link").click();
        const panel = page.locator(".assistant-panel");
        const composer = panel.locator(".agent-chat__composer-combobox textarea");
        const pill = panel
          .locator(".agent-chat__input--chat")
          .getByText(legacyAsk.title, { exact: true });
        await drawer.getByRole("button", { name: "Talk to orchestrator" }).click();
        await panel.getByRole("button", { name: legacyAsk.title, exact: true }).waitFor();
        await panel.getByText("What time should publishing start?", { exact: true }).waitFor();
        await composer.waitFor();
        await pill.waitFor();
        expect(await drawer.isVisible()).toBe(true);
        await panel.getByRole("button", { name: "Remove work context" }).click();
        await pill.waitFor({ state: "hidden" });
        await drawer.getByRole("button", { name: "Talk to orchestrator" }).click();
        await pill.waitFor();
        await composer.fill("Can it wait until Friday?");
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        await composer.press("Enter");
        const second = await gateway.waitForRequest("chat.send", { after: 1 });
        expect(second.params).toMatchObject({
          sessionKey: orchestrator.sessionKey,
          message: "Can it wait until Friday?",
          workContext: {
            page: "switchboard",
            title: legacyAsk.title,
            detail: { cardId: "window", excerpt: "What time should publishing start?" },
          },
        });
        await pill.waitFor({ state: "hidden" });
        await panel.getByRole("button", { name: "Attach card" }).click();
        await pill.waitFor();
        await drawer
          .getByRole("textbox", { name: "What time should publishing start?" })
          .fill("Tomorrow at 9:00");
        await drawer.getByRole("button", { name: "Send answer" }).click();
        expect((await gateway.waitForRequest("chat.send", { after: 2 })).params).toMatchObject({
          ...offeredBy,
          message: expect.stringContaining(
            "> What time should publishing start?\n\nTomorrow at 9:00",
          ),
          idempotencyKey: "switchboard:window:window-question",
        });
        await drawer.getByText("Sent: Tomorrow at 9:00", { exact: true }).waitFor();
        expect((await gateway.waitForRequest("switchboard.asks.answer")).params).toEqual({
          cardId: "window",
          answers: [{ id: "window-question", answer: "Tomorrow at 9:00" }],
        });
        const [question] = legacyAsk.report.asks;
        const answered = {
          ...legacyAsk,
          report: { ...legacyAsk.report, asks: [{ ...question, answer: "Tomorrow at 9:00" }] },
        };
        await gateway.setMethodResponse("switchboard.cards.list", {
          cards: [{ ...card, column: "Working", updatedAt: 3 }, answered],
          orchestrator,
        });
        await gateway.emitGatewayEvent("plugin.switchboard.changed", {});
        await panel.getByText(question.text, { exact: true }).waitFor({ state: "hidden" });
        await pill.waitFor();
        const working = board.locator('[data-column="working"] [data-card-id="editorial"]');
        await working.getByRole("button", { name: "Short" }).click();
        await working.getByRole("button", { name: "Warm" }).click();
        await working.getByRole("button", { name: "Send 2 answers" }).click();
        expect((await gateway.waitForRequest("chat.send", { after: 3 })).params).toMatchObject({
          ...report.by,
          idempotencyKey: "switchboard:editorial:question,tone",
        });
        await page.reload();
        await board
          .locator('[data-card-id="window"]')
          .getByText("Sent: Tomorrow at 9:00", { exact: true })
          .waitFor();
        expect(await board.locator("[draggable=true],select").count()).toBe(0);
      },
    );
  });
  it("opens a phone on the cards that need attention and jumps to a named column", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      await installNativePluginMockGateway(page, {
        nativePlugins,
        controlUiTabs: [tab],
        methodResponses: { "switchboard.cards.list": { cards: [card, legacyAsk], orchestrator } },
      });
      await page.goto(suite.server.baseUrl + url);
      const board = page.locator(".switchboard");
      const rail = board.locator(".switchboard-columns");
      const inView = (id: string) =>
        board.locator(`[data-card-id="${id}"]`).evaluate((el) => {
          const box = el.getBoundingClientRect();
          return box.left >= 0 && box.right <= window.innerWidth;
        });
      const tile = board.locator('[data-card-id="editorial"]');
      await expect.poll(() => inView("editorial")).toBe(true);
      await board.getByRole("tab", { name: /Stalled/ }).click();
      await expect.poll(() => inView("window")).toBe(true);
      await board.getByRole("tab", { name: /Needs my attention/ }).click();
      await expect.poll(() => inView("editorial")).toBe(true);
      expect(await rail.evaluate((el) => getComputedStyle(el).scrollSnapType)).toBe("x mandatory");
      expect(await board.getByText("Collapse empty").count()).toBe(0);
      await tile.getByRole("link").click();
      await page.getByRole("button", { name: "Talk to orchestrator" }).last().waitFor();
      const header = page.locator(".switchboard-detail-header");
      await page
        .getByRole("dialog", { name: card.title })
        .evaluate((sheet) => Promise.all(sheet.getAnimations().map((motion) => motion.finished)));
      const grip = (await header.boundingBox())!;
      await page.mouse.move(grip.x + 40, grip.y + 10);
      await page.mouse.down();
      await page.mouse.move(grip.x + 40, grip.y + 400, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(500);
      await expect.poll(() => page.getByRole("dialog", { name: card.title }).count()).toBe(0);
    });
  });

  it("persists column collapse, updates hidden counts, and supports one-shot bulk actions", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1480, height: 920 } },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins,
          controlUiTabs: [tab],
          methodResponses: { "switchboard.cards.list": { cards: [card, legacyAsk] } },
        });
        await page.goto(suite.server.baseUrl + url);
        const board = page.locator(".switchboard");
        const attention = board.getByRole("region", { name: "Needs my attention", exact: true });
        const tile = attention.locator('[data-card-id="editorial"]');
        const collapse = attention.getByRole("button", { name: "Collapse Needs my attention" });
        const expand = attention.getByRole("button", { name: "Expand Needs my attention" });
        const working = board.getByRole("region", { name: "Working", exact: true });
        await tile.waitFor();
        expect(await collapse.getAttribute("aria-expanded")).toBe("true");
        await collapse.focus();
        await page.keyboard.press("Space");
        await tile.waitFor({ state: "hidden" });
        expect(await expand.getAttribute("aria-expanded")).toBe("false");
        expect(await expand.getAttribute("aria-controls")).toBe("switchboard-stack-needs");
        await attention.getByLabel("1 cards", { exact: true }).waitFor();

        await board.getByRole("button", { name: "Collapse empty", exact: true }).click();
        await working.getByRole("button", { name: "Expand Working", exact: true }).waitFor();
        await board.getByRole("button", { name: "Collapse Stalled", exact: true }).waitFor();
        expect(await board.locator(".switchboard-column--collapsed").count()).toBe(4);

        await page.reload();
        await expand.waitFor();
        await working.getByRole("button", { name: "Expand Working", exact: true }).waitFor();
        await attention.getByLabel("1 cards", { exact: true }).waitFor();
        await tile.waitFor({ state: "hidden" });

        await gateway.setMethodResponse("switchboard.cards.list", {
          cards: [card, { ...legacyAsk, column: "Working", updatedAt: 3 }],
        });
        await gateway.emitGatewayEvent("plugin.switchboard.changed", {});
        await working.getByLabel("1 cards", { exact: true }).waitFor();
        await working.locator('[data-card-id="window"]').waitFor({ state: "hidden" });
        await board.getByRole("button", { name: "Collapse Stalled", exact: true }).waitFor();

        await board.getByRole("button", { name: "Expand all", exact: true }).click();
        await tile.waitFor();
        await working.locator('[data-card-id="window"]').waitFor();
        await page.reload();
        await tile.waitFor();
        expect(await board.locator(".switchboard-column--collapsed").count()).toBe(0);
      },
    );
  });

  it("keeps a read-only card readable when a session title is absent or evidence is unavailable", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const readerCard = {
        ...card,
        title: "Review the `release:notes` file",
        sessionKeys: ["agent:archived:older"],
      };
      const gateway = await installNativePluginMockGateway(page, {
        nativePlugins,
        controlUiTabs: [tab],
        operatorScopes: ["operator.read"],
        sessions: [],
        methodResponses: {
          "switchboard.cards.list": { cards: [readerCard], orchestrator },
          "switchboard.attachments.get": {
            __mockError: { code: "UNAVAILABLE", message: "The attachment is unavailable." },
          },
        },
      });
      await page.goto(suite.server.baseUrl + url + "&p.cardId=editorial");
      const drawer = page.locator("#switchboard-card-detail");
      await drawer.waitFor();
      expect(await drawer.getByRole("heading", { level: 2 }).textContent()).toBe(readerCard.title);
      await drawer.getByText("Use the shorter introduction", { exact: true }).waitFor();
      expect(
        await drawer.getByRole("button", { name: "Use the shorter introduction" }).count(),
      ).toBe(0);
      expect(await drawer.getByRole("button", { name: "Send answer" }).count()).toBe(0);
      await drawer.getByText("Details", { exact: true }).click();
      const link = drawer.locator(".switchboard-linked-sessions a");
      expect(
        new URL((await link.getAttribute("href"))!, page.url()).searchParams.get("session"),
      ).toBe(readerCard.sessionKeys[0]);
      await drawer.locator(".switchboard-attachment summary").click();
      await drawer
        .getByRole("alert")
        .filter({ hasText: "The attachment is unavailable." })
        .waitFor();
      await gateway.setMethodResponse("switchboard.attachments.get", {
        attachment: file,
        contentBase64: Buffer.from("Restored evidence").toString("base64"),
      });
      await drawer.getByRole("button", { name: "Retry" }).click();
      await drawer.getByText("Restored evidence", { exact: true }).waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
});
