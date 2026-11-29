/** @jsxImportSource @solidjs/web */
import type { QuestionListResult, SessionRow } from "@openclaw/gateway-protocol";
import { workboardCardPullRequestUrls } from "@openclaw/workboard-contract";
import type {
  WorkboardAskKind,
  WorkboardCard,
  WorkboardPullRequest,
} from "@openclaw/workboard-contract";
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { WORKBOARD_CHANGED_EVENT } from "../../lib/workboard/types.ts";
import { createProofViews, pullName, type PullResult } from "./proof-view.tsx";
import { createSessionEntry } from "./session-entry.tsx";
import {
  buildSwitchboard,
  cardProof,
  cardStatusLine,
  type SwitchboardColumn,
  type SwitchboardEntry,
  type SwitchboardTaskRow,
} from "./switchboard-model.ts";

const COLUMNS = ["needs", "progress", "done"] as const;
const SAME_CARD = "This is not a new request: keep it on that card.";
export const createTasksPage: ControlUiView = (container, initialContext) => {
  const host = initialContext.host;
  let context = initialContext;
  let disposed = false;
  let connected = false;
  let generation = 0;
  let heading: HTMLHeadingElement | undefined;
  let dialog: HTMLDialogElement | undefined;
  const loading = new Set<string>();
  const dirty = new Set<string>();
  /** Card version each pull request read belongs to. */
  const pullReads = new Map<string, number>();
  const drafts = new Map<string, string>();
  const requestedFiles = new Set<string>();
  const [cards, setCards] = createSignal<WorkboardCard[]>();
  const [sessions, setSessions] = createSignal<SwitchboardTaskRow[]>();
  const [questions, setQuestions] = createSignal<QuestionListResult["questions"]>();
  const [pulls, setPulls] = createSignal<Record<string, PullResult[]>>({});
  const [files, setFiles] = createSignal<Record<string, string>>({});
  const [enlarged, setEnlarged] = createSignal<{ src: string; caption: string }>();
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set());
  const [access, setAccess] = createSignal({ write: false, admin: false });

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

  async function readPulls(card: WorkboardCard, owner: number, delay = 5000) {
    pullReads.set(card.id, card.updatedAt);
    const result = await host
      .request<{ pullRequests: PullResult[] }>("workboard.cards.pullRequests", { id: card.id })
      .catch((error: unknown) => ({
        pullRequests: workboardCardPullRequestUrls(card).map((url) => ({
          url,
          error: formatUiError(error),
        })),
      }));
    if (owner === generation) {
      setPulls((current) => ({ ...current, [card.id]: result.pullRequests }));
      // GitHub works out mergeability only after the first question, so ask once more.
      const checking = result.pullRequests.some(
        (pull) => "blocker" in pull && pull.blocker === "checking",
      );
      if (checking && delay <= 20_000) {
        setTimeout(() => {
          if (owner === generation) {
            void readPulls(card, owner, delay * 2);
          }
        }, delay);
      }
    }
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
      for (const card of loaded) {
        if (
          !card.metadata?.archivedAt &&
          workboardCardPullRequestUrls(card).length &&
          pullReads.get(card.id) !== card.updatedAt &&
          access().write
        ) {
          void readPulls(card, owner);
        }
      }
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
    pullReads.clear();
    refreshCards();
    refreshSessions();
    refreshQuestions();
  }

  function sync() {
    const next =
      !disposed && !context.signal.aborted && context.presented && host.connection.connected;
    setAccess({ write: host.connection.canWrite, admin: host.connection.canAdmin });
    if (next === connected) {
      return;
    }
    connected = next;
    generation++;
    loading.clear();
    dirty.clear();
    requestedFiles.clear();
    setCards(undefined);
    setSessions(undefined);
    setQuestions(undefined);
    setPulls({});
    setFiles({});
    setErrors({});
    setNotice("");
    setBusy(new Set<string>());
    // Access is applied with the next flush; loads read it after their first response.
    queueMicrotask(refreshAll);
  }

  function loadFile(attachmentId: string, mimeType: string) {
    if (requestedFiles.has(attachmentId)) {
      return;
    }
    requestedFiles.add(attachmentId);
    const owner = generation;
    void host
      .request<{ contentBase64: string }>("workboard.cards.attachments.get", { id: attachmentId })
      .then(({ contentBase64 }) => {
        if (owner === generation) {
          const value =
            mimeType === "text/plain"
              ? new TextDecoder().decode(
                  Uint8Array.from(atob(contentBase64), (char) => char.charCodeAt(0)),
                )
              : `data:${mimeType};base64,${contentBase64}`;
          setFiles((current) => ({ ...current, [attachmentId]: value }));
        }
      })
      .catch((error: unknown) => {
        requestedFiles.delete(attachmentId);
        if (owner === generation) {
          setNotice(formatUiError(error));
        }
      });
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

  const title = (card: WorkboardCard) => host.redact(card.title);

  const sendToOrchestrator = async (card: WorkboardCard, message: string, sendId: string) => {
    const by = card.metadata!.automation!.report!.by;
    await host.request("chat.send", {
      sessionKey: by.sessionKey,
      agentId: by.agentId,
      message,
      idempotencyKey: sendId,
    });
  };

  const answer = (
    key: string,
    card: WorkboardCard,
    askId: string,
    ask: string,
    reply: string,
    accepted: boolean,
  ) =>
    act(key, t("workboard.tasks.answerSent"), async () => {
      await sendToOrchestrator(
        card,
        `About "${card.title}": ${ask}\nMy answer: ${reply}${accepted ? `\n${SAME_CARD}` : ""}`,
        `switchboard:${askId}:${reply}`,
      );
      await host.request("workboard.cards.answered", {
        id: card.id,
        askId,
        answer: reply,
        accepted,
      });
      drafts.delete(askId);
    });

  const finishPull = async (
    card: WorkboardCard,
    pull: WorkboardPullRequest,
    action: "land" | "close",
    askId?: string,
  ) => {
    try {
      const result = await host.request<{ outcome: "merged" | "closed" | "queued" }>(
        "workboard.cards.finish",
        { id: card.id, url: pull.url, action, head: pull.head, ...(askId ? { askId } : {}) },
      );
      return result.outcome;
    } finally {
      // A refusal usually means the pull request moved on, so it is read again either way.
      pullReads.delete(card.id);
    }
  };

  const land = (
    key: string,
    card: WorkboardCard,
    pull: WorkboardPullRequest,
    ask?: { id: string; text: string },
  ) =>
    act(key, t("workboard.tasks.landed", { name: pullName(pull.url) }), async () => {
      if ((await finishPull(card, pull, "land", ask?.id)) === "queued") {
        throw new Error(t("workboard.tasks.queued"));
      }
      // Landing also answers the merge decision, so the orchestrator hears of it.
      if (ask) {
        await sendToOrchestrator(
          card,
          `About "${card.title}": ${ask.text}\nMy answer: I merged ${pull.url}.`,
          `switchboard:${ask.id}:landed`,
        );
      }
    });

  const close = (key: string, card: WorkboardCard, open: WorkboardPullRequest[]) =>
    act(key, t("workboard.tasks.closed", { name: card.title }), async () => {
      for (const pull of open) {
        await finishPull(card, pull, "close");
      }
      if (!open.length) {
        await host.request("workboard.cards.archive", { id: card.id, archived: true });
      }
    });

  const openSession = (sessionKey: string, agentId?: string) =>
    host.sessions.open({ sessionKey, ...(agentId ? { agentId } : {}) });

  const board = createMemo(() =>
    buildSwitchboard(cards() ?? [], sessions() ?? [], questions() ?? []),
  );
  const ready = () => cards() !== undefined && sessions() !== undefined;
  const chat = createMemo(
    () =>
      (cards() ?? [])
        .filter((card) => card.metadata?.automation?.report)
        .toSorted((left, right) => right.updatedAt - left.updatedAt)[0]?.metadata?.automation
        ?.report?.by,
  );

  const { Proof, PullRow } = createProofViews({
    redact: (text) => host.redact(text),
    files,
    loadFile,
    enlarge(image) {
      setEnlarged(image);
      dialog?.showModal();
    },
  });

  const CardEntry = (props: {
    entry: Extract<SwitchboardEntry, { kind: "card" }>;
    column: SwitchboardColumn;
  }) => {
    const card = () => props.entry.card;
    const key = () => props.entry.key;
    const report = () => card().metadata?.automation?.report;
    const disabled = () => busy().has(key());
    const results = () => pulls()[card().id] ?? [];
    const prs = () => workboardCardPullRequestUrls(card());
    const openPulls = () =>
      results().flatMap((result) =>
        !("error" in result) && result.state === "open" ? [result] : [],
      );
    const landable = () => openPulls().filter((pull) => !pull.blocker);
    const allPullsKnown = () =>
      prs().every((url) => results().some((result) => result.url === url && !("error" in result)));
    const reading = () => access().write && prs().length > 0 && !pulls()[card().id];
    const worker = () => card().sessionKey ?? card().execution?.sessionKey;
    const finished = () => card().status === "done" || card().status === "review";
    const hasProof = () => {
      const proof = cardProof(card());
      return proof.images.length + proof.checks.length + proof.files.length + prs().length > 0;
    };
    const LandButtons = (buttons: { ask?: { id: string; text: string } }) => (
      <For each={landable()} keyed={(pull) => pull.url}>
        {(pull) => (
          <button
            type="button"
            class="switchboard-button switchboard-button--primary"
            disabled={disabled()}
            onClick={() => void land(key(), card(), pull(), buttons.ask)}
          >
            {landable().length > 1
              ? t("workboard.tasks.landNamed", { name: pullName(pull().url) })
              : t("workboard.tasks.land")}
          </button>
        )}
      </For>
    );
    const Ask = (ask: { id: string; kind: WorkboardAskKind; text: string }) => {
      const send = (reply: string, accepted = true) =>
        void answer(key(), card(), ask.id, ask.text, reply, accepted);
      const landsHere = () => ask.kind === "merge" && access().admin && landable().length > 0;
      return (
        <div class="switchboard-ask">
          <p>{host.redact(ask.text)}</p>
          <Show when={access().write}>
            <Show
              when={ask.kind !== "question"}
              fallback={
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    const reply = drafts.get(ask.id)?.trim();
                    if (reply) {
                      send(reply);
                    }
                  }}
                >
                  <input
                    type="text"
                    aria-label={ask.text}
                    placeholder={t("workboard.tasks.answerPlaceholder")}
                    value={drafts.get(ask.id) ?? ""}
                    onInput={(event) => drafts.set(ask.id, event.currentTarget.value)}
                  />
                  <button
                    type="submit"
                    class="switchboard-button switchboard-button--primary"
                    disabled={disabled()}
                  >
                    {t("workboard.tasks.send")}
                  </button>
                </form>
              }
            >
              <div class="switchboard-actions">
                <Show
                  when={landsHere()}
                  fallback={
                    <button
                      type="button"
                      class="switchboard-button switchboard-button--primary"
                      disabled={disabled() || (ask.kind === "merge" && reading())}
                      onClick={() => send(t(`workboard.tasks.yes_${ask.kind}`))}
                    >
                      {t(`workboard.tasks.yes_${ask.kind}`)}
                    </button>
                  }
                >
                  <LandButtons ask={ask} />
                </Show>
                <button
                  type="button"
                  class="switchboard-button"
                  disabled={disabled()}
                  onClick={() => send(t(`workboard.tasks.no_${ask.kind}`), false)}
                >
                  {t(`workboard.tasks.no_${ask.kind}`)}
                </button>
              </div>
            </Show>
          </Show>
        </div>
      );
    };
    const line = () => {
      const known = cardStatusLine(card());
      if (known || props.column !== "progress") {
        return known;
      }
      return t(
        card().status === "review" ? "workboard.tasks.beingChecked" : "workboard.tasks.beingDone",
      );
    };
    return (
      <li class="switchboard-item">
        <h3>{title(card())}</h3>
        <Show when={line()}>
          <p class="switchboard-line">{host.redact(line()!)}</p>
        </Show>
        <Show when={props.entry.stuck && !report()?.asks?.length}>
          <p class="switchboard-warning">{t("workboard.tasks.stuck")}</p>
        </Show>
        <For each={report()?.asks ?? []} keyed={(ask) => ask.id}>
          {(ask) => Ask(ask())}
        </For>
        <Proof card={card()} />
        <For each={results()} keyed={(result) => result.url}>
          {(result) => <PullRow result={result()} />}
        </For>
        <Show when={reading()}>
          <small>{t("workboard.tasks.readingPr")}</small>
        </Show>
        <Show when={props.column === "done" && !hasProof()}>
          <p class="switchboard-warning">{t("workboard.tasks.noProof")}</p>
        </Show>
        <Show when={errors()[key()]}>
          <p role="alert">{errors()[key()]}</p>
        </Show>
        <div class="switchboard-actions">
          <Show when={props.column === "done" && finished()}>
            <Show when={access().admin}>
              <LandButtons />
            </Show>
            <Show when={report()?.next?.kind === "try"}>
              <a
                class="switchboard-button switchboard-button--primary"
                href={(report()?.next as { url?: string } | undefined)?.url}
                target="_blank"
                rel="noreferrer"
              >
                {t("workboard.tasks.tryIt")}
              </a>
            </Show>
            <Show when={report()?.next?.kind === "merge_branch" && access().write}>
              <button
                type="button"
                class="switchboard-button switchboard-button--primary"
                disabled={disabled()}
                onClick={() =>
                  void act(key(), t("workboard.tasks.mergeAsked"), async () => {
                    await sendToOrchestrator(
                      card(),
                      `Merge the branch for "${card().title}". ${SAME_CARD}`,
                      `switchboard:merge:${card().id}`,
                    );
                    await host.request("workboard.cards.answered", {
                      id: card().id,
                      answer: t("workboard.tasks.mergeBranch"),
                    });
                  })
                }
              >
                {t("workboard.tasks.mergeBranch")}
              </button>
            </Show>
            <Show when={allPullsKnown() && (openPulls().length ? access().admin : access().write)}>
              <button
                type="button"
                class="switchboard-button"
                disabled={disabled() || reading()}
                onClick={() => void close(key(), card(), openPulls())}
              >
                {t(openPulls().length ? "workboard.tasks.closePr" : "workboard.tasks.close")}
              </button>
            </Show>
          </Show>
          <Show when={worker()}>
            <button
              type="button"
              class="switchboard-link"
              onClick={() => openSession(worker()!, card().agentId)}
            >
              {t("workboard.tasks.seeWork")}
            </button>
          </Show>
        </div>
      </li>
    );
  };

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
          <Show when={chat()}>
            <button
              class="switchboard-button"
              type="button"
              onClick={() => openSession(chat()!.sessionKey, chat()!.agentId)}
            >
              {t("workboard.tasks.openChat")}
            </button>
          </Show>
          <button class="switchboard-button" type="button" onClick={refreshAll}>
            {t("common.refresh")}
          </button>
        </header>
        <For each={["cards", "sessions", "questions"].filter((source) => errors()[source])}>
          {(source) => <p role="alert">{errors()[source]}</p>}
        </For>
        <Show when={ready()} fallback={<p role="status">{t("workboard.widget.loading")}</p>}>
          <div class="switchboard-columns">
            <For each={COLUMNS}>
              {(column) => (
                <section class={`switchboard-column switchboard-column--${column}`}>
                  <h2>
                    {t(`workboard.tasks.${column}`)}
                    <span class="switchboard-count">{board().columns[column].length}</span>
                  </h2>
                  <ul>
                    <For each={board().columns[column]} keyed={(entry) => entry.key}>
                      {(entry) => {
                        const value = entry();
                        if (value.kind === "card") {
                          return (
                            <CardEntry
                              entry={entry() as Extract<SwitchboardEntry, { kind: "card" }>}
                              column={column}
                            />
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
                  <Show when={!board().columns[column].length}>
                    <p class="switchboard-empty">{t(`workboard.tasks.empty_${column}`)}</p>
                  </Show>
                </section>
              )}
            </For>
          </div>
          <Show when={board().notStarted}>
            <p class="switchboard-footer">
              <a href={`${host.basePath}/workboard`}>
                {t("workboard.tasks.notStarted", { count: String(board().notStarted) })}
              </a>
            </p>
          </Show>
        </Show>
        <dialog
          class="switchboard-dialog"
          ref={(element: HTMLDialogElement) => (dialog = element)}
          onClick={() => dialog?.close()}
        >
          <Show when={enlarged()}>
            <img src={enlarged()!.src} alt={host.redact(enlarged()!.caption)} />
            <p>{host.redact(enlarged()!.caption)}</p>
          </Show>
        </dialog>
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
