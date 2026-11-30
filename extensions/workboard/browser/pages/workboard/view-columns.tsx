/** @jsxImportSource @solidjs/web */
import { For } from "solid-js";
import { t } from "../../i18n/index.ts";
import type { createElementRefs } from "../../lib/element-refs.ts";
import type { BoardColumnKey, CardBoardColumn } from "../../lib/workboard/card-columns.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";
import { WorkboardColumn } from "./view-column.tsx";
import { workboardViewState, type WorkboardProps } from "./view-helpers.tsx";
import { boardScrollEdgesRef } from "./view-scroll-fade.ts";

export function WorkboardColumns(props: {
  workboard: WorkboardProps;
  columns: CardBoardColumn[];
  grouped: boolean;
  unfilteredCards: WorkboardCard[];
  byColumn: Map<BoardColumnKey, WorkboardCard[]>;
  cardRefs: ReturnType<typeof createElementRefs<HTMLElement>>;
  menuCardId?: string;
}) {
  const state = workboardViewState(() => props.workboard);
  const boardEdges = boardScrollEdgesRef();
  return (
    <div
      class={[
        "workboard-board-viewport",
        { "workboard-board-viewport--list": state().viewMode === "list" },
      ]}
    >
      <div
        ref={boardEdges}
        class={[
          "workboard-board workboard-board--page",
          `workboard-board--${state().layout}`,
          {
            "workboard-board--list": state().viewMode === "list",
            "workboard-board--single-column": props.columns.length === 1,
            "workboard-board--all-boards": props.grouped,
          },
        ]}
      >
        {state().viewMode === "list" ? (
          <div class="workboard-list-header" aria-hidden="true">
            <span>{t("workboard.fieldPriority")}</span>
            <span>{t("workboard.fieldTitle")}</span>
            <span>{t("workboard.fieldSession")}</span>
            <span>{t("workboard.detailUpdated")}</span>
            <span />
          </div>
        ) : null}
        <For each={props.columns} keyed={(column) => column.key}>
          {(column) => (
            <WorkboardColumn
              workboard={props.workboard}
              column={column()}
              cards={props.byColumn.get(column().key) ?? []}
              unfilteredCards={props.unfilteredCards}
              cardRefs={props.cardRefs}
              menuCardId={props.menuCardId}
              options={{ surface: state().viewMode === "list" ? "list" : "page" }}
            />
          )}
        </For>
      </div>
    </div>
  );
}
