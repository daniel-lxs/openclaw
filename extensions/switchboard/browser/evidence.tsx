/** @jsxImportSource @solidjs/web */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type {
  SwitchboardAttachment,
  SwitchboardAttachmentPayload,
  SwitchboardCard,
} from "../src/contract.js";

function Attachment(props: {
  host: ControlUiHost;
  file: SwitchboardAttachment;
  verified: boolean;
}) {
  const [loaded, setLoaded] = createSignal<{ url: string; preview?: string; image: boolean }>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let disposed = false;
  let objectUrl: string | undefined;
  onCleanup(() => {
    disposed = true;
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  });
  async function load() {
    if (busy() || loaded()) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { attachment, contentBase64 } = await props.host.request<SwitchboardAttachmentPayload>(
        "switchboard.attachments.get",
        { id: props.file.id },
      );
      if (disposed) {
        return;
      }
      const bytes = Uint8Array.from(atob(contentBase64), (char) => char.charCodeAt(0));
      const type = attachment.mimeType?.toLowerCase().split(";")[0] ?? "";
      const image = /^image\/(?:gif|jpeg|png|webp|avif)$/.test(type);
      const text = type.startsWith("text/") || type === "application/json";
      objectUrl = URL.createObjectURL(
        new Blob([bytes], { type: image ? type : "application/octet-stream" }),
      );
      setLoaded({
        url: objectUrl,
        image,
        ...(text ? { preview: props.host.redact(new TextDecoder().decode(bytes)) } : {}),
      });
    } catch (cause) {
      if (!disposed) {
        setError(
          props.host.redact(
            cause instanceof Error ? cause.message : "Couldn’t open this attachment.",
          ),
        );
      }
    } finally {
      if (!disposed) {
        setBusy(false);
      }
    }
  }
  const name = () => props.host.redact(props.file.note || props.file.fileName);
  return (
    <details
      class="switchboard-attachment"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          void load();
        }
      }}
    >
      <summary>
        <strong>{name()}</strong>{" "}
        <span class="switchboard-muted">
          {props.verified ? "Orchestrator verified" : "Reported"}
        </span>
      </summary>
      <Show when={busy()}>
        <p role="status">Loading attachment…</p>
      </Show>
      <Show when={error()}>
        {(message) => (
          <p role="alert">
            {message()}{" "}
            <button class="btn" type="button" onClick={() => void load()}>
              Retry
            </button>
          </p>
        )}
      </Show>
      <Show when={loaded()}>
        {(file) => (
          <>
            <Show when={file().image}>
              <a href={file().url} target="_blank" rel="noreferrer">
                <img alt={name()} src={file().url} />
              </a>
            </Show>
            <Show when={file().preview !== undefined}>
              <pre>{file().preview}</pre>
            </Show>
            <a href={file().url} download={props.file.fileName}>
              Download {props.host.redact(props.file.fileName)}
            </a>
          </>
        )}
      </Show>
    </details>
  );
}

export function CardEvidence(props: { card: SwitchboardCard; host: ControlUiHost }) {
  const verified = createMemo(() => new Set(props.card.report?.verified));
  const proof = () => props.card.proof ?? [];
  const files = () => props.card.attachments ?? [];
  return (
    <Show when={proof().length || files().length}>
      <section class="switchboard-evidence">
        <h3>What was checked</h3>
        <For each={proof()} keyed={(entry) => entry.id}>
          {(entry) => {
            const label = () =>
              props.host.redact(entry().label || entry().command || entry().note || "Check");
            const url = () => {
              const value = entry().url;
              return value && /^https?:\/\//i.test(value) ? value : undefined;
            };
            return (
              <div class="switchboard-check">
                <div>
                  <Show when={url()} fallback={<strong>{label()}</strong>}>
                    {(href) => (
                      <a href={href()} target="_blank" rel="noreferrer">
                        {label()}
                      </a>
                    )}
                  </Show>
                  <span class="switchboard-check-status" data-check={entry().status}>
                    {entry().status}
                  </span>
                </div>
                <small>{verified().has(entry().id) ? "Orchestrator verified" : "Reported"}</small>
                <Show when={entry().note && props.host.redact(entry().note!) !== label()}>
                  <p>{props.host.redact(entry().note!)}</p>
                </Show>
              </div>
            );
          }}
        </For>
        <For each={files()} keyed={(file) => file.id}>
          {(file) => (
            <Attachment host={props.host} file={file()} verified={verified().has(file().id)} />
          )}
        </For>
      </section>
    </Show>
  );
}
