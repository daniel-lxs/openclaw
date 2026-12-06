# Switchboard

Open **Switchboard** in the Control UI to see what your orchestrator is working on, answer its questions, and inspect the evidence on a card.

The orchestrator puts each card in **Parked**, **Needs my attention**, **Working**, **Stalled**, or **Done**. A card can link several conversations. Opening a conversation or finishing a worker run leaves its placement alone.

Import the Switchboard Template to add an orchestrator with its instructions and board tools. For a separate plugin installation, run `openclaw plugins install clawhub:@daniel-lxs/switchboard@2026.11.12`.

Open Switchboard and choose the existing agent you want to take assignments. If the orchestrator can already assign work to another agent, you can start a request immediately. The receiving agent gets a separate conversation for the assignment and returns its findings to the card. Its existing instructions and conversations stay with it.

If a worker stops before posting a result, Switchboard adds a note to its card and tells the conversation that assigned it. It also checks for unfinished work when the Gateway restarts. After 15 minutes without activity or a result, it tells the orchestrator and leaves the worker running.

Use card titles and worker names in messages and links. Keep session keys, card IDs, Git branches and commits in tool calls and evidence unless the person asks for those details.

## Build the release archive

From the directory containing this README, pack the Gateway code, board operations, and browser assets together.

```sh
plugin_dir="$PWD"
cd ../..
pnpm install --frozen-lockfile
mkdir -p .artifacts/switchboard-release
node --import ./scripts/tsx.mjs scripts/lib/plugin-npm-build-and-pack.mts "$plugin_dir" .artifacts/switchboard-release
```
