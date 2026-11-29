# Worker completion latency

Compare two isolated loopback Gateways with the same real model, one on the base
revision and one on the candidate. Enable Workboard, configure a `coord` and a
`worker` agent, and allow their `workboard_follow` and `workboard_move` tools.
Select the test Gateway with its own `OPENCLAW_CONFIG_PATH` and
`OPENCLAW_STATE_DIR`. Use a fresh tag for each sample.

```sh
tag=$(uuidgen | tr '[:upper:]' '[:lower:]')
worker="agent:worker:dashboard:$tag"
coord="agent:coord:dashboard:$tag"
openclaw gateway call sessions.create --params "$(jq -nc --arg key "$worker" '{key:$key,agentId:"worker"}')"
id=$(openclaw gateway call workboard.cards.create --json --params "$(jq -nc --arg title "Wake trial $tag" '{title:$title}')" | jq -r .card.id)
openclaw agent --agent coord --session-key "$coord" --message "Call workboard_follow with id=$id and workerSessionKey=$worker. Reply PARKED. When Workboard reports the result, acknowledge it."
openclaw agent --agent worker --session-key "$worker" --message "Call workboard_move with id=$id and status=done. Then reply RESULT $tag."
```

The separate worker turn models a result completed after the original handoff.
An initial brief sent through `sessions_send` already has a reply recipient and
serves as a separate control.

Read the two agents' transcripts with read-only access. Verify a successful
follow, a successful terminal move, the worker's final reply, one Workboard
input in the coordinator, and a subsequent model response. Match the worker's
final reply to the Gateway's `[agent] run <runId> ended with stopReason=stop`
log entry using the reply's `__openclaw.runId`. From that entry, measure the
time to the coordinator's Workboard input, its first model action (a tool call
or text), and its final answer. Use timestamps from the Gateway host for all
four observations.

Warm the model first and alternate revisions. The candidate should deliver the
independent result before the sweep's one-minute grace expires. For the peer
control, verify one native reply and count Workboard inputs again after the
recovery sweep.
