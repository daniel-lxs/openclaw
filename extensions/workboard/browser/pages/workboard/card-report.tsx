/** @jsxImportSource @solidjs/web */
import {
  workboardCardPullRequestUrls,
  type WorkboardCard,
  type WorkboardPullRequest,
  type WorkboardReport,
} from "@openclaw/workboard-contract";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { switchboardColumnForCard } from "../../lib/workboard/card-columns.ts";
import { CardProof, pullName, PullRow, type PullResult } from "./proof-view.tsx";
import { cardProof, cardStatusLine, reportText } from "./switchboard-model.ts";
import { formatUpdatedTime } from "./view-helpers.tsx";

const SAME_CARD = "This is not a new request: keep it on that card.";
type Ask = NonNullable<WorkboardReport["asks"]>[number];

export function OrchestratorChatLink(props: {
  agentId: string | null | undefined;
  basePath: string;
}) {
  return (
    <Show when={props.agentId}>
      {(agent) => (
        <a
          class="workboard-report__chat"
          href={`${props.basePath}/chat/${encodeURIComponent(agent())}`}
        >
          {icons.messageSquare}
          {t("workboard.report.talk")}
        </a>
      )}
    </Show>
  );
}

const webUrl = (url?: string) => (url && /^https?:\/\//i.test(url) ? url : undefined);
const fileName = (path: string) => path.split(/[/\\]/).findLast(Boolean) ?? path;

export function CardReport(props: {
  card: WorkboardCard;
  host: ControlUiHost;
  homeAgentId?: string | null;
  writable: boolean;
  admin: boolean;
  expanded?: boolean;
  refreshRevision?: number;
  onNotice?: (text: string) => void;
  onRefresh?: () => void;
}) {
  const host = untrack(() => props.host);
  const card = () => props.card;
  const automation = () => card().metadata?.automation;
  const report = () => automation()?.report;
  const group = () => switchboardColumnForCard(card());
  const text = (s: string) => reportText(host.redact(s));
  const line = () => text(cardStatusLine(card()) || card().notes || "");
  const latestUpdate = createMemo(() => {
    const comment = card().metadata?.comments?.at(-1)?.body;
    const update = text(comment || "");
    return update && update !== line() ? update : "";
  });
  const urls = createMemo(() => workboardCardPullRequestUrls(card()), {
    equals: (prev, next) => prev.length === next.length && prev.every((url, i) => url === next[i]),
  });
  const [pulls, setPulls] = createSignal<PullResult[]>();
  const [retry, setRetry] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [feedback, setFeedback] = createSignal("");
  const [error, setError] = createSignal("");
  const writable = () => props.writable && !card().metadata?.archivedAt;
  const cardId = createMemo(() => card().id);
  const updatedAt = createMemo(() => card().updatedAt);
  const canReadPulls = createMemo(() => writable() && urls().length > 0);
  createEffect(
    () =>
      canReadPulls()
        ? {
            id: cardId(),
            links: urls(),
            updatedAt: updatedAt(),
            refreshRevision: props.refreshRevision,
            retry: retry(),
          }
        : undefined,
    (query) => {
      setPulls(undefined);
      if (!query) {
        return;
      }
      let active = true;
      let timer: ReturnType<typeof setTimeout>;
      const { id, links } = query;
      const read = async (delay: number) => {
        const result = await host
          .request<{ pullRequests: PullResult[] }>("workboard.cards.pullRequests", { id })
          .catch((cause: unknown) => ({
            pullRequests: links.map((url) => ({ url, error: formatUiError(cause) })),
          }));
        if (!active) {
          return;
        }
        setPulls(result.pullRequests);
        if (
          delay <= 20_000 &&
          result.pullRequests.some((p) => "blocker" in p && p.blocker === "checking")
        ) {
          timer = setTimeout(() => void read(delay * 2), delay);
        }
      };
      void read(5000);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
  );
  const openPulls = () =>
    (pulls() ?? []).filter((p): p is WorkboardPullRequest => "state" in p && p.state === "open");
  const landable = () => openPulls().filter((p) => !p.blocker);
  const finished = () => group() === "done";
  const reading = () => writable() && urls().length > 0 && !pulls();
  const allKnown = () => urls().every((url) => pulls()?.some((p) => p.url === url && "state" in p));
  const send = async (by: WorkboardReport["by"], message: string, idempotencyKey: string) => {
    await host.request("chat.send", { ...by, message, idempotencyKey });
  };
  const act = async (message: string, run: () => Promise<void>) => {
    if (busy()) {
      return;
    }
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      await run();
      if (props.onNotice) {
        props.onNotice(message);
      } else {
        setFeedback(message);
      }
    } catch (cause) {
      setError(formatUiError(cause));
    } finally {
      setBusy(false);
      setRetry((n) => n + 1);
      props.onRefresh?.();
    }
  };
  const answer = (ask: Ask, reply: string, accepted: boolean) => {
    const { id, title } = card();
    const by = report()!.by;
    return act(t("workboard.tasks.answerSent"), async () => {
      await send(
        by,
        `About "${title}": ${ask.text}\nMy answer: ${reply}${accepted ? `\n${SAME_CARD}` : ""}`,
        `switchboard:${ask.id}:${reply}`,
      );
      await host.request("workboard.cards.answered", {
        id,
        askId: ask.id,
        answer: reply,
        accepted,
      });
    });
  };
  const finish = (pull: WorkboardPullRequest, action: "land" | "close", ask?: Ask) => {
    const { id, title } = card();
    const by = report()?.by;
    const name = pullName(pull.url);
    return act(
      t(action === "land" ? "workboard.tasks.landed" : "workboard.tasks.closed", { name }),
      async () => {
        const result = await host.request<{ outcome: string }>("workboard.cards.finish", {
          id,
          url: pull.url,
          head: pull.head,
          action,
          ...(ask ? { askId: ask.id } : {}),
        });
        if (result.outcome === "queued") {
          throw new Error(t("workboard.tasks.queued"));
        }
        if (ask && by) {
          await send(
            by,
            `About "${title}": ${ask.text}\nMy answer: I ${action === "land" ? "merged" : "closed"} ${pull.url}.`,
            `switchboard:${ask.id}:${action === "land" ? "landed" : "closed"}`,
          );
        }
      },
    );
  };
  const mergeBranch = () => {
    const { id, title } = card();
    const by = report()!.by;
    return act(t("workboard.tasks.mergeAsked"), async () => {
      await send(by, `Merge the branch for "${title}". ${SAME_CARD}`, `switchboard:merge:${id}`);
      await host.request("workboard.cards.answered", {
        id,
        answer: t("workboard.tasks.mergeBranch"),
      });
    });
  };
  const Land = (input: { ask?: Ask }) => (
    <For each={landable()} keyed={(p) => p.url}>
      {(p) => (
        <button
          type="button"
          class="switchboard-button switchboard-button--primary"
          disabled={busy()}
          onClick={() => void finish(p(), "land", input.ask)}
        >
          {landable().length > 1
            ? t("workboard.tasks.landNamed", { name: pullName(p().url) })
            : t("workboard.tasks.land")}
        </button>
      )}
    </For>
  );
  const ClosePulls = (input: { ask?: Ask }) => (
    <For each={openPulls()} keyed={(p) => p.url}>
      {(p) => (
        <button
          type="button"
          class="switchboard-button"
          disabled={busy()}
          onClick={() => void finish(p(), "close", input.ask)}
        >
          {openPulls().length === 1
            ? t("workboard.report.closePr")
            : t("workboard.report.closeNamed", { name: pullName(p().url) })}
        </button>
      )}
    </For>
  );
  const workspace = () => automation()?.workspace;
  const artifacts = () =>
    card().metadata?.artifacts?.filter(
      (a) => (a.path || webUrl(a.url) || a.label) && !urls().some((url) => a.url === url),
    ) ?? [];
  const links = () =>
    [
      ...(card().metadata?.links ?? []).map((l) => ({ url: webUrl(l.url), label: l.title })),
      { url: webUrl(card().sourceUrl), label: undefined },
    ].filter((l) => l.url && !urls().includes(l.url));
  const proof = createMemo(() => cardProof(card()));
  const hasProof = () => proof().images.length + proof().files.length + proof().checks.length > 0;
  const asks = () => report()?.asks ?? [];
  const tryUrl = () => {
    const next = report()?.next;
    return next?.kind === "try" ? webUrl(next.url) : undefined;
  };
  return (
    <div class={["workboard-report", { "workboard-report--expanded": props.expanded }]}>
      <div class="workboard-report__lead">
        <Show when={props.expanded}>
          <div class="workboard-report__status">
            <strong data-status={group()}>
              {group() === "done" ? icons.check : undefined}
              {t(`workboard.tasks.${group()}`)}
            </strong>
            <time datetime={new Date(card().updatedAt).toISOString()}>
              {formatUpdatedTime(card().updatedAt)}
            </time>
          </div>
        </Show>
        <Show
          when={line()}
          fallback={group() === "working" ? <p>{t("workboard.tasks.beingDone")}</p> : undefined}
        >
          <p class="workboard-report__result">{line()}</p>
        </Show>
        <OrchestratorChatLink agentId={props.homeAgentId} basePath={host.basePath} />
      </div>
      <Show when={hasProof() || (finished() && !urls().length)}>
        <section>
          <h3>{t("workboard.report.proof")}</h3>
          <Show when={hasProof()} fallback={<p>{t("workboard.tasks.noProof")}</p>}>
            <CardProof proof={proof()} host={host} readableText={text} />
          </Show>
        </section>
      </Show>
      <Show
        when={
          urls().length ||
          artifacts().length ||
          links().length ||
          workspace()?.branch ||
          workspace()?.path
        }
      >
        <section>
          <h3>{t("workboard.report.location")}</h3>
          <For each={artifacts()} keyed={(a) => a.id}>
            {(a) => (
              <div class="workboard-report__file">
                {icons.fileText}
                <div>
                  <strong>{text(a().label || fileName(a().path || a().url || ""))}</strong>
                  <Show when={a().path}>
                    {(path) => (
                      <details>
                        <summary>{fileName(path())}</summary>
                        <code>{host.redact(path())}</code>
                      </details>
                    )}
                  </Show>
                  <Show when={webUrl(a().url)}>
                    {(url) => (
                      <a href={url()} target="_blank" rel="noreferrer">
                        {t("workboard.report.openFile")}
                      </a>
                    )}
                  </Show>
                </div>
              </div>
            )}
          </For>
          <Show when={workspace()?.branch}>
            {(branch) => <p>{t("workboard.report.branch", { name: text(branch()) })}</p>}
          </Show>
          <Show when={workspace()?.path}>
            {(path) => (
              <details>
                <summary>{t("workboard.report.folder", { name: fileName(path()) })}</summary>
                <code>{host.redact(path())}</code>
              </details>
            )}
          </Show>
          <For each={links()}>
            {(link) => (
              <a href={link.url} target="_blank" rel="noreferrer">
                {text(link.label || link.url!)}
              </a>
            )}
          </For>
          <For each={urls()}>
            {(url) => (
              <div class="workboard-report__pull">
                <Show
                  when={pulls()?.find((p) => p.url === url)}
                  fallback={<span>{pullName(url)}</span>}
                >
                  {(p) => <PullRow result={p()} redact={text} />}
                </Show>
                <a href={url} target="_blank" rel="noreferrer">
                  {t("workboard.report.github")}
                </a>
              </div>
            )}
          </For>
          <Show when={reading()}>
            <small>{t("workboard.tasks.readingPr")}</small>
          </Show>
        </section>
      </Show>
      <Show when={props.expanded && latestUpdate()}>
        {(update) => (
          <section>
            <h3>{t("workboard.report.update")}</h3>
            <p class="workboard-report__update">{update()}</p>
          </section>
        )}
      </Show>
      <Show
        when={
          props.expanded || asks().length || (finished() && (report()?.next || openPulls().length))
        }
      >
        <section>
          <h3>{t("workboard.report.next")}</h3>
          <For each={asks()} keyed={(a) => a.id}>
            {(a) => (
              <div class="switchboard-ask">
                <p>{text(a().text)}</p>
                <Show when={writable() && a().kind !== "question"}>
                  <div class="switchboard-actions">
                    <Show
                      when={a().kind === "merge" && props.admin && landable().length}
                      fallback={
                        <button
                          type="button"
                          class="switchboard-button switchboard-button--primary"
                          disabled={busy() || (a().kind === "merge" && reading())}
                          onClick={() =>
                            void answer(a(), t(`workboard.tasks.yes_${a().kind}`), true)
                          }
                        >
                          {t(`workboard.tasks.yes_${a().kind}`)}
                        </button>
                      }
                    >
                      <Land ask={a()} />
                    </Show>
                    <button
                      type="button"
                      class="switchboard-button"
                      disabled={busy()}
                      onClick={() => void answer(a(), t(`workboard.tasks.no_${a().kind}`), false)}
                    >
                      {t(`workboard.tasks.no_${a().kind}`)}
                    </button>
                    <Show when={a().kind === "merge" && props.admin}>
                      <ClosePulls ask={a()} />
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </For>
          <Show when={finished()}>
            <div class="switchboard-actions">
              <Show when={tryUrl()}>
                {(url) => (
                  <a class="switchboard-button" href={url()} target="_blank" rel="noreferrer">
                    {t("workboard.tasks.tryIt")}
                  </a>
                )}
              </Show>
              <Show when={report()?.next?.kind === "merge_branch"}>
                <Show when={writable()} fallback={<p>{t("workboard.tasks.mergeBranch")}</p>}>
                  <button
                    type="button"
                    class="switchboard-button"
                    disabled={busy()}
                    onClick={() => void mergeBranch()}
                  >
                    {t("workboard.tasks.mergeBranch")}
                  </button>
                </Show>
              </Show>
              <Show when={writable() && props.admin}>
                <Land />
                <ClosePulls />
              </Show>
            </div>
          </Show>
          <Show
            when={
              props.expanded &&
              !asks().length &&
              !(
                finished() &&
                (tryUrl() || report()?.next?.kind === "merge_branch" || openPulls().length)
              )
            }
          >
            <p>
              {t(
                group() === "working"
                  ? "workboard.report.working"
                  : group() === "stalled"
                    ? "workboard.report.stalled"
                    : group() === "parked"
                      ? "workboard.report.parked"
                      : "workboard.report.noNext",
              )}
            </p>
          </Show>
        </section>
      </Show>
      <Show when={!props.expanded && finished() && writable() && allKnown() && !openPulls().length}>
        <button
          type="button"
          class="switchboard-button"
          disabled={busy()}
          onClick={() =>
            void act(t("workboard.tasks.closed", { name: card().title }), async () => {
              await host.request("workboard.cards.archive", {
                id: card().id,
                archived: true,
              });
            })
          }
        >
          {t("workboard.tasks.close")}
        </button>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={feedback()}>
        <p role="status">{feedback()}</p>
      </Show>
    </div>
  );
}
