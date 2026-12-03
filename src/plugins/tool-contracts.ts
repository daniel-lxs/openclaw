import type { PluginManifestContracts } from "./manifest.js";
import type { PluginRecord } from "./registry-types.js";

/** Only trusted installs receive worker creation. Workboard predates the declaration. */
export function workerCreationTools(
  plugin?: Pick<PluginRecord, "id" | "origin" | "trustedOfficialInstall" | "contracts">,
): readonly string[] {
  if (!plugin || (plugin.origin !== "bundled" && !plugin.trustedOfficialInstall)) {
    return [];
  }
  return (
    plugin.contracts?.workerCreationTools ?? (plugin.id === "workboard" ? ["workboard_assign"] : [])
  );
}

export function normalizePluginToolContractNames(
  contracts: Pick<PluginManifestContracts, "tools"> | undefined,
): string[] {
  return normalizePluginToolNames(contracts?.tools);
}

export function normalizePluginToolNames(names: readonly string[] | undefined): string[] {
  return [...new Set(Array.from(names ?? [], (name) => name.trim()).filter(Boolean))];
}

export function findUndeclaredPluginToolNames(params: {
  declaredNames: readonly string[];
  toolNames: readonly string[];
}): string[] {
  const declared = new Set(normalizePluginToolNames(params.declaredNames));
  return normalizePluginToolNames(params.toolNames).filter((name) => !declared.has(name));
}
