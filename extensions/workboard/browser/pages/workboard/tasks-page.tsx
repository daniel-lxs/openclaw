/** @jsxImportSource @solidjs/web */
import type { QuestionListResult, SessionRow } from "@openclaw/gateway-protocol";
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";

const GROUPS = [
  { state: "waiting", title: "needsYou" },
  { state: "done", title: "readyForYou" },
  { state: "active", title: "active" },
  { state: "parked", title: "parked" },
] as const;

type TaskRow = SessionRow & { task: NonNullable<SessionRow["task"]> };

export const createTasksPage: ControlUiView = (container, initialContext) => {
  const host = initialContext.host;
  let context = initialContext;
  let disposed = false;
  let connected = false;
  let generation = 0;
  let taskLoad: Promise<void> | undefined;
  let questionLoad: Promise<void> | undefined;
  let tasksDirty = false;
  let questionsDirty = false;
  let heading: HTMLHeadingElement | undefined;
  const [tasks, setTasks] = createSignal<TaskRow[]>();
  const [questions, setQuestions] = createSignal<QuestionListResult["questions"]>();
  const [taskError, setTaskError] = createSignal("");
  const [questionError, setQuestionError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [saving, setSaving] = createSignal(new Set<string>());
  const [canWrite, setCanWrite] = createSignal(false);

  async function loadTasks(owner: number) {
    const rows = new Map<string, TaskRow>();
    let offset = 0;
    while (true) {
      const result = await host.request<{
        sessions: SessionRow[];
        nextOffset?: number | null;
      }>("sessions.list", {
        taskOnly: true,
        includeGlobal: true,
        excludeCron: true,
        excludeSubagents: true,
        excludeSystem: true,
        limit: 100,
        offset,
      });
      if (owner !== generation) {
        return;
      }
      for (const row of result.sessions) {
        if (row.task) {
          rows.set(JSON.stringify([row.agentId, row.key]), { ...row, task: row.task });
        }
      }
      if (result.nextOffset == null || result.nextOffset <= offset) {
        break;
      }
      offset = result.nextOffset;
    }
    if (owner === generation) {
      setTasks([...rows.values()].toSorted((a, b) => b.task.updatedAt - a.task.updatedAt));
      setTaskError("");
    }
  }

  function refreshTasks() {
    if (!connected) {
      return;
    }
    if (taskLoad) {
      tasksDirty = true;
      return;
    }
    const owner = generation;
    taskLoad = loadTasks(owner)
      .catch((error: unknown) => {
        if (owner === generation) {
          setTaskError(formatUiError(error));
        }
      })
      .finally(() => {
        if (owner === generation) {
          taskLoad = undefined;
          if (tasksDirty) {
            tasksDirty = false;
            refreshTasks();
          }
        }
      });
  }

  function refreshQuestions() {
    if (!connected) {
      return;
    }
    if (questionLoad) {
      questionsDirty = true;
      return;
    }
    const owner = generation;
    questionLoad = host
      .request<QuestionListResult>("question.list", {})
      .then(({ questions: pending }) => {
        if (owner === generation) {
          setQuestions(pending);
          setQuestionError("");
        }
      })
      .catch((error: unknown) => {
        if (owner === generation) {
          setQuestionError(formatUiError(error));
        }
      })
      .finally(() => {
        if (owner === generation) {
          questionLoad = undefined;
          if (questionsDirty) {
            questionsDirty = false;
            refreshQuestions();
          }
        }
      });
  }

  function sync() {
    const next =
      !disposed && !context.signal.aborted && context.presented && host.connection.connected;
    setCanWrite(host.connection.canWrite);
    if (next === connected) {
      return;
    }
    connected = next;
    generation++;
    taskLoad = questionLoad = undefined;
    tasksDirty = questionsDirty = false;
    setTasks(undefined);
    setQuestions(undefined);
    setTaskError("");
    setQuestionError("");
    setActionError("");
    setSaving(new Set<string>());
    refreshTasks();
    refreshQuestions();
  }

  const taskKey = (row: TaskRow) => JSON.stringify([row.agentId, row.key]);
  const sessionTarget = (row: TaskRow) => ({ sessionKey: row.key, agentId: row.agentId });

  async function markSeen(row: TaskRow) {
    if (!connected || !canWrite() || !row.sessionId || saving().has(taskKey(row))) {
      return;
    }
    const key = taskKey(row);
    const owner = generation;
    setSaving((keys) => new Set([...keys, key]));
    setActionError("");
    try {
      await host.request("progressCard.put", {
        ...sessionTarget(row),
        seenTask: { sessionId: row.sessionId, revision: row.task.revision },
      });
      if (owner === generation) {
        setTasks((rows) =>
          rows?.filter(
            (candidate) =>
              taskKey(candidate) !== key || candidate.task.revision !== row.task.revision,
          ),
        );
        refreshTasks();
      }
    } catch (error) {
      if (owner === generation) {
        setActionError(formatUiError(error));
        refreshTasks();
      }
    } finally {
      if (owner === generation) {
        setSaving((keys) => new Set([...keys].filter((item) => item !== key)));
      }
    }
  }

  const groupRows = createMemo(() =>
    GROUPS.map(({ state, title }) => ({
      title,
      state,
      rows: tasks()?.filter((row) => row.task.state === state) ?? [],
    })),
  );

  const stop = [
    host.subscribe(sync),
    host.onEvent("sessions.changed", refreshTasks),
    host.onEvent("question.requested", refreshQuestions),
    host.onEvent("question.resolved", refreshQuestions),
  ];
  const unmount = render(
    () => (
      <section class="workboard-tasks">
        <header class="workboard-tasks-header">
          <h1 tabindex="-1" ref={(element) => (heading = element)}>
            {t("workboard.tasks.title")}
          </h1>
          <button
            class="workboard-tasks-button"
            type="button"
            onClick={() => {
              refreshTasks();
              refreshQuestions();
            }}
          >
            {t("common.refresh")}
          </button>
        </header>
        <Show when={taskError() || actionError()}>
          <p role="alert">{taskError() || actionError()}</p>
        </Show>
        <div class="workboard-tasks-groups">
          <For each={groupRows()}>
            {(group) => (
              <section class="workboard-tasks-group">
                <h2>{t(`workboard.tasks.${group.title}`)}</h2>
                <Show when={group.state === "waiting" && questionError()}>
                  <p role="alert">{questionError()}</p>
                </Show>
                <ul>
                  <Show when={group.state === "waiting"}>
                    <For each={questions() ?? []}>
                      {(record) => (
                        <li class="workboard-tasks-row">
                          <a href={`${host.basePath}/ask/${encodeURIComponent(record.id)}`}>
                            {host.redact(
                              record.questions[0]?.question ?? t("workboard.tasks.question"),
                            )}
                          </a>
                        </li>
                      )}
                    </For>
                  </Show>
                  <For each={group.rows}>
                    {(row) => (
                      <li class="workboard-tasks-row">
                        <button
                          class="workboard-tasks-session"
                          type="button"
                          onClick={() => host.sessions.open(sessionTarget(row))}
                        >
                          {host.redact(
                            row.label ||
                              row.displayName ||
                              row.derivedTitle ||
                              t("workboard.tasks.openSession"),
                          )}
                        </button>
                        <p>{host.redact(row.task.line)}</p>
                        <Show when={row.task.inferred}>
                          <small>{t("workboard.tasks.inferred")}</small>
                        </Show>
                        <Show when={group.state === "done" && canWrite() && row.sessionId}>
                          <button
                            class="workboard-tasks-button"
                            type="button"
                            disabled={saving().has(taskKey(row))}
                            onClick={() => void markSeen(row)}
                          >
                            {t("workboard.tasks.markSeen")}
                          </button>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
                <Show
                  when={
                    tasks() &&
                    !group.rows.length &&
                    (group.state !== "waiting" || questions()?.length === 0)
                  }
                >
                  <p class="workboard-tasks-empty">{t("workboard.tasks.empty")}</p>
                </Show>
              </section>
            )}
          </For>
        </div>
        <Show when={!tasks() && !taskError()}>
          <p role="status">{t("workboard.widget.loading")}</p>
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
