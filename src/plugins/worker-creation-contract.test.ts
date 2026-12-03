import { expect, it } from "vitest";
import { workerCreationTools } from "./tool-contracts.js";

it("restricts independent worker creation to trusted, declared tool owners", () => {
  const plugin = {
    id: "example",
    origin: "global" as const,
    contracts: { workerCreationTools: ["allocate"] },
  };
  expect(workerCreationTools(plugin)).toEqual([]);
  expect(workerCreationTools({ ...plugin, trustedOfficialInstall: true })).toEqual(["allocate"]);
  expect(workerCreationTools({ ...plugin, origin: "bundled", contracts: {} })).toEqual([]);
  expect(workerCreationTools({ id: "workboard", origin: "bundled" })).toEqual(["workboard_assign"]);
});
