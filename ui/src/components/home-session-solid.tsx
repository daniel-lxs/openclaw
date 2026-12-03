import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { createMemo, createSignal, For, Loading, onSettled, Show } from "solid-js";
import { chatInputOwnerForContext } from "../app/chat-input-owner.ts";
import { registerAssistantContextEnglish } from "../i18n/locales/en-assistant-context.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  homeSessionRequiresConfirmation,
  resolveHomeSession,
} from "../lib/sessions/home-session.ts";
import { resolveUiConfiguredMainKey } from "../lib/sessions/session-key.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane.tsx";
import type { ChatWorkContext } from "../pages/chat/chat-work-context.ts";
import { HomeSessionUnavailable } from "./home-session-unavailable.tsx";
import { IconButton } from "./solid/icon-button.tsx";
import { Icon } from "./solid/icon.tsx";
import "../pages/chat/chat-pane.tsx";
import "../styles/chat.ts";
import "../styles/chat/composer.css";
import "../styles/chat/composer-status.css";
import { LoadingState } from "./solid/loading-state.tsx";

registerEnglishCatalog(registerAssistantContextEnglish);

type Props = {
  sessionKey: string;
  agentId: string;
  homeDock?: boolean;
  contextLabel: string;
  workContext: ChatWorkContext;
  requestedContext?: ChatWorkContext;
};

function HomeSelectionTargetRegistration(props: {
  attachSelection: (text: string) => boolean;
  canAttachSelection: (sourceNode?: Node | null) => boolean;
}) {
  const app = useApplication();
  onSettled(() =>
    app.assistantDock?.attachHomeSelectionTarget({
      attachSelection: (text) => props.attachSelection(text),
      canAttachSelection: (sourceNode) => props.canAttachSelection(sourceNode),
    }),
  );
  return null;
}

/** The real Home conversation; its surrounding dock owns placement and focus. */
export function HomeSession(input: Partial<Props>) {
  const sessionKey = () => input.sessionKey ?? "";
  const agentId = () => input.agentId ?? "";
  const defaultWorkContext: ChatWorkContext = { page: "chat" };
  const workContext = () => input.workContext ?? defaultWorkContext;
  let host!: HTMLElement;
  let pane: ChatPaneElement | undefined;
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const connection = createMemo(
    () => {
      const snapshot = gateway.read().snapshot;
      return { client: snapshot.client, hello: snapshot.hello };
    },
    { equals: (a, b) => a.client === b.client && a.hello === b.hello },
  );
  const available = createMemo(() => {
    const snapshot = connection();
    return homeSessionRequiresConfirmation(snapshot)
      ? resolveHomeSession(snapshot, {
          sessionKey: sessionKey(),
          agentId: agentId(),
          mainKey: resolveUiConfiguredMainKey({ hello: snapshot.hello }),
        })
      : true;
  });
  let requested: string[] = [];
  let requests = 0;
  // Opening a card explicitly attaches it again, even in the same conversation. Dropping
  // answered questions from its excerpt keeps the person's choice.
  const attachRequest = createMemo(() => {
    const lines = input.requestedContext?.detail?.excerpt?.split("\n") ?? [];
    const narrowed =
      lines.length < requested.length && lines.every((line) => requested.includes(line));
    requested = lines;
    return narrowed ? requests : ++requests;
  });
  const [includeContext, setIncludeContext] = createSignal(() => {
    attachRequest();
    return true;
  });
  const [selectionAvailable, setSelectionAvailable] = createSignal(false);
  const scope = createMemo(() =>
    JSON.stringify([
      app.gateway.connection.gatewayUrl,
      sessionKey(),
      agentId(),
      workContext().page,
      workContext().detail,
      workContext().sessionKey,
      workContext().sessionId,
      workContext().agentId,
      workContext().file,
    ]),
  );
  const [selection, setSelection] = createSignal(() => {
    scope();
    return "";
  });
  const canAttach = () => {
    const current = workContext();
    return current.page !== "plugin" || Boolean((current.title && current.detail) || selection());
  };
  const attached = createMemo(() =>
    includeContext() && canAttach()
      ? { ...workContext(), selection: selection() || undefined }
      : undefined,
  );
  const owner = () => JSON.stringify([app.gateway.connection.gatewayUrl, agentId(), sessionKey()]);
  const externalSelection = () => {
    const selected = window.getSelection();
    return selected && !selected.isCollapsed && !host.contains(selected.anchorNode)
      ? selected
      : null;
  };
  const updateSelectionAvailability = () => setSelectionAvailable(Boolean(externalSelection()));
  onSettled(() => {
    const stop = listen(document, "selectionchange", updateSelectionAvailability);
    updateSelectionAvailability();
    return stop;
  });
  const attachSelectionText = (text: string, focus = false): boolean => {
    if (!text.trim()) {
      return false;
    }
    setSelection(truncateUtf16Safe(text, 640));
    setIncludeContext(true);
    if (focus) {
      chatInputOwnerForContext(app).claim("dock");
      pane?.focusComposerInput?.();
    }
    return true;
  };
  const attachSelection = (event: MouseEvent) => {
    // Capture on the explicit action before focus clears the selection.
    event.preventDefault();
    const selected = externalSelection();
    if (!selected) {
      return;
    }
    attachSelectionText(selected.toString());
  };
  const contextControls = (
    <div>
      <div class="assistant-panel-context">
        <Show
          when={attached()}
          fallback={
            <Show when={canAttach()}>
              <button type="button" class="btn btn--sm" onClick={() => setIncludeContext(true)}>
                {workContext().detail?.cardId
                  ? t("assistantPanel.attachCard")
                  : t("assistantPanel.includeContext")}
              </button>
            </Show>
          }
        >
          <div class="chat-context-attachment__summary">
            <Icon name="layers" />
            <span class="composer-context-strip__label-text">{input.contextLabel}</span>
            <IconButton
              size={28}
              class="composer-context-strip__dismiss"
              label={t("assistantPanel.removeContext")}
              icon="x"
              onClick={() => {
                setIncludeContext(false);
                setSelection("");
              }}
            />
          </div>
        </Show>
        <Show when={selectionAvailable()}>
          <IconButton
            size={28}
            icon="messageSquare"
            label={t("assistantPanel.attachSelection")}
            tooltip={t("assistantPanel.attachSelectionTooltip")}
            onMouseDown={attachSelection}
            onClick={(event) => {
              if (event.detail === 0) {
                attachSelection(event);
              }
            }}
          />
        </Show>
        <Show when={includeContext() && selection()}>
          <button
            type="button"
            class="btn btn--sm"
            aria-label={t("assistantPanel.removeSelection")}
            onClick={() => setSelection("")}
          >
            {t("assistantPanel.selection")} <Icon name="x" />
          </button>
        </Show>
      </div>
      <Show when={attached()?.detail?.excerpt}>
        {(excerpt) => (
          <For each={excerpt().split("\n")}>
            {(line) => <div class="assistant-panel-context">{line}</div>}
          </For>
        )}
      </Show>
    </div>
  );
  return (
    <openclaw-home-session ref={(element) => (host = element)}>
      <Loading fallback={<LoadingState />}>
        <Show when={available()} fallback={<HomeSessionUnavailable agentId={agentId()} />}>
          <Show when={input.homeDock}>
            <HomeSelectionTargetRegistration
              attachSelection={(text) => attachSelectionText(text, true)}
              canAttachSelection={(sourceNode) =>
                pane?.composerElement?.disabled !== true &&
                (!sourceNode || !host.contains(sourceNode))
              }
            />
          </Show>
          <Show when={owner()} keyed>
            {(identity) => (
              <openclaw-chat-pane
                ref={(element) => (pane = element)}
                prop:paneId={`home-dock:${identity}`}
                prop:presentationId={`home-dock:${identity}`}
                prop:sessionKey={sessionKey()}
                prop:agentId={agentId()}
                prop:inputRegion="dock"
                prop:active={true}
                prop:compact={true}
                prop:viewport={{ narrow: true }}
                prop:workContextContent={contextControls}
                prop:workContext={attached()}
                prop:onWorkContextAdmitted={(sent: ChatWorkContext) => {
                  if (sent === attached()) {
                    setIncludeContext(false);
                    setSelection("");
                  }
                }}
              />
            )}
          </Show>
        </Show>
      </Loading>
    </openclaw-home-session>
  );
}
