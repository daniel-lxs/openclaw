export type CronToolDefaultsMode = "exact";

/**
 * Resolve a new tool selection before creator-policy intersection and approval.
 * This is request construction, never permission or a persisted-job migration.
 */
export function resolveCronToolDefaults(params: {
  toolsAllow: readonly string[] | null | undefined;
  defaultTools?: readonly string[];
  mode?: CronToolDefaultsMode;
}): readonly string[] | null | undefined {
  const { toolsAllow, defaultTools, mode } = params;
  if (mode === "exact" || !toolsAllow?.length || !defaultTools?.length) {
    return toolsAllow;
  }
  return [...new Set([...toolsAllow, ...defaultTools])];
}

export function literalCronToolNames(tools: readonly string[]): string[] {
  return tools
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name && !name.includes("*") && !name.startsWith("group:"));
}

export function readExactCronTools(payload: {
  kind?: unknown;
  toolsAllowExact?: unknown;
  toolsAllow?: unknown;
}): string[] | undefined {
  if (payload.kind !== "agentTurn" || payload.toolsAllowExact !== true) {
    return undefined;
  }
  const tools = payload.toolsAllow;
  if (!Array.isArray(tools) || !tools.every((name): name is string => typeof name === "string")) {
    throw new TypeError("An exact tool grant requires a toolsAllow list. Use [] for no tools.");
  }
  return literalCronToolNames(tools);
}
