/** @jsxImportSource @solidjs/web */
import {
  workboardCardPullRequestUrls,
  type WorkboardCard,
  type WorkboardReportAction,
} from "@openclaw/workboard-contract";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { switchboardColumnForCard } from "../../lib/workboard/card-columns.ts";
import { workboardPageTarget } from "./page-target.ts";
import { CardProof, pullName, PullRow, type PullResult } from "./proof-view.tsx";
import { cardProof, cardStatusLine, reportText } from "./switchboard-model.ts";
import { formatUpdatedTime } from "./view-helpers.tsx";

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
  expanded?: boolean;
  refreshRevision?: number;
  onNotice?: (text: string) => void;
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
  const [sent, setSent] = createSignal<ReadonlySet<string>>(new Set());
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
  const finished = () => group() === "done";
  const reading = () => canReadPulls() && !pulls();
  const actions = () =>
    card().metadata?.archivedAt
      ? []
      : (report()?.actions ?? []).filter((action) => "url" in action || writable());
  const sendReply = async (action: WorkboardReportAction & { reply: string }) => {
    const current = report();
    if (!current || busy() || sent().has(action.id)) {
      return;
    }
    setBusy(true);
    setError("");
    setFeedback("");
    const href = host.navigation.pageHref(workboardPageTarget(undefined, card().id));
    try {
      await host.request("chat.send", {
        ...current.by,
        message: `About "${card().title}" ([Workboard card](${href})):\n${action.reply}`,
        idempotencyKey: `workboard:${card().id}:${action.id}`,
      });
      setSent(
        (previous) =>
          new Set([
            action.id,
            ...actions()
              .filter((offered) => previous.has(offered.id))
              .map((offered) => offered.id),
          ]),
      );
      const notice = t("workboard.tasks.answerSent");
      if (props.onNotice) {
        props.onNotice(notice);
      } else {
        setFeedback(notice);
      }
    } catch (cause) {
      setError(formatUiError(cause));
    } finally {
      setBusy(false);
    }
  };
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
  // Previously recorded next steps remain readable in the handoff.
  const next = () => report()?.next;
  const nextUrl = () => {
    const step = next();
    return step?.kind === "try" ? webUrl(step.url) : undefined;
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
        <div class="switchboard-actions workboard-report__actions">
          <OrchestratorChatLink agentId={props.homeAgentId} basePath={host.basePath} />
          <For each={actions()} keyed={(action) => action.id}>
            {(action) => {
              const reply = () => {
                const offered = action();
                return "reply" in offered ? offered : undefined;
              };
              const url = () => {
                const offered = action();
                return "url" in offered ? offered.url : undefined;
              };
              return (
                <Show
                  when={reply()}
                  fallback={
                    <a class="switchboard-button" href={url()} target="_blank" rel="noreferrer">
                      {text(action().label)}
                    </a>
                  }
                >
                  {(choice) => (
                    <button
                      class="switchboard-button"
                      type="button"
                      disabled={busy() || sent().has(choice().id)}
                      title={text(choice().reply)}
                      onClick={() => void sendReply(choice())}
                    >
                      {text(choice().label)}
                    </button>
                  )}
                </Show>
              );
            }}
          </For>
        </div>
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
                  fallback={
                    <a href={url} target="_blank" rel="noreferrer">
                      {pullName(url)}
                    </a>
                  }
                >
                  {(p) => <PullRow result={p()} redact={text} />}
                </Show>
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
      <Show when={asks().length || nextUrl() || next()?.kind === "merge_branch"}>
        <section>
          <h3>{t("workboard.report.next")}</h3>
          <For each={asks()} keyed={(ask) => ask.id}>
            {(ask) => <p>{text(ask().text)}</p>}
          </For>
          <Show when={nextUrl()}>
            {(url) => (
              <a href={url()} target="_blank" rel="noreferrer">
                {t("workboard.tasks.tryIt")}
              </a>
            )}
          </Show>
          <Show when={next()?.kind === "merge_branch"}>
            <p>{t("workboard.tasks.mergeBranch")}</p>
          </Show>
        </section>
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
