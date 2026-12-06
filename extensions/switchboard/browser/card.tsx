/** @jsxImportSource @solidjs/web */
import { Portal } from "@solidjs/web";
import type { ControlUiDialogProps, ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type {
  SwitchboardCard,
  SwitchboardConversation,
  SwitchboardEvent,
} from "../src/contract.js";
import {
  CardEvidence,
  Clamp,
  Prose,
  Section,
  sessionLinks,
  shortId,
  type SessionLinks,
} from "./evidence.js";
import { dockCard, Questions, repliesAnswerQuestion, type Answers } from "./questions.js";

export type SessionRow = ControlUiHost["sessions"]["rows"][number];

export const workerRunning = (card: SwitchboardCard, sessions: readonly SessionRow[]) =>
  card.workers?.some((entry) => sessions.find((row) => row.key === entry.sessionKey)?.hasActiveRun);

export function webUrl(value?: string): string | undefined {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

function SessionLink(props: {
  host: ControlUiHost;
  links: SessionLinks;
  sessionKey: string;
  sessions: readonly SessionRow[];
  index: number;
}) {
  const session = () => props.sessions.find((row) => row.key === props.sessionKey);
  return (
    <a
      title={props.host.redact(props.sessionKey)}
      href={props.links.href(props.sessionKey)}
      onClick={(event) => props.links.open(event, props.sessionKey)}
    >
      {props.host.redact(
        session()?.displayName || session()?.label || `Session ${props.index + 1}`,
      )}
    </a>
  );
}

function activityLabel(event: SwitchboardEvent): string {
  if (event.kind === "placed" && event.column) {
    return event.fromColumn
      ? `Orchestrator moved the card from ${event.fromColumn} to ${event.column}`
      : `Orchestrator placed the card in ${event.column}`;
  }
  if (event.kind === "moved") {
    if (event.fromStatus && event.toStatus) {
      return `Worker queue changed from ${event.fromStatus} to ${event.toStatus}`;
    }
    return event.toStatus ? `Worker queue changed to ${event.toStatus}` : "Worker queue updated";
  }
  const name = event.kind.replaceAll("_", " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

type CardProps = {
  host: ControlUiHost;
  card: SwitchboardCard;
  sessions: readonly SessionRow[];
  writable: boolean;
  orchestrator?: SwitchboardConversation;
  answers: Answers;
  opener?: HTMLElement;
  close: () => void;
};

function When(props: { at: number; locale: string }) {
  const label = () => {
    const minutes = Math.round((props.at - Date.now()) / 60_000);
    const format = new Intl.RelativeTimeFormat(props.locale, { numeric: "auto" });
    if (Math.abs(minutes) < 60) {
      return minutes > -1 ? "just now" : format.format(minutes, "minute");
    }
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) {
      return format.format(hours, "hour");
    }
    const days = Math.round(hours / 24);
    return Math.abs(days) < 7
      ? format.format(days, "day")
      : new Date(props.at).toLocaleDateString(props.locale, { dateStyle: "medium" });
  };
  return (
    <Show when={Number.isFinite(props.at)}>
      <time
        datetime={new Date(props.at).toISOString()}
        title={new Date(props.at).toLocaleString(props.locale, {
          dateStyle: "medium",
          timeStyle: "short",
        })}
      >
        {label()}
      </time>
    </Show>
  );
}

const toolFailure = /^\s*`?(\w+)\([^)]*\)`?\s+failed:?\s*/;

function UpdateText(props: { text: string; lines: number; sessions: SessionLinks }) {
  const failure = () => {
    const match = toolFailure.exec(props.text);
    const tool = match?.[1]?.replaceAll("_", " ");
    return match && tool
      ? {
          label: tool.charAt(0).toUpperCase() + tool.slice(1),
          rest: props.text.slice(match[0].length),
        }
      : undefined;
  };
  return (
    <Show
      when={failure()}
      fallback={
        <Clamp lines={props.lines}>
          <p>
            <Prose text={props.text} sessions={props.sessions} />
          </p>
        </Clamp>
      }
    >
      {(found) => (
        <div class="switchboard-failure">
          <p>
            <span class="switchboard-check-status" data-check="failed">
              Failed
            </span>{" "}
            {found().label}
          </p>
          <details>
            <summary class="switchboard-show-more">Show details</summary>
            <p>
              <Prose text={found().rest} sessions={props.sessions} />
            </p>
          </details>
        </div>
      )}
    </Show>
  );
}

function AskIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none">
      <path
        d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5z"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linejoin="round"
      />
      <path
        d="M8.5 7.5h7M8.5 10.5h7M8.5 13h4"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
      />
    </svg>
  );
}

function CardDetail(
  props: CardProps & {
    phone: boolean;
    grip?: Record<string, (event: PointerEvent) => void>;
  },
) {
  const text = (value: string) => props.host.redact(value);
  const [busy, setBusy] = createSignal(false);
  const [sent, setSent] = createSignal<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = createSignal("");
  const [allUpdates, setAllUpdates] = createSignal(false);
  async function reply(id: string, message: string, by: SwitchboardConversation) {
    if (!props.writable || busy() || sent().has(id)) {
      return;
    }
    setBusy(true);
    setFailure("");
    const href = props.host.navigation.pageHref({
      id: "switchboard",
      params: { cardId: props.card.id },
    });
    try {
      await props.host.request("chat.send", {
        ...by,
        message: `About "${props.card.title}" ([Switchboard card](${href})):\n${message}`,
        idempotencyKey: `switchboard:${props.card.id}:${id}`,
      });
      setSent((previous) => new Set([...previous, id]));
    } catch (cause) {
      setFailure(
        props.host.redact(cause instanceof Error ? cause.message : "Couldn’t send your reply."),
      );
    } finally {
      setBusy(false);
    }
  }
  async function removeCard() {
    setBusy(true);
    setFailure("");
    try {
      await props.host.request("switchboard.cards.archive", { cardId: props.card.id });
      props.close();
    } catch {
      setFailure("Couldn’t remove this card. Try again.");
    } finally {
      setBusy(false);
    }
  }
  const report = () => props.card.report;
  const linked = sessionLinks(
    props.host,
    () => props.card,
    () => props.sessions,
    () => props.orchestrator?.agentId,
  );
  function openComposer() {
    if (!props.orchestrator) {
      return;
    }
    dockCard(props.host, props.orchestrator, props.card, props.answers);
    if (props.phone) {
      props.close();
    }
  }
  const actions = () =>
    (report()?.actions ?? []).filter(
      (action) => !("reply" in action && repliesAnswerQuestion(props.card)),
    );
  const nextUrl = () => {
    const next = report()?.next;
    return next?.kind === "try" ? webUrl(next.url) : undefined;
  };
  const updates = createMemo(() => props.card.comments?.toReversed() ?? []);
  const lead = createMemo(() => {
    const line = report()?.line;
    if (line) {
      return { body: line, at: props.card.updatedAt };
    }
    const latest = updates()[0];
    return latest && { body: latest.body, at: latest.updatedAt ?? latest.createdAt };
  });
  const running = () => !report()?.line && workerRunning(props.card, props.sessions);
  const olderUpdates = () => (report()?.line ? updates() : updates().slice(1));
  const shownUpdates = () => (allUpdates() ? olderUpdates() : olderUpdates().slice(0, 3));
  const links = createMemo(() => {
    const result = new Map<string, string>();
    if (webUrl(props.card.sourceUrl)) {
      result.set(props.card.sourceUrl!, props.card.sourceUrl!);
    }
    for (const link of props.card.links ?? []) {
      const href =
        webUrl(link.url) ??
        (link.targetCardId
          ? props.host.navigation.pageHref({
              id: "switchboard",
              params: { cardId: link.targetCardId },
            })
          : undefined);
      if (href) {
        result.set(href, link.title || (link.targetCardId ? "Related card" : href));
      }
    }
    return [...result];
  });
  const worker = (sessionKey: string) =>
    props.card.workers?.find((entry) => entry.sessionKey === sessionKey);
  const askLabel = "Ask the orchestrator about this card. The whole card goes with your message.";
  return (
    <article class="switchboard-detail" id="switchboard-card-detail">
      <header class="switchboard-detail-header" {...(props.grip ?? {})}>
        <div class="switchboard-detail-title">
          <p class="switchboard-detail-status">
            <span class="switchboard-placement" data-placement={props.card.column}>
              {props.card.column}
            </span>
            <span>
              Updated <When at={props.card.updatedAt} locale={props.host.locale} />
            </span>
          </p>
          <h2 tabindex="-1" autofocus>
            {text(props.card.title)}
          </h2>
        </div>
        <div class="switchboard-detail-tools">
          <Show when={props.writable}>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              disabled={busy()}
              onClick={() => void removeCard()}
            >
              Remove from board
            </button>
          </Show>
          <Show when={props.orchestrator && props.host.dock}>
            <button
              class="btn btn--icon btn--ghost switchboard-ask"
              type="button"
              aria-label={askLabel}
              data-tip={askLabel}
              onClick={openComposer}
            >
              <AskIcon />
            </button>
          </Show>
          <button
            class="btn btn--icon btn--ghost switchboard-close"
            aria-label="Close card"
            title="Close"
            type="button"
            onClick={() => {
              props.close();
              props.opener?.focus();
            }}
          >
            ×
          </button>
        </div>
      </header>
      <div class="switchboard-detail-body">
        <div class="switchboard-detail-main">
          <div class="switchboard-summary">
            <Show when={failure()}>
              {(message) => (
                <p class="switchboard-error" role="alert">
                  {message()}
                </p>
              )}
            </Show>
            <Show when={running()}>
              <p class="switchboard-muted">Worker running</p>
            </Show>
            <Show when={lead()}>
              {(latest) => (
                <div class="switchboard-lead">
                  <UpdateText text={text(latest().body)} lines={6} sessions={linked} />
                  <When at={latest().at} locale={props.host.locale} />
                </div>
              )}
            </Show>
            <Show when={report()?.asks?.length}>
              <Questions
                host={props.host}
                card={props.card}
                answers={props.answers}
                writable={props.writable}
                onSomethingElse={props.orchestrator && props.host.dock ? openComposer : undefined}
                onAnswered={(open) => {
                  if (!open) {
                    props.close();
                  }
                }}
              />
            </Show>
            <Show when={actions().length || nextUrl() || report()?.next?.kind === "merge_branch"}>
              <div class="switchboard-next">
                <div class="switchboard-choices">
                  <For each={actions()} keyed={(item) => item.id}>
                    {(item) => {
                      const offered = () => {
                        const action = item();
                        return "reply" in action ? action : undefined;
                      };
                      const url = () => {
                        const action = item();
                        return "url" in action ? webUrl(action.url) : undefined;
                      };
                      return (
                        <Show
                          when={offered()}
                          fallback={
                            <Show when={url()}>
                              {(href) => (
                                <a
                                  class="btn btn--sm"
                                  href={href()}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {text(item().label)}
                                </a>
                              )}
                            </Show>
                          }
                        >
                          {(choice) => (
                            <Show
                              when={props.writable}
                              fallback={<span class="btn btn--sm">{text(choice().label)}</span>}
                            >
                              <button
                                type="button"
                                class="btn btn--sm"
                                title={text(choice().reply)}
                                disabled={busy() || sent().has(choice().id)}
                                onClick={() =>
                                  void reply(
                                    choice().id,
                                    choice().reply,
                                    choice().by ?? report()!.by,
                                  )
                                }
                              >
                                {text(choice().label)}
                              </button>
                            </Show>
                          )}
                        </Show>
                      );
                    }}
                  </For>
                  <Show when={nextUrl()}>
                    {(href) => (
                      <a class="btn btn--sm" href={href()} target="_blank" rel="noreferrer">
                        Try it
                      </a>
                    )}
                  </Show>
                </div>
                <Show when={report()?.next?.kind === "merge_branch"}>
                  <p>Review the branch with your orchestrator.</p>
                </Show>
                <Show when={sent().size}>
                  <p role="status">Reply sent.</p>
                </Show>
              </div>
            </Show>
          </div>
          <Show when={props.card.notes}>
            {(notes) => (
              <Section title="What was asked">
                <Clamp lines={4}>
                  <p>
                    <Prose text={text(notes())} sessions={linked} />
                  </p>
                </Clamp>
              </Section>
            )}
          </Show>
          <Show when={olderUpdates().length}>
            <Section
              title={report()?.line ? "Updates" : "Earlier updates"}
              count={olderUpdates().length}
            >
              <ol class="switchboard-updates">
                <For each={shownUpdates()} keyed={(entry) => entry.id}>
                  {(entry) => (
                    <li>
                      <When
                        at={entry().updatedAt ?? entry().createdAt}
                        locale={props.host.locale}
                      />
                      <UpdateText text={text(entry().body)} lines={3} sessions={linked} />
                    </li>
                  )}
                </For>
              </ol>
              <Show when={olderUpdates().length > 3}>
                <button
                  type="button"
                  class="switchboard-show-more"
                  onClick={() => setAllUpdates(!allUpdates())}
                >
                  {allUpdates() ? "Show fewer" : `Show all ${olderUpdates().length} updates`}
                </button>
              </Show>
            </Section>
          </Show>
          <CardEvidence card={props.card} host={props.host} sessions={linked} />
          <Show when={props.card.events?.length}>
            <details class="switchboard-section switchboard-activity">
              <summary>
                <h3>
                  Activity<span>{props.card.events!.length}</span>
                </h3>
              </summary>
              <ol>
                <For each={props.card.events?.toReversed() ?? []} keyed={(entry) => entry.id}>
                  {(entry) => (
                    <li>
                      <span>{text(activityLabel(entry()))}</span>
                      <When at={entry().at} locale={props.host.locale} />
                    </li>
                  )}
                </For>
              </ol>
            </details>
          </Show>
        </div>
        <aside class="switchboard-detail-side">
          <Show
            when={
              (props.card.priority && props.card.priority !== "normal") || props.card.labels?.length
            }
          >
            <Section title="Details">
              <dl class="switchboard-properties">
                <Show when={props.card.priority && props.card.priority !== "normal"}>
                  <dt>Priority</dt>
                  <dd class="switchboard-capitalize">{props.card.priority}</dd>
                </Show>
                <Show when={props.card.labels?.length}>
                  <dt>Labels</dt>
                  <dd class="switchboard-tags">
                    <For each={props.card.labels ?? []}>
                      {(label) => <span>{text(label)}</span>}
                    </For>
                  </dd>
                </Show>
              </dl>
            </Section>
          </Show>
          <Show when={props.card.sessionKeys.length}>
            <Section title="Linked sessions" count={props.card.sessionKeys.length}>
              <ul class="switchboard-rows">
                <For each={props.card.sessionKeys} keyed={(key) => key}>
                  {(key, index) => (
                    <li>
                      <SessionLink
                        links={linked}
                        host={props.host}
                        sessionKey={key()}
                        sessions={props.sessions}
                        index={index()}
                      />
                      <Show when={worker(key())?.worktree?.branch}>
                        {(branch) => (
                          <code class="switchboard-id" title={text(branch())}>
                            {text(branch())}
                          </code>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={props.writable}>
                <p class="switchboard-muted">
                  Linked sessions stay available and work continues if you remove this card.
                </p>
              </Show>
            </Section>
          </Show>
          <Show when={links().length || props.card.artifacts?.length}>
            <Section title="Where the work is">
              <ul class="switchboard-rows">
                <For each={links()} keyed={(link) => link[0]}>
                  {(link) => (
                    <li>
                      <a href={link()[0]} target="_blank" rel="noreferrer">
                        {text(link()[1])}
                      </a>
                    </li>
                  )}
                </For>
                <For each={props.card.artifacts ?? []} keyed={(entry) => entry.id}>
                  {(entry) => (
                    <li>
                      <Show
                        when={webUrl(entry().url)}
                        fallback={<span>{text(entry().label || entry().path || "Artifact")}</span>}
                      >
                        {(href) => (
                          <a href={href()} target="_blank" rel="noreferrer">
                            {text(entry().label || href())}
                          </a>
                        )}
                      </Show>
                      <Show when={entry().label && entry().path}>
                        {(path) => (
                          <code class="switchboard-id" title={text(path())}>
                            {shortId(text(path()))}
                          </code>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Section>
          </Show>
        </aside>
      </div>
    </article>
  );
}

export function CardPane(props: CardProps) {
  let panel: HTMLDivElement | undefined;
  onSettled(() => panel?.querySelector<HTMLElement>("[autofocus]")?.focus({ preventScroll: true }));
  return (
    <div
      class="switchboard-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          props.close();
        }
      }}
    >
      <div
        class="switchboard-pane"
        role="dialog"
        aria-label={props.host.redact(props.card.title)}
        ref={(node) => {
          panel = node;
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.isComposing) {
            props.close();
            props.opener?.focus();
          }
        }}
      >
        <CardDetail {...props} phone={false} />
      </div>
    </div>
  );
}

export function CardSheet(props: CardProps) {
  const content = document.createElement("div");
  let frame: HTMLElement | undefined;
  let dialog: ReturnType<ControlUiHost["components"]["mountDialog"]> | undefined;
  createEffect(
    (): ControlUiDialogProps => ({
      label: props.host.redact(props.card.title),
      content,
      className: "switchboard-sheet",
      style: "--openclaw-modal-backdrop-filter: none;",
      returnFocusTarget: props.opener,
      onCancel: props.close,
    }),
    (value) => {
      if (!frame) {
        return;
      }
      if (dialog) {
        dialog.update(value);
      } else {
        dialog = props.host.components.mountDialog(frame, value);
      }
    },
  );
  onCleanup(() => dialog?.dispose());
  let drag: { pointer: number; y: number; at: number } | undefined;
  const sheet = () => content.closest("dialog");
  const pull = (offset: number, settle = false) => {
    const surface = sheet();
    if (surface) {
      surface.style.transition = settle ? "translate 240ms ease-out" : "none";
      surface.style.translate = offset ? `0 ${offset}px` : "";
    }
  };
  function release(event: PointerEvent) {
    if (drag?.pointer !== event.pointerId) {
      return;
    }
    const offset = Math.max(0, event.clientY - drag.y);
    const flick = offset / Math.max(1, event.timeStamp - drag.at) > 0.5;
    const height = sheet()?.getBoundingClientRect().height ?? Infinity;
    drag = undefined;
    if (event.type === "pointerup" && (offset > height / 4 || (offset > 24 && flick))) {
      pull(height, true);
      setTimeout(props.close, 200);
    } else {
      pull(0, true);
    }
  }
  return (
    <>
      <Portal mount={content}>
        <CardDetail
          {...props}
          phone
          grip={{
            onPointerDown: (event) => {
              if ((event.target as Element).closest("button")) {
                return;
              }
              drag = { pointer: event.pointerId, y: event.clientY, at: event.timeStamp };
              (event.currentTarget as Element).setPointerCapture(event.pointerId);
            },
            onPointerMove: (event) => {
              if (drag?.pointer === event.pointerId) {
                pull(Math.max(0, event.clientY - drag.y));
              }
            },
            onPointerUp: release,
            onPointerCancel: release,
          }}
        />
      </Portal>
      <div
        style={{ display: "contents" }}
        ref={(node) => {
          frame = node;
        }}
      />
    </>
  );
}
