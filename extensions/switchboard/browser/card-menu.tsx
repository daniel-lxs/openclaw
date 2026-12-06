/** @jsxImportSource @solidjs/web */
import { Show } from "solid-js";

export function CardMenu(props: { ask?: () => void; remove?: () => void; busy: boolean }) {
  return (
    <Show when={props.ask || props.remove}>
      <button
        class="btn btn--icon btn--ghost switchboard-more"
        type="button"
        aria-label="More actions"
        title="More actions"
        aria-haspopup="menu"
        popovertarget="switchboard-card-menu"
      >
        ⋯
      </button>
      <div
        id="switchboard-card-menu"
        class="oc-overlay oc-menu switchboard-menu"
        data-placement="bottom-end"
        popover="auto"
        role="menu"
        onClick={(event) => {
          if ((event.target as Element).closest("button")) {
            event.currentTarget.hidePopover();
          }
        }}
      >
        <Show when={props.ask}>
          {(ask) => (
            <button type="button" role="menuitem" class="oc-menu-item" onClick={() => ask()()}>
              <span class="oc-menu-item__label">Talk to the orchestrator about this card</span>
            </button>
          )}
        </Show>
        <Show when={props.remove}>
          {(remove) => (
            <button
              type="button"
              role="menuitem"
              class="oc-menu-item"
              disabled={props.busy}
              onClick={() => remove()()}
            >
              <span class="oc-menu-item__label">Remove from board</span>
            </button>
          )}
        </Show>
      </div>
    </Show>
  );
}
