/** @jsxImportSource @solidjs/web */
import type { QuestionListResult, SessionRow } from "@openclaw/gateway-protocol";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { SWITCHBOARD_COLUMNS } from "../../lib/workboard/card-columns.ts";
import { WORKBOARD_CHANGED_EVENT } from "../../lib/workboard/types.ts";
import { CardReport, OrchestratorChatLink } from "./card-report.tsx";
import { createSessionEntry } from "./session-entry.tsx";
import {
  buildSwitchboard,
  type SwitchboardEntry,
  type SwitchboardTaskRow,
} from "./switchboard-model.ts";

export const createTasksPage: ControlUiView = (container, initialContext) => {
  const host = initialContext.host;
  let context = initialContext;
  let disposed = false;
  let connected = false;
  let generation = 0;
  let heading: HTMLHeadingElement | undefined;
  const loading = new Set<string>();
  const dirty = new Set<string>();
  const [cards, setCards] = createSignal<WorkboardCard[]>();
  const [sessions, setSessions] = createSignal<SwitchboardTaskRow[]>();
  const [questions, setQuestions] = createSignal<QuestionListResult["questions"]>();
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set());
  const [refreshRevision, setRefreshRevision] = createSignal(0);
  const [access, setAccess] = createSignal({
    write: false,
    admin: false,
    home: null as string | null,
  });

  const setError = (key: string, message: string) =>
    setErrors((current) => ({ ...current, [key]: message }));

  /** One load per source at a time; a change during a load runs it once more. */
  function refresh(source: string, load: (owner: number) => Promise<void>) {
    if (!connected) {
      return;
    }
    if (loading.has(source)) {
      dirty.add(source);
      return;
    }
    loading.add(source);
    const owner = generation;
    void load(owner)
      .then(() => {
        if (owner === generation) {
          setError(source, "");
        }
      })
      .catch((error: unknown) => {
        if (owner === generation) {
          setError(source, formatUiError(error));
        }
      })
      .finally(() => {
        if (owner === generation) {
          loading.delete(source);
          if (dirty.delete(source)) {
            refresh(source, load);
          }
        }
      });
  }

  const refreshCards = () =>
    refresh("cards", async (owner) => {
      const loaded: WorkboardCard[] = [];
      let after: unknown;
      do {
        const page = await host.request<{ cards: WorkboardCard[]; nextCursor?: unknown }>(
          "workboard.cards.list",
          after ? { after } : {},
        );
        if (owner !== generation) {
          return;
        }
        loaded.push(...page.cards);
        after = page.nextCursor;
      } while (after);
      setCards(loaded);
    });

  const refreshSessions = () =>
    refresh("sessions", async (owner) => {
      const rows: SwitchboardTaskRow[] = [];
      let offset = 0;
      while (true) {
        const result = await host.request<{ sessions: SessionRow[]; nextOffset?: number | null }>(
          "sessions.list",
          {
            taskOnly: true,
            includeGlobal: true,
            excludeCron: true,
            excludeSubagents: true,
            excludeSystem: true,
            limit: 100,
            offset,
          },
        );
        if (owner !== generation) {
          return;
        }
        rows.push(
          ...result.sessions.flatMap((row) => (row.task ? [{ ...row, task: row.task }] : [])),
        );
        if (result.nextOffset == null || result.nextOffset <= offset) {
          break;
        }
        offset = result.nextOffset;
      }
      setSessions(rows);
    });

  const refreshQuestions = () =>
    refresh("questions", async (owner) => {
      const result = await host.request<QuestionListResult>("question.list", {});
      if (owner === generation) {
        setQuestions(result.questions);
      }
    });

  function refreshAll() {
    setRefreshRevision((revision) => revision + 1);
    refreshCards();
    refreshSessions();
    refreshQuestions();
  }

  function sync() {
    const next =
      !disposed && !context.signal.aborted && context.presented && host.connection.connected;
    setAccess({
      write: host.connection.canWrite,
      admin: host.connection.canAdmin,
      home: host.agents.defaultId,
    });
    if (next === connected) {
      return;
    }
    connected = next;
    generation++;
    loading.clear();
    dirty.clear();
    setCards(undefined);
    setSessions(undefined);
    setQuestions(undefined);
    setErrors({});
    setNotice("");
    setBusy(new Set<string>());
    // Access is applied with the next flush; loads read it after their first response.
    queueMicrotask(refreshAll);
  }

  async function act(key: string, done: string, run: () => Promise<void>) {
    const owner = generation;
    setBusy((keys) => new Set([...keys, key]));
    setError(key, "");
    setNotice("");
    try {
      await run();
      if (owner === generation) {
        setNotice(done);
      }
    } catch (error) {
      if (owner === generation) {
        setError(key, formatUiError(error));
      }
    } finally {
      if (owner === generation) {
        setBusy((keys) => new Set([...keys].filter((item) => item !== key)));
        refreshCards();
        refreshSessions();
      }
    }
  }

  const openSession = (sessionKey: string, agentId?: string) =>
    host.sessions.open({ sessionKey, ...(agentId ? { agentId } : {}) });

  const columns = createMemo(() =>
    buildSwitchboard(cards() ?? [], sessions() ?? [], questions() ?? []),
  );
  const ready = () => cards() !== undefined && sessions() !== undefined;
  const SessionEntry = createSessionEntry({
    redact: (text) => host.redact(text),
    errors,
    busy,
    canWrite: () => access().write,
    open: openSession,
    dismiss: (key, row) =>
      void act(key, "", async () => {
        await host.request("progressCard.put", {
          sessionKey: row.key,
          agentId: row.agentId,
          seenTask: { sessionId: row.sessionId, revision: row.task.revision },
        });
      }),
  });

  const stop = [
    host.subscribe(sync),
    host.onEvent(WORKBOARD_CHANGED_EVENT, refreshCards),
    host.onEvent("sessions.changed", refreshSessions),
    host.onEvent("question.requested", refreshQuestions),
    host.onEvent("question.resolved", refreshQuestions),
  ];
  const unmount = render(
    () => (
      <section class="switchboard">
        <header class="switchboard-header">
          <h1 tabindex="-1" ref={(element: HTMLHeadingElement) => (heading = element)}>
            {t("workboard.tasks.title")}
          </h1>
          <span class="switchboard-grow" role="status">
            {notice()}
          </span>
          <OrchestratorChatLink agentId={access().home} basePath={host.basePath} />
          <button class="switchboard-button" type="button" onClick={refreshAll}>
            {t("common.refresh")}
          </button>
        </header>
        <For each={["cards", "sessions", "questions"].filter((source) => errors()[source])}>
          {(source) => <p role="alert">{errors()[source]}</p>}
        </For>
        <Show when={ready()} fallback={<p role="status">{t("workboard.widget.loading")}</p>}>
          <div class="switchboard-columns">
            <For each={SWITCHBOARD_COLUMNS}>
              {(column) => (
                <section class={`switchboard-column switchboard-column--${column}`}>
                  <h2>
                    {t(`workboard.tasks.${column}`)}{" "}
                    <span class="switchboard-count">{columns()[column].length}</span>
                  </h2>
                  <ul>
                    <For each={columns()[column]} keyed={(entry) => entry.key}>
                      {(entry) => {
                        const value = entry();
                        if (value.kind === "card") {
                          return (
                            <li class="switchboard-item">
                              <h3>
                                {host.redact(
                                  (entry() as Extract<SwitchboardEntry, { kind: "card" }>).card
                                    .title,
                                )}
                              </h3>
                              <CardReport
                                card={(entry() as Extract<SwitchboardEntry, { kind: "card" }>).card}
                                host={host}
                                homeAgentId={access().home}
                                writable={access().write}
                                admin={access().admin}
                                refreshRevision={refreshRevision()}
                                onNotice={setNotice}
                                onRefresh={refreshCards}
                              />
                            </li>
                          );
                        }
                        if (value.kind === "session") {
                          return (
                            <SessionEntry
                              entry={entry() as Extract<SwitchboardEntry, { kind: "session" }>}
                            />
                          );
                        }
                        return (
                          <li class="switchboard-item">
                            <p class="switchboard-line">
                              {host.redact(
                                value.question.questions[0]?.question ??
                                  t("workboard.tasks.question"),
                              )}
                            </p>
                            <div class="switchboard-actions">
                              <a
                                class="switchboard-button switchboard-button--primary"
                                href={`${host.basePath}/ask/${encodeURIComponent(value.question.id)}`}
                              >
                                {t("workboard.tasks.answer")}
                              </a>
                            </div>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                  <Show when={!columns()[column].length}>
                    <p class="switchboard-empty">{t(`workboard.tasks.empty_${column}`)}</p>
                  </Show>
                </section>
              )}
            </For>
          </div>
          <p class="switchboard-footer">
            <a href={host.navigation.pageHref({ id: "workboard" })}>
              {t("workboard.tasks.openCards")}
            </a>
          </p>
        </Show>
      </section>
    ),
    container,
  );
  sync();
  return {
    update(next) {
      context = next;
      sync();
    },
    focus() {
      heading?.focus();
    },
    dispose() {
      disposed = true;
      generation++;
      for (const unsubscribe of stop) {
        unsubscribe();
      }
      unmount();
    },
  };
};
