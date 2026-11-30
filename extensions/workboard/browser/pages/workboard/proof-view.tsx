/** @jsxImportSource @solidjs/web */
import type { WorkboardPullRequest } from "@openclaw/workboard-contract";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createSignal, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SwitchboardProof } from "./switchboard-model.ts";

export type PullResult = WorkboardPullRequest | { url: string; error: string };

export const pullName = (url: string) => {
  const parts = url.split("/");
  return `${parts[4]} #${parts[6]}`;
};

const Badge = (props: { verified: boolean }) => (
  <span
    class={["switchboard-badge", props.verified ? "switchboard-badge--verified" : ""]}
    title={t(props.verified ? "workboard.tasks.verifiedHint" : "workboard.tasks.claimedHint")}
  >
    {t(props.verified ? "workboard.tasks.verified" : "workboard.tasks.claimed")}
  </span>
);

export function CardProof(props: {
  proof: SwitchboardProof;
  host: ControlUiHost;
  readableText: (value: string) => string;
}) {
  const redact = (value: string) => props.readableText(value);
  const [files, setFiles] = createSignal<Record<string, string>>({});
  const [error, setError] = createSignal("");
  const [enlarged, setEnlarged] = createSignal<{ src: string; caption: string }>();
  const requestedFiles = new Set<string>();
  let dialog: HTMLDialogElement | undefined;
  function loadFile(attachmentId: string, mimeType: string) {
    if (requestedFiles.has(attachmentId)) {
      return;
    }
    requestedFiles.add(attachmentId);
    void props.host
      .request<{ contentBase64: string }>("workboard.cards.attachments.get", { id: attachmentId })
      .then(({ contentBase64 }) => {
        const value =
          mimeType === "text/plain"
            ? new TextDecoder().decode(
                Uint8Array.from(atob(contentBase64), (char) => char.charCodeAt(0)),
              )
            : `data:${mimeType};base64,${contentBase64}`;
        setFiles((current) => ({ ...current, [attachmentId]: value }));
      })
      .catch((cause: unknown) => {
        requestedFiles.delete(attachmentId);
        setError(formatUiError(cause));
      });
  }

  const proof = () => props.proof;
  return (
    <>
      <Show when={proof().images.length}>
        <div class="switchboard-images">
          <For each={proof().images} keyed={(image) => image.id}>
            {(image) => {
              return (
                <figure ref={() => loadFile(image().id, image().mimeType)}>
                  <button
                    type="button"
                    class="switchboard-thumb"
                    aria-label={t("workboard.tasks.enlarge", { name: redact(image().caption) })}
                    onClick={() => {
                      const src = files()[image().id];
                      if (src) {
                        setEnlarged({ src, caption: image().caption });
                        dialog?.showModal();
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
                <Show when={check().note}>
                  {(note) => <p class="switchboard-check-note">{redact(note())}</p>}
                </Show>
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
            <pre>{props.host.redact(files()[file().id] ?? t("workboard.widget.loading"))}</pre>
          </details>
        )}
      </For>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <dialog
        class="switchboard-dialog"
        ref={(element) => {
          dialog = element;
        }}
        aria-label={enlarged() ? redact(enlarged()!.caption) : undefined}
        onClose={() => setEnlarged(undefined)}
        onClick={() => dialog?.close()}
      >
        <Show when={enlarged()}>
          {(image) => (
            <>
              <img src={image().src} alt={redact(image().caption)} />
              <p>{redact(image().caption)}</p>
              <button type="button" class="switchboard-button" onClick={() => dialog?.close()}>
                {t("common.close")}
              </button>
            </>
          )}
        </Show>
      </dialog>
    </>
  );
}

export const PullRow = (props: { result: PullResult; redact: (value: string) => string }) => {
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
        <Show when={pull()?.title}>{`: ${props.redact(pull()!.title)}`}</Show>
      </a>
      <small>
        <Show
          when={pull()}
          fallback={t("workboard.tasks.prUnreadable", {
            reason: props.redact("error" in props.result ? props.result.error : ""),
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
