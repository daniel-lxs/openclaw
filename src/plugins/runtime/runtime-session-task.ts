import type { HostSessionTaskRecord } from "../../sessions/session-task-record.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";

const loadSessionTask = createLazyRuntimeModule(
  () => import("../../sessions/session-task-record.js"),
);

/** Record a task line for a fact the plugin owns; false once the session was reset or removed. */
export async function recordPluginSessionTask(params: HostSessionTaskRecord): Promise<boolean> {
  const assertCurrent = getPluginRuntimeGatewayRequestScope()?.assertSystemOwnerCurrent;
  assertCurrent?.();
  const { recordSessionTaskForHost } = await loadSessionTask();
  return await recordSessionTaskForHost(params, () => assertCurrent?.());
}
