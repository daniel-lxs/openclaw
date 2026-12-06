/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type {
  SwitchboardAttachment,
  SwitchboardAttachmentPayload,
  SwitchboardCard,
} from "../src/contract.js";

const rawId =
  /\bagent:[\w:.-]+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?=[0-9]*[a-f])[0-9a-f]{12,40}\b|(?:\/[\w.@-]+){3,}/gi;

export function shortId(value: string) {
  if (value.startsWith("/")) {
    return `…/${value.slice(value.lastIndexOf("/") + 1)}`;
  }
  const last = value.slice(value.lastIndexOf(":") + 1);
  return last.slice(0, last.includes("-") ? 8 : 7);
}

export type SessionLinks = {
  find: (id: string) => { key: string; worker: boolean } | undefined;
  href: (key: string) => string;
  open: (event: MouseEvent, key: string) => void;
};

export function sessionLinks(
  host: ControlUiHost,
  card: () => SwitchboardCard,
  sessions: () => ControlUiHost["sessions"]["rows"],
  orchestrator: () => string | undefined,
): SessionLinks {
  return {
    find(id) {
      const rows = sessions();
      const current = card();
      const known = [
        ...current.sessionKeys,
        ...(current.workers ?? []).map((entry) => entry.sessionKey),
        ...rows.map((row) => row.key),
      ];
      const key = id.startsWith("agent:")
        ? (known.find((entry) => entry === id) ??
          (/:[0-9a-f]{4,35}$/i.test(id) ? known.find((entry) => entry.startsWith(id)) : id))
        : (current.workers?.find((entry) => entry.sessionId === id)?.sessionKey ??
          rows.find((row) => row.sessionId === id)?.key ??
          current.events?.find((entry) => entry.runId === id)?.sessionKey);
      if (!key) {
        return undefined;
      }
      const agent = key.split(":")[1];
      return { key, worker: agent !== (orchestrator() ?? current.report?.by.agentId) };
    },
    href: (key) => `${host.basePath}/chat?session=${encodeURIComponent(key)}`,
    open(event, key) {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      const agentId = sessions().find((row) => row.key === key)?.agentId;
      host.sessions.open({ sessionKey: key, ...(agentId ? { agentId } : {}) });
    },
  };
}

export function Prose(props: { text: string; sessions?: SessionLinks }) {
  const parts = () => {
    const result: { text: string; id?: boolean; key?: string; worker?: boolean }[] = [];
    let last = 0;
    let lastKey: string | undefined;
    for (const match of props.text.matchAll(rawId)) {
      if (match.index < last) {
        continue;
      }
      const tail = /[.:]+$/.exec(match[0])?.[0] ?? "";
      const id = match[0].slice(0, match[0].length - tail.length);
      const end = match.index + match[0].length;
      let before = props.text.slice(last, match.index);
      const found = props.sessions?.find(id);
      last = end;
      if (found?.worker) {
        before = before.replace(/(?:worker\s+)?(?:session\s*:?\s*)?$/i, "");
        if (found.key === lastKey && /\(\s*$/.test(before) && props.text[end] === ")") {
          result.push({ text: before.replace(/\s*\(\s*$/, "") });
          last = end + 1;
          continue;
        }
        result.push({ text: before }, { text: "worker session", key: found.key, worker: true });
        lastKey = found.key;
      } else {
        const key = found?.key ?? (/\brun\s*:?\s*$/i.test(before) ? lastKey : undefined);
        result.push({ text: before }, { text: id, id: true, key });
      }
      result.push({ text: tail });
    }
    result.push({ text: props.text.slice(last) });
    return result;
  };
  const chip = (value: string) => (
    <code class="switchboard-id" title={value}>
      {shortId(value)}
    </code>
  );
  return (
    <For each={parts()}>
      {(part) => (
        <Show when={part.key} fallback={part.id ? chip(part.text) : part.text}>
          {(key) => (
            <a
              href={props.sessions!.href(key())}
              onClick={(event) => props.sessions!.open(event, key())}
            >
              {part.worker ? part.text : chip(part.text)}
            </a>
          )}
        </Show>
      )}
    </For>
  );
}

export function Clamp(props: { lines: number; class?: string; children: JSX.Element }) {
  const [open, setOpen] = createSignal(false);
  const [long, setLong] = createSignal(false);
  let box: HTMLDivElement | undefined;
  onSettled(() => {
    const observer = new ResizeObserver(() =>
      requestAnimationFrame(() => {
        if (box && !open()) {
          setLong(box.scrollHeight > box.clientHeight + 1);
        }
      }),
    );
    observer.observe(box!);
    return () => observer.disconnect();
  });
  return (
    <div class={props.class}>
      <div
        class="switchboard-clamp"
        data-open={open() ? "" : undefined}
        style={{ "--switchboard-lines": String(props.lines) }}
        ref={(node) => {
          box = node;
        }}
      >
        {props.children}
      </div>
      <Show when={long()}>
        <button type="button" class="switchboard-show-more" onClick={() => setOpen(!open())}>
          {open() ? "Show less" : "Show more"}
        </button>
      </Show>
    </div>
  );
}

export function Section(props: { title: string; count?: number; children: JSX.Element }) {
  return (
    <section class="switchboard-section">
      <h3>
        {props.title}
        <Show when={props.count}>{(count) => <span>{count()}</span>}</Show>
      </h3>
      {props.children}
    </section>
  );
}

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

export function CardEvidence(props: {
  card: SwitchboardCard;
  host: ControlUiHost;
  sessions: SessionLinks;
}) {
  const verified = createMemo(() => new Set(props.card.report?.verified));
  const proof = () => props.card.proof ?? [];
  const files = () => props.card.attachments ?? [];
  return (
    <Show when={proof().length || files().length}>
      <Section title="What was checked" count={proof().length + files().length}>
        <ul class="switchboard-checks">
          <For each={proof()} keyed={(entry) => entry.id}>
            {(entry) => {
              const label = () =>
                props.host.redact(entry().label || entry().command || entry().note || "Check");
              const url = () => {
                const value = entry().url;
                return value && /^https?:\/\//i.test(value) ? value : undefined;
              };
              return (
                <li class="switchboard-check">
                  <div>
                    <span class="switchboard-check-status" data-check={entry().status}>
                      {entry().status}
                    </span>
                    <Show when={url()} fallback={<strong>{label()}</strong>}>
                      {(href) => (
                        <a href={href()} target="_blank" rel="noreferrer">
                          {label()}
                        </a>
                      )}
                    </Show>
                    <small>
                      {verified().has(entry().id) ? "Orchestrator verified" : "Reported"}
                    </small>
                  </div>
                  <Show when={entry().note && props.host.redact(entry().note!) !== label()}>
                    <Clamp lines={2} class="switchboard-check-note">
                      <p>
                        <Prose text={props.host.redact(entry().note!)} sessions={props.sessions} />
                      </p>
                    </Clamp>
                  </Show>
                </li>
              );
            }}
          </For>
          <For each={files()} keyed={(file) => file.id}>
            {(file) => (
              <li>
                <Attachment host={props.host} file={file()} verified={verified().has(file().id)} />
              </li>
            )}
          </For>
        </ul>
      </Section>
    </Show>
  );
}
