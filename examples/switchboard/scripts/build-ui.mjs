import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The OpenClaw build tool resolves workspace SDK aliases from the checkout root.
const plugin = fileURLToPath(new URL("../", import.meta.url));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const result = spawnSync(
  process.execPath,
  [
    "--import",
    "./scripts/tsx.mjs",
    "scripts/build-plugin-control-ui.mts",
    plugin,
    ...process.argv.slice(2),
  ],
  { cwd: repo, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
