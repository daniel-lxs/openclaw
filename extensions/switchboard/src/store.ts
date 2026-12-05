import path from "node:path";
import { pathToFileURL } from "node:url";
import { openEngineWorkerStore } from "openclaw/plugin-sdk/database-engine-runtime";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import type { SqliteWorkerStore } from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import type { SwitchboardOperations } from "./operations.js";

/** One lazy, broker-owned worker per plugin registration. Tool discovery does not open the board. */
export function createSwitchboardStore(runtimeSource: string | undefined) {
  let opening: Promise<SqliteWorkerStore<SwitchboardOperations>> | undefined;
  let closed = false;
  function current() {
    if (closed) {
      throw new Error("Switchboard has stopped.");
    }
    if (!runtimeSource) {
      throw new Error("Switchboard requires runtime entrypoint metadata.");
    }
    opening ??= openEngineWorkerStore<SwitchboardOperations>(
      {
        moduleUrl: resolveRuntimeWorkerUrl({
          currentModuleUrl: pathToFileURL(runtimeSource).href,
          sourceWorkerName: "src/store.worker",
          distWorkerPath: "extensions/switchboard/src/store.worker.js",
          package: { name: "@openclaw/switchboard", distWorkerPath: "src/store.worker.js" },
        }),
        databasePath: path.join(resolveStateDir(), "plugins", "switchboard", "switchboard.sqlite"),
        input: undefined,
      },
      undefined,
    ).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  }
  return {
    async execute<K extends keyof SwitchboardOperations>(
      type: K,
      input: SwitchboardOperations[K]["input"],
    ): Promise<SwitchboardOperations[K]["output"]> {
      return (await current()).execute({ type, input });
    },
    async close() {
      closed = true;
      await (await opening)?.close();
    },
  };
}
export type SwitchboardStore = ReturnType<typeof createSwitchboardStore>;
