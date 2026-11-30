import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../../packages/agent-core/src/internal-hooks.js";

const savedSessionTask = {};

export function markSessionTaskSaved<T extends object>(result: T): T {
  return attachInternalToolResultProvenance(result, savedSessionTask);
}

export function didSaveSessionTask(result: object): boolean {
  return getInternalToolResultProvenance(result) === savedSessionTask;
}
