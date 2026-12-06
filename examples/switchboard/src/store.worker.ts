import type { SqliteWorkerBackend } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { openSwitchboardDatabase } from "./database.js";
import type { SwitchboardOperations } from "./operations.js";

export function createSqliteWorkerBackend(
  _input: unknown,
  context: { databasePath: string },
): SqliteWorkerBackend<SwitchboardOperations> {
  const board = openSwitchboardDatabase(context.databasePath);
  return {
    execute(command) {
      switch (command.type) {
        case "list":
          return board.list(command.input);
        case "read":
          return board.read(command.input.id);
        case "mutate":
          return board.mutate(command.input);
        case "delete":
          return board.delete(command.input.id);
        case "attachment":
          return board.attachment(command.input.id);
      }
    },
    close: board.close,
    assertSettled: board.assertSettled,
  };
}
