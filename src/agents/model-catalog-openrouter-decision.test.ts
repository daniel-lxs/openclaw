import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { overlayCatalogMetadata } from "./model-catalog-metadata.js";

type ManifestRow = { id: string; baseUrl: string; inference?: { decision?: unknown } };

const provider = (
  JSON.parse(readFileSync("extensions/openrouter/openclaw.plugin.json", "utf8")) as {
    modelCatalog: { providers: { openrouter: { api?: string; models: ManifestRow[] } } };
  }
).modelCatalog.providers.openrouter;

describe("OpenRouter decision models", () => {
  // The runtime provider row always names its api. A manifest row without one reads as a
  // different route, which withdrew Jev's decision capability on a stock install.
  it("keep their decision route when the runtime provider row is overlaid", () => {
    const row = provider.models.find((model) => model.id === "typesafe/jev-1.14");
    expect(row?.inference?.decision).toBeDefined();
    const merged = overlayCatalogMetadata(
      { provider: "openrouter", name: row!.id, ...row!, api: provider.api },
      { api: "openai-completions", baseUrl: row!.baseUrl },
    ) as ManifestRow;
    expect(merged.inference?.decision).toEqual(row!.inference?.decision);
  });
});
