/** @jsxImportSource @solidjs/web */
import { Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import type { SwitchboardEntry, SwitchboardTaskRow } from "./switchboard-model.ts";

export function createSessionEntry(view: {
  redact: (text: string) => string;
  errors: () => Record<string, string>;
  busy: () => ReadonlySet<string>;
  canWrite: () => boolean;
  open: (sessionKey: string, agentId?: string) => void;
  dismiss: (key: string, row: SwitchboardTaskRow) => void;
}) {
  const SessionEntry = (props: { entry: Extract<SwitchboardEntry, { kind: "session" }> }) => {
    const row = () => props.entry.row;
    return (
      <li class="switchboard-item">
        <h3>
          {view.redact(
            row().label || row().displayName || row().derivedTitle || t("workboard.tasks.untitled"),
          )}
        </h3>
        <p class="switchboard-line">{view.redact(row().task.line)}</p>
        <Show when={view.errors()[props.entry.key]}>
          <p role="alert">{view.errors()[props.entry.key]}</p>
        </Show>
        <div class="switchboard-actions">
          <Show when={row().task.state === "done" && view.canWrite() && row().sessionId}>
            <button
              type="button"
              class="switchboard-button"
              disabled={view.busy().has(props.entry.key)}
              onClick={() => view.dismiss(props.entry.key, row())}
            >
              {t("workboard.tasks.close")}
            </button>
          </Show>
          <button
            type="button"
            class="switchboard-link"
            onClick={() => view.open(row().key, row().agentId)}
          >
            {t("workboard.tasks.openChat")}
          </button>
        </div>
      </li>
    );
  };

  return SessionEntry;
}
