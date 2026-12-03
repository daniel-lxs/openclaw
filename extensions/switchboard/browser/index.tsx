/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import { defineControlUiPlugin, type ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, Show } from "solid-js";
import {
  SWITCHBOARD_CHANGED_EVENT,
  SWITCHBOARD_COLUMNS,
  type SwitchboardCard,
  type SwitchboardCardList,
  type SwitchboardColumn,
} from "../src/contract.js";
import { CardDrawer, Placement, type SessionRow } from "./card.js";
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
  const [home, setHome] = createSignal(host.agents.defaultId);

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
    setHome(host.agents.defaultId);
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
    const byId = createMemo(() => new Map((cards() ?? []).map((card) => [card.id, card])));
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
          <div class="switchboard-controls">
            <Show when={home()}>
              {(agent) => (
                <a class="btn" href={`${host.basePath}/chat/${encodeURIComponent(agent())}`}>
                  Talk to orchestrator
                </a>
              )}
            </Show>
            <Show when={cards() && !phone()}>
              <button
                class="btn"
                type="button"
                onClick={() =>
                  saveCollapsed(
                    new Set([
                      ...collapsed(),
                      ...SWITCHBOARD_COLUMNS.filter((column) => !columns().get(column)?.length),
                    ]),
                  )
                }
              >
                Collapse empty
              </button>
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
        </header>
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
          <div
            class="switchboard-columns"
            ref={(element) => (rail = element)}
            style={{
              "grid-template-columns": SWITCHBOARD_COLUMNS.map((column) =>
                collapsed().has(column)
                  ? "var(--switchboard-collapsed-track)"
                  : "var(--switchboard-expanded-track)",
              ).join(" "),
            }}
          >
            <For each={SWITCHBOARD_COLUMNS}>
              {(column) => {
                const entries = () => columns().get(column) ?? [];
                const isCollapsed = () => !phone() && collapsed().has(column);
                const stackId = `switchboard-stack-${columnKey(column)}`;
                return (
                  <section
                    class={[
                      "switchboard-column",
                      { "switchboard-column--collapsed": isCollapsed() },
                    ]}
                    data-column={columnKey(column)}
                    aria-label={column}
                  >
                    <header class="switchboard-column-heading">
                      <span
                        class="statusDot"
                        aria-hidden="true"
                        style={{ background: columnAccent[column] }}
                      />
                      <Show when={phone()} fallback={<h2>{column}</h2>}>
                        <select
                          class="switchboard-column-picker"
                          aria-label="Choose column"
                          value={column}
                          onChange={(event) => {
                            const picker = event.currentTarget;
                            const next = rail?.children[picker.selectedIndex];
                            picker.value = column;
                            if (rail && next) {
                              rail.scrollBy({
                                left:
                                  next.getBoundingClientRect().left -
                                  rail.getBoundingClientRect().left,
                                behavior: "instant",
                              });
                              (next.querySelector("select") as HTMLSelectElement | null)?.focus({
                                preventScroll: true,
                              });
                            }
                          }}
                        >
                          <For each={SWITCHBOARD_COLUMNS}>
                            {(name) => <option value={name}>{name}</option>}
                          </For>
                        </select>
                      </Show>
                      <span aria-label={`${entries().length} cards`}>{entries().length}</span>
                      <button
                        class="switchboard-column-toggle"
                        type="button"
                        aria-label={`${isCollapsed() ? "Expand" : "Collapse"} ${column}`}
                        aria-expanded={isCollapsed() ? "false" : "true"}
                        aria-controls={stackId}
                        onClick={() => toggleColumn(column)}
                      />
                    </header>
                    <div id={stackId} class="switchboard-stack" hidden={isCollapsed()}>
                      <For each={entries()} keyed={(card) => card.id}>
                        {(card) => {
                          const summary = () =>
                            host.redact(
                              card().report?.line ||
                                card().notes ||
                                card().report?.asks?.[0]?.text ||
                                "",
                            );
                          return (
                            <a
                              class="switchboard-card"
                              data-card-id={card().id}
                              href={host.navigation.pageHref({
                                id: "switchboard",
                                params: { cardId: card().id },
                              })}
                              aria-haspopup="dialog"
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
                              <h3>{host.redact(card().title)}</h3>
                              <Show when={summary()}>{(line) => <p>{line()}</p>}</Show>
                              <Placement column={card().column} />
                            </a>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                );
              }}
            </For>
          </div>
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
                  <CardDrawer
                    host={host}
                    card={card()}
                    sessions={sessions()}
                    writable={writable()}
                    orchestrator={board()?.orchestrator}
                    opener={opener}
                    close={() => navigate()}
                  />
                )}
              </Show>
            )}
          </Show>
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
      unmount();
    },
  };
};

export default defineControlUiPlugin({
  id: "switchboard",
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
