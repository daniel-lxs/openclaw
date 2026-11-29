/** @jsxImportSource @solidjs/web */
import type { WorkboardCard, WorkboardPullRequest } from "@openclaw/workboard-contract";
import { createMemo, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { cardProof } from "./switchboard-model.ts";

export type PullResult = WorkboardPullRequest | { url: string; error: string };

export const pullName = (url: string) => {
  const parts = url.split("/");
  return `${parts[4]} #${parts[6]}`;
};

export function createProofViews(view: {
  redact: (text: string) => string;
  files: () => Record<string, string>;
  loadFile: (attachmentId: string, mimeType: string) => void;
  enlarge: (image: { src: string; caption: string }) => void;
}) {
  const { redact, files, loadFile, enlarge } = view;

  const Badge = (props: { verified: boolean }) => (
    <span
      class={["switchboard-badge", props.verified ? "switchboard-badge--verified" : ""]}
      title={t(props.verified ? "workboard.tasks.verifiedHint" : "workboard.tasks.claimedHint")}
    >
      {t(props.verified ? "workboard.tasks.verified" : "workboard.tasks.claimed")}
    </span>
  );

  const Proof = (props: { card: WorkboardCard }) => {
    const proof = createMemo(() => cardProof(props.card));
    return (
      <>
        <Show when={proof().images.length}>
          <div class="switchboard-images">
            <For each={proof().images} keyed={(image) => image.id}>
              {(image) => {
                loadFile(image().id, image().mimeType);
                return (
                  <figure>
                    <button
                      type="button"
                      class="switchboard-thumb"
                      aria-label={t("workboard.tasks.enlarge", { name: image().caption })}
                      onClick={() => {
                        const src = files()[image().id];
                        if (src) {
                          enlarge({ src, caption: image().caption });
                        }
                      }}
                    >
                      <Show when={files()[image().id]}>
                        <img src={files()[image().id]} alt={redact(image().caption)} />
                      </Show>
                    </button>
                    <figcaption>
                      <span>{redact(image().caption)}</span>
                      <Badge verified={image().verified} />
                    </figcaption>
                  </figure>
                );
              }}
            </For>
          </div>
        </Show>
        <Show when={proof().checks.length}>
          <ul class="switchboard-checks">
            <For each={proof().checks} keyed={(check) => check.id}>
              {(check) => (
                <li>
                  <span class={`switchboard-check switchboard-check--${check().status}`}>
                    {t(`workboard.tasks.check_${check().status}`)}
                  </span>
                  <Show
                    when={check().url}
                    fallback={<span class="switchboard-grow">{redact(check().label)}</span>}
                  >
                    <a class="switchboard-grow" href={check().url} target="_blank" rel="noreferrer">
                      {redact(check().label)}
                    </a>
                  </Show>
                  <Badge verified={check().verified} />
                </li>
              )}
            </For>
          </ul>
        </Show>
        <For each={proof().files} keyed={(file) => file.id}>
          {(file) => (
            <details
              class="switchboard-file"
              onToggle={(event) => {
                if (event.currentTarget.open) {
                  loadFile(file().id, "text/plain");
                }
              }}
            >
              <summary>
                <Show when={file().status}>
                  <span class={`switchboard-check switchboard-check--${file().status}`}>
                    {t(`workboard.tasks.check_${file().status}`)}
                  </span>
                </Show>
                <span class="switchboard-grow">{redact(file().caption)}</span>
                <Badge verified={file().verified} />
              </summary>
              <pre>{redact(files()[file().id] ?? t("workboard.widget.loading"))}</pre>
            </details>
          )}
        </For>
      </>
    );
  };

  const PullRow = (props: { result: PullResult }) => {
    const pull = () => ("error" in props.result ? undefined : props.result);
    const summary = (value: WorkboardPullRequest) =>
      [
        t(`workboard.tasks.pr_${value.state}`),
        value.checks.failed
          ? t("workboard.tasks.checksFailed", { count: String(value.checks.failed) })
          : value.checks.pending
            ? t("workboard.tasks.checksRunning", { count: String(value.checks.pending) })
            : value.checks.passed
              ? t("workboard.tasks.checksPassed", { count: String(value.checks.passed) })
              : t("workboard.tasks.checksNone"),
        ...(value.blocker ? [t(`workboard.tasks.blocker_${value.blocker}`)] : []),
      ].join(" · ");
    return (
      <div class="switchboard-pr">
        <a href={props.result.url} target="_blank" rel="noreferrer">
          {pullName(props.result.url)}
          <Show when={pull()?.title}>{`: ${redact(pull()!.title)}`}</Show>
        </a>
        <small>
          <Show
            when={pull()}
            fallback={t("workboard.tasks.prUnreadable", {
              reason: redact("error" in props.result ? props.result.error : ""),
            })}
          >
            {(value) => (
              <>
                {summary(value())} · {t("workboard.tasks.fromGitHub")}
              </>
            )}
          </Show>
        </small>
      </div>
    );
  };

  return { Proof, PullRow };
}
