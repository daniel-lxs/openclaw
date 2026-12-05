# Switchboard

Open **Switchboard** in the Control UI to see what your orchestrator is working on, answer its questions, and inspect the evidence on a card.

The orchestrator puts each card in **Parked**, **Needs my attention**, **Working**, **Stalled**, or **Done**. A card can link several conversations. Opening a conversation or finishing a worker run leaves its placement alone.

Install the Switchboard archive with `openclaw plugins install ./switchboard.tgz` and restart the Gateway. If your OpenClaw build already includes Switchboard, run `openclaw plugins enable switchboard` before restarting. If the orchestrator has an explicit tool allowlist, include the `switchboard` plugin there. [Switchboard guide](../../docs/plugins/switchboard.md)

Use card titles and worker names in messages and links. Keep session keys, card IDs, Git branches and commits in tool calls and evidence unless the person asks for those details.
