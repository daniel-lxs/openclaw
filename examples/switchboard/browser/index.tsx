/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import { defineControlUiPlugin, type ControlUiView } from "openclaw/plugin-sdk/control-ui";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
  SWITCHBOARD_CHANGED_EVENT,
  SWITCHBOARD_PLUGIN_ID,
  SWITCHBOARD_COLUMNS,
  type SwitchboardCard,
  type SwitchboardCardList,
  type SwitchboardColumn,
} from "../src/contract.js";
import { CardPane, CardSheet, type SessionRow } from "./card.js";
import { createAnswers, dockCard, followDocked, openQuestions, Questions } from "./questions.js";
import "./styles.css";

const columnAccent: Record<SwitchboardColumn, string> = {
  Parked: "var(--muted)",
  "Needs my attention": "var(--warn)",
  Working: "var(--info)",
  Stalled: "var(--danger)",
  Done: "var(--ok)",
};

const columnKey = (column: SwitchboardColumn) =>
  column === "Needs my attention" ? "needs" : column.toLowerCase();

const emptyColumn: Record<SwitchboardColumn, string> = {
  Parked: "Nothing parked.",
  "Needs my attention": "Nothing needs you right now.",
  Working: "Nothing in progress.",
  Stalled: "Nothing is stuck.",
  Done: "Nothing finished yet.",
};

function openingColumn(cards: readonly SwitchboardCard[]) {
  const filled = (column: SwitchboardColumn) => cards.some((card) => card.column === column);
  const first = filled("Needs my attention") ? undefined : SWITCHBOARD_COLUMNS.find(filled);
  return SWITCHBOARD_COLUMNS.indexOf(first ?? "Needs my attention");
}

function readCollapsedColumns(storageKey: string): ReadonlySet<SwitchboardColumn> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Array.isArray(saved)) {
      return new Set(SWITCHBOARD_COLUMNS.filter((column) => saved.includes(column)));
    }
  } catch {
    // An unavailable or invalid preference must not prevent the board from opening.
  }
  return new Set();
}

const mount: ControlUiView = (container, initial) => {
  const host = initial.host;
  const storageKey = `openclaw.switchboard.collapsed-columns:${host.basePath}`;
  let context = initial;
  let active = false;
  let reading: object | undefined;
  let trailing = false;
  let opener: HTMLElement | undefined;
  let heading: HTMLElement | undefined;
  let rail: HTMLDivElement | undefined;
  let tabs: HTMLDivElement | undefined;
  let opened = false;
  const phoneWidth = window.matchMedia("(max-width: 700px)");
  const [phone, setPhone] = createSignal(phoneWidth.matches);
  const resized = () => setPhone(phoneWidth.matches);
  phoneWidth.addEventListener("change", resized);
  const [board, setBoard] = createSignal<SwitchboardCardList>();
  const cards = () => board()?.cards;
  const [collapsed, setCollapsed] = createSignal(readCollapsedColumns(storageKey));
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [selected, setSelected] = createSignal(context.props.cardId);
  const [sessions, setSessions] = createSignal<readonly SessionRow[]>(host.sessions.rows);
  const [canRead, setCanRead] = createSignal(false);
  const [writable, setWritable] = createSignal(false);
  const [workerChoices, setWorkerChoices] = createSignal(host.agents.rows);
  const [canChooseWorker, setCanChooseWorker] = createSignal(host.connection.canAdmin);
  const [savingWorker, setSavingWorker] = createSignal(false);
  const home = () => board()?.orchestrator?.agentId;
  const [shown, setShown] = createSignal(0);

  async function chooseWorker(workerId: string) {
    const agentId = home();
    if (!agentId || savingWorker()) {
      return;
    }
    setSavingWorker(true);
    setError("");
    try {
      const { config, hash } = await host.request<{ config: OpenClawConfig; hash: string }>(
        "config.get",
        {},
      );
      const entries = config.agents?.entries;
      if (
        !hash ||
        !entries ||
        !Object.hasOwn(entries, agentId) ||
        !Object.hasOwn(entries, workerId)
      ) {
        throw new Error("Agent list changed");
      }
      const grants =
        entries[agentId]?.subagents?.allowAgents ??
        config.agents?.defaults?.subagents?.allowAgents ??
        [];
      if (!grants.includes("*") && !grants.includes(workerId)) {
        await host.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify({
            agents: {
              entries: { [agentId]: { subagents: { allowAgents: [...grants, workerId] } } },
            },
          }),
        });
      }
      refresh();
    } catch {
      setError("Couldn’t save your choice. Refresh the board and choose an agent again.");
    } finally {
      setSavingWorker(false);
    }
  }

  function showColumn(index: number, behavior: ScrollBehavior) {
    rail?.scrollTo({ left: index * rail.clientWidth, behavior });
  }

  function followSwipe() {
    if (!rail || !phone()) {
      return;
    }
    const index = Math.round(rail.scrollLeft / rail.clientWidth);
    if (index !== shown()) {
      setShown(index);
      const tab = tabs?.children[index] as HTMLElement | undefined;
      if (tabs && tab) {
        tabs.scrollTo({
          left: tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2,
          behavior: "smooth",
        });
      }
    }
  }

  function saveCollapsed(next: ReadonlySet<SwitchboardColumn>) {
    setCollapsed(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // The preference still applies to this view when storage is unavailable.
    }
  }

  function toggleColumn(column: SwitchboardColumn) {
    const next = new Set(collapsed());
    if (!next.delete(column)) {
      next.add(column);
    }
    saveCollapsed(next);
  }

  function refresh() {
    if (!active) {
      return;
    }
    if (reading) {
      trailing = true;
      return;
    }
    const token = {};
    reading = token;
    setLoading(true);
    void host
      .request<SwitchboardCardList>("switchboard.cards.list", {})
      .then(
        (result) => {
          if (reading !== token) {
            return;
          }
          setBoard(result);
          setError("");
          if (!opened && phone()) {
            opened = true;
            const index = openingColumn(result.cards);
            setShown(index);
            requestAnimationFrame(() => showColumn(index, "instant"));
          }
        },
        (cause: unknown) => {
          if (reading === token) {
            setError(
              host.redact(cause instanceof Error ? cause.message : "Couldn’t load Switchboard."),
            );
          }
        },
      )
      .finally(() => {
        if (reading !== token) {
          return;
        }
        reading = undefined;
        if (trailing) {
          trailing = false;
          refresh();
        } else {
          setLoading(false);
        }
      });
  }

  function sync() {
    const available = context.presented && host.connection.connected && host.connection.canRead;
    setCanRead(available);
    setSessions(host.sessions.rows);
    setWritable(host.connection.canWrite);
    setWorkerChoices(host.agents.rows);
    setCanChooseWorker(host.connection.canAdmin);
    if (!available) {
      active = false;
      reading = undefined;
      trailing = false;
      setLoading(false);
      setBoard(undefined);
      setError(
        host.connection.connected
          ? "Read access is required to open Switchboard."
          : "Connect to the Gateway to open Switchboard.",
      );
    } else if (!active) {
      active = true;
      setError("");
      refresh();
    }
  }
  const navigate = (id?: string) => {
    setSelected(id);
    host.navigation.openPage(
      { id: "switchboard", ...(id ? { params: { cardId: id } } : {}) },
      { replace: true },
    );
  };
  const stopEvents = host.onEvent(SWITCHBOARD_CHANGED_EVENT, refresh);
  const stopConfig = host.onEvent("config.changed", refresh);
  const stopHost = host.subscribe(sync);
  sync();

  const unmount = render(() => {
    const columns = createMemo(() => {
      const grouped = new Map<SwitchboardColumn, SwitchboardCard[]>(
        SWITCHBOARD_COLUMNS.map((column) => [column, []]),
      );
      for (const card of cards() ?? []) {
        grouped.get(card.column)!.push(card);
      }
      return grouped;
    });
    const folded = (column: SwitchboardColumn) =>
      !phone() && (collapsed().has(column) || !columns().get(column)?.length);
    const byId = createMemo(() => new Map((cards() ?? []).map((card) => [card.id, card])));
    const answers = createAnswers();
    createEffect(
      () => board(),
      (list) => list && followDocked(host, list.orchestrator, list.cards, answers),
    );
    const openCard = (Card: typeof CardPane) => (
      <Show when={selected()} keyed>
        {(id) => (
          <Show
            when={byId().get(id)}
            fallback={
              <p role="status" class="switchboard-muted">
                This card is no longer on the board.{" "}
                <button class="btn" type="button" onClick={() => navigate()}>
                  Dismiss
                </button>
              </p>
            }
          >
            {(card) => (
              <Card
                host={host}
                card={card()}
                sessions={sessions()}
                writable={writable()}
                orchestrator={board()?.orchestrator}
                answers={answers}
                opener={opener}
                close={() => navigate()}
              />
            )}
          </Show>
        )}
      </Show>
    );
    return (
      <section class="switchboard" aria-label="Switchboard">
        <header class="switchboard-heading">
          <h1
            class="page-title"
            tabindex="-1"
            ref={(node) => {
              heading = node;
            }}
          >
            Switchboard
          </h1>
          <Show when={!phone()}>
            <div class="switchboard-controls">
              <Show when={home()}>
                {(agent) => (
                  <a class="btn" href={`${host.basePath}/chat/${encodeURIComponent(agent())}`}>
                    Talk to orchestrator
                  </a>
                )}
              </Show>
              <Show
                when={SWITCHBOARD_COLUMNS.some(
                  (column) => collapsed().has(column) && columns().get(column)?.length,
                )}
              >
                <button class="btn" type="button" onClick={() => saveCollapsed(new Set())}>
                  Expand all
                </button>
              </Show>
              <Show when={canRead()}>
                <button class="btn" type="button" disabled={loading()} onClick={refresh}>
                  Refresh
                </button>
              </Show>
            </div>
          </Show>
        </header>
        <Show when={board()?.needsWorker && canChooseWorker()}>
          <section aria-label="Choose an agent">
            <h2>Who should take assignments from Switchboard?</h2>
            <div class="switchboard-choices">
              <For
                each={workerChoices().filter((agent) => agent.id !== home())}
                fallback={
                  <p>Add another agent in OpenClaw to give Switchboard someone to work with.</p>
                }
              >
                {(agent) => (
                  <button
                    class="btn"
                    type="button"
                    disabled={savingWorker()}
                    onClick={() => void chooseWorker(agent.id)}
                  >
                    Allow {agent.name || agent.identity?.name || agent.id}
                  </button>
                )}
              </For>
            </div>
          </section>
        </Show>
        <Show when={error()}>
          {(message) => (
            <p class="switchboard-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <Show when={loading() && !cards()}>
          <p class="switchboard-muted" role="status">
            Loading cards…
          </p>
        </Show>
        <Show when={cards()}>
          <Show when={phone()}>
            <div
              class="switchboard-tabs"
              role="tablist"
              aria-label="Columns"
              ref={(element) => (tabs = element)}
            >
              <For each={SWITCHBOARD_COLUMNS}>
                {(column, index) => {
                  const count = () => columns().get(column)?.length ?? 0;
                  return (
                    <button
                      class="switchboard-tab"
                      type="button"
                      role="tab"
                      aria-selected={shown() === index() ? "true" : "false"}
                      aria-controls={`switchboard-column-${columnKey(column)}`}
                      data-empty={count() ? undefined : ""}
                      onClick={() => {
                        setShown(index());
                        showColumn(index(), "smooth");
                      }}
                    >
                      <span
                        class="statusDot"
                        aria-hidden="true"
                        style={{ background: columnAccent[column] }}
                      />
                      {column}
                      <span class="switchboard-tab-count">{count()}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
          <div
            class="switchboard-columns"
            ref={(element) => (rail = element)}
            onScroll={followSwipe}
            style={{
              "grid-template-columns": SWITCHBOARD_COLUMNS.map((column) =>
                folded(column)
                  ? "var(--switchboard-collapsed-track)"
                  : "var(--switchboard-expanded-track)",
              ).join(" "),
            }}
          >
            <For each={SWITCHBOARD_COLUMNS}>
              {(column) => {
                const entries = () => columns().get(column) ?? [];
                const isCollapsed = () => folded(column);
                const stackId = `switchboard-stack-${columnKey(column)}`;
                return (
                  <section
                    class={[
                      "switchboard-column",
                      { "switchboard-column--collapsed": isCollapsed() },
                    ]}
                    id={`switchboard-column-${columnKey(column)}`}
                    data-column={columnKey(column)}
                    aria-label={column}
                  >
                    <header class="switchboard-column-heading">
                      <span
                        class="statusDot"
                        aria-hidden="true"
                        style={{ background: columnAccent[column] }}
                      />
                      <h2>{column}</h2>
                      <span aria-label={`${entries().length} cards`}>{entries().length}</span>
                      <Show when={entries().length}>
                        <button
                          class="switchboard-column-toggle"
                          type="button"
                          aria-label={`${isCollapsed() ? "Expand" : "Collapse"} ${column}`}
                          aria-expanded={isCollapsed() ? "false" : "true"}
                          aria-controls={stackId}
                          onClick={() => toggleColumn(column)}
                        />
                      </Show>
                    </header>
                    <div id={stackId} class="switchboard-stack" hidden={isCollapsed()}>
                      <Show when={phone() && !entries().length}>
                        <p class="switchboard-empty">{emptyColumn[column]}</p>
                      </Show>
                      <For each={entries()} keyed={(card) => card.id}>
                        {(card) => {
                          const summary = () => host.redact(card().report?.line ?? "");
                          return (
                            <article class="switchboard-card" data-card-id={card().id}>
                              <h3>
                                <a
                                  class="switchboard-card-link"
                                  href={host.navigation.pageHref({
                                    id: "switchboard",
                                    params: { cardId: card().id },
                                  })}
                                  aria-haspopup={phone() ? "dialog" : undefined}
                                  onClick={(event) => {
                                    if (
                                      event.button ||
                                      event.metaKey ||
                                      event.ctrlKey ||
                                      event.shiftKey ||
                                      event.altKey
                                    ) {
                                      return;
                                    }
                                    event.preventDefault();
                                    opener = event.currentTarget;
                                    navigate(card().id);
                                  }}
                                >
                                  {host.redact(card().title)}
                                </a>
                              </h3>
                              <Show when={!openQuestions(card(), answers).length && summary()}>
                                {(line) => <p>{line()}</p>}
                              </Show>
                              <Show when={card().report?.asks?.length}>
                                <Questions
                                  host={host}
                                  card={card()}
                                  answers={answers}
                                  writable={writable()}
                                  compact
                                  onSomethingElse={
                                    board()?.orchestrator && host.dock
                                      ? () =>
                                          dockCard(host, board()!.orchestrator!, card(), answers)
                                      : undefined
                                  }
                                />
                              </Show>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                );
              }}
            </For>
          </div>
          <Show when={!phone()}>{openCard(CardPane)}</Show>
          <Show when={phone() && home()}>
            {(agent) => (
              <a
                class="btn switchboard-talk"
                href={`${host.basePath}/chat/${encodeURIComponent(agent())}`}
              >
                Talk to orchestrator
              </a>
            )}
          </Show>
          <Show when={phone()}>{openCard(CardSheet)}</Show>
        </Show>
      </section>
    );
  }, container);
  return {
    update(next) {
      context = next;
      setSelected(next.props.cardId);
      sync();
    },
    focus() {
      heading?.focus();
    },
    dispose() {
      phoneWidth.removeEventListener("change", resized);
      active = false;
      reading = undefined;
      stopHost();
      stopEvents();
      stopConfig();
      unmount();
    },
  };
};

export default defineControlUiPlugin({
  id: SWITCHBOARD_PLUGIN_ID,
  activate(host) {
    const stopPage = host.ui.registerPage({ id: "switchboard", label: "Switchboard", mount });
    const stopNav = host.ui.registerNavigation({
      id: "switchboard",
      label: "Switchboard",
      page: { id: "switchboard" },
      icon: "kanban",
      order: 10,
    });
    return () => {
      stopNav();
      stopPage();
    };
  },
});
