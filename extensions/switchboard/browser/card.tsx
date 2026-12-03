/** @jsxImportSource @solidjs/web */
import { Portal } from "@solidjs/web";
import type { ControlUiDialogProps, ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type {
  SwitchboardCard,
  SwitchboardColumn,
  SwitchboardConversation,
  SwitchboardEvent,
} from "../src/contract.js";
import { CardEvidence } from "./evidence.js";
import { Questions, type Answers } from "./questions.js";

export type SessionRow = ControlUiHost["sessions"]["rows"][number];

export function Placement(props: { column: SwitchboardColumn }) {
  return (
    <span class="switchboard-placement" data-placement={props.column}>
      {props.column}
    </span>
  );
}

export function webUrl(value?: string): string | undefined {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

function SessionLink(props: {
  host: ControlUiHost;
  sessionKey: string;
  sessions: readonly SessionRow[];
  index: number;
}) {
  const session = () => props.sessions.find((row) => row.key === props.sessionKey);
  return (
    <a
      title={props.host.redact(props.sessionKey)}
      href={`${props.host.basePath}/chat?session=${encodeURIComponent(props.sessionKey)}`}
      onClick={(event) => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        const agentId = session()?.agentId;
        props.host.sessions.open({ sessionKey: props.sessionKey, ...(agentId ? { agentId } : {}) });
      }}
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

function CardDetail(
  props: CardProps & {
    phone: boolean;
    heading?: (node: HTMLHeadingElement) => void;
    grip?: Record<string, (event: PointerEvent) => void>;
  },
) {
  const title = () => props.host.redact(props.card.title);
  const text = (value: string) => props.host.redact(value);
  const [sending, setSending] = createSignal<string>();
  const [sent, setSent] = createSignal<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = createSignal("");
  async function reply(id: string, message: string, by: SwitchboardConversation) {
    if (!props.writable || sending() || sent().has(id)) {
      return;
    }
    setSending(id);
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
      setSending(undefined);
    }
  }
  const report = () => props.card.report;
  const ask = () => report()?.asks ?? [];
  function openComposer() {
    const { dock } = props.host;
    const target = props.orchestrator;
    if (!target || !dock) {
      return;
    }
    const open = ask().filter((item) => props.answers.sent()[item.id] === undefined);
    dock.openSession({
      ...target,
      label: title(),
      context: {
        page: "switchboard",
        title: props.card.title,
        detail: {
          cardId: props.card.id,
          ...(open.length && { excerpt: text(open.map((item) => item.text).join("\n")) }),
        },
      },
    });
    if (props.phone) {
      props.close();
    }
  }
  const actions = () => report()?.actions ?? [];
  const nextUrl = () => {
    const next = report()?.next;
    return next?.kind === "try" ? webUrl(next.url) : undefined;
  };
  const line = () => text(report()?.line || props.card.notes || "");
  const notes = () => (report()?.line && props.card.notes ? text(props.card.notes) : "");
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
  return (
    <article class="switchboard-detail" id="switchboard-card-detail">
      <header class="switchboard-detail-header" {...(props.grip ?? {})}>
        <h2 tabindex="-1" ref={(node) => props.heading?.(node)}>
          {title()}
        </h2>
        <button
          class="btn btn--icon"
          aria-label="Close card"
          type="button"
          onClick={() => {
            props.close();
            props.opener?.focus();
          }}
        >
          ×
        </button>
      </header>
      <div class="switchboard-detail-body">
        <Placement column={props.card.column} />
        <Show
          when={ask().length}
          fallback={
            <Show when={line()}>{(value) => <p class="switchboard-result">{value()}</p>}</Show>
          }
        >
          <Questions
            host={props.host}
            card={props.card}
            answers={props.answers}
            writable={props.writable}
          />
        </Show>
        <Show when={actions().length || nextUrl() || report()?.next?.kind === "merge_branch"}>
          <section class="switchboard-decision">
            <h3>What’s next</h3>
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
                            <a class="btn" href={href()} target="_blank" rel="noreferrer">
                              {text(item().label)}
                            </a>
                          )}
                        </Show>
                      }
                    >
                      {(choice) => (
                        <Show
                          when={props.writable}
                          fallback={<span class="switchboard-offer">{text(choice().label)}</span>}
                        >
                          <button
                            type="button"
                            class="btn"
                            title={text(choice().reply)}
                            disabled={Boolean(sending()) || sent().has(choice().id)}
                            onClick={() =>
                              void reply(choice().id, choice().reply, choice().by ?? report()!.by)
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
                  <a href={href()} target="_blank" rel="noreferrer">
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
            <Show when={failure()}>
              {(message) => (
                <p class="switchboard-error" role="alert">
                  {message()}
                </p>
              )}
            </Show>
          </section>
        </Show>
        <Show when={props.orchestrator && props.host.dock}>
          <button class="btn" type="button" onClick={openComposer}>
            Talk to orchestrator
          </button>
        </Show>
        <details class="switchboard-more" open={!ask().length}>
          <summary>Details</summary>
          <Show when={ask().length && line()}>{(value) => <p>{value()}</p>}</Show>
          <CardEvidence card={props.card} host={props.host} />
          <Show when={links().length || props.card.artifacts?.length}>
            <section>
              <h3>Where the work is</h3>
              <ul>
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
                        {(path) => <code>{props.host.redact(path())}</code>}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>
          <Show when={props.card.sessionKeys.length}>
            <section class="switchboard-linked-sessions">
              <h3>Linked sessions</h3>
              <ul>
                <For each={props.card.sessionKeys} keyed={(key) => key}>
                  {(key, index) => (
                    <li>
                      <SessionLink
                        host={props.host}
                        sessionKey={key()}
                        sessions={props.sessions}
                        index={index()}
                      />
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>
          <Show when={notes() && notes() !== line()}>
            <section>
              <h3>Notes</h3>
              <p>{notes()}</p>
            </section>
          </Show>
          <Show when={props.card.comments?.length}>
            <section>
              <h3>Updates</h3>
              <ul>
                <For each={props.card.comments?.toReversed() ?? []} keyed={(entry) => entry.id}>
                  {(entry) => <li>{text(entry().body)}</li>}
                </For>
              </ul>
            </section>
          </Show>
          <Show when={props.card.events?.length}>
            <details class="switchboard-activity">
              <summary>Activity</summary>
              <ol>
                <For each={props.card.events?.toReversed() ?? []} keyed={(entry) => entry.id}>
                  {(entry) => {
                    const at = () => new Date(entry().at);
                    return (
                      <li>
                        <span>{text(activityLabel(entry()))}</span>
                        <Show when={Number.isFinite(at().getTime())}>
                          <time datetime={at().toISOString()}>
                            {at().toLocaleString(props.host.locale, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                          </time>
                        </Show>
                        <Show when={entry().sessionKey || entry().runId}>
                          <small>
                            {[
                              entry().sessionKey && `Session ${text(entry().sessionKey!)}`,
                              entry().runId && `Run ${text(entry().runId!)}`,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </small>
                        </Show>
                      </li>
                    );
                  }}
                </For>
              </ol>
            </details>
          </Show>
          <Show
            when={
              props.card.labels?.length || (props.card.priority && props.card.priority !== "normal")
            }
          >
            <div class="switchboard-tags">
              <Show when={props.card.priority && props.card.priority !== "normal"}>
                <span>{props.card.priority} priority</span>
              </Show>
              <For each={props.card.labels ?? []}>{(label) => <span>{text(label)}</span>}</For>
            </div>
          </Show>
        </details>
      </div>
    </article>
  );
}

export function CardPane(props: CardProps) {
  let heading: HTMLHeadingElement | undefined;
  onSettled(() => heading?.focus({ preventScroll: true }));
  return (
    <aside
      class="switchboard-pane"
      aria-label={props.host.redact(props.card.title)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.isComposing) {
          props.close();
          props.opener?.focus();
        }
      }}
    >
      <CardDetail {...props} phone={false} heading={(node) => (heading = node)} />
    </aside>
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
