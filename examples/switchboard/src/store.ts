import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { SwitchboardOperations } from "./operations.js";

type State = Pick<OpenClawPluginApi["runtime"]["state"], "openKeyedStoreV2">;

export function createSwitchboardStore(state: State) {
  function openBoard() {
    const cards = state.openKeyedStoreV2<unknown>({ namespace: "cards", retention: "retained" });
    const continuations = state.openKeyedStoreV2<unknown>({
      namespace: "card-continuations",
      retention: "retained",
    });
    const attachments = state.openKeyedStoreV2<unknown>({
      namespace: "attachments",
      retention: "retained",
    });
    if (!cards.createOperation)
      throw new Error("Switchboard requires transactional plugin storage.");
    return cards.createOperation<SwitchboardOperations>([cards, continuations, attachments], {
      moduleName: "board-operation-api.js",
      exportName: "boardOperation",
    });
  }
  let board: ReturnType<typeof openBoard> | undefined;
  return {
    async execute<K extends keyof SwitchboardOperations>(
      type: K,
      input: SwitchboardOperations[K]["input"],
    ) {
      const writes = type === "mutate" || type === "delete";
      board ??= openBoard();
      const receipt = await board.execute(
        { type, input },
        {
          writeStores: writes ? [0, 1, 2] : [],
          ...(type === "list" ? { missingValue: [] as SwitchboardOperations[K]["output"] } : {}),
          ...(type === "attachment" ? { missingValue: null } : {}),
        },
      );
      if (receipt.value === null) throw new Error("Switchboard attachment not found.");
      return receipt.value;
    },
  };
}
export type SwitchboardStore = ReturnType<typeof createSwitchboardStore>;
