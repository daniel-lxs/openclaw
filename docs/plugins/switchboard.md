---
summary: "Follow the orchestrator’s work, answer decisions, and inspect card evidence."
read_when:
  - You want a task board controlled by your orchestrator
title: "Switchboard"
---

Open **Switchboard** in the Control UI to see the orchestrator’s cards. Look in **Needs my attention** for a decision. Open a card and choose **Talk to orchestrator** to open the orchestrator’s main chat beside the board. The card title appears above the message box. Choose **Write a reply** under a question to include that question too. Select **×** beside the card title to remove it from your message. Send your message when you’re ready.

| Column             | What belongs there                               |
| ------------------ | ------------------------------------------------ |
| Parked             | Work saved for later                             |
| Needs my attention | The orchestrator needs your answer or decision   |
| Working            | Work in progress                                 |
| Stalled            | Work waiting on another dependency               |
| Done               | Work whose outcome the orchestrator has verified |

The orchestrator controls placement. A card can link several sessions and retain comments, checks, files, and decisions across handoffs. The card and its open details show the same saved column.

## Enable Switchboard

Run `openclaw plugins enable switchboard` and restart the Gateway. If the orchestrator has an explicit tool allowlist, include `switchboard` for the configured ambient owner agent.

Use `switchboard_create` to start a card, `switchboard_move` to place it directly, and `switchboard_report` to save a column, summary, question, and reply choices together. Selecting a preset reply sends it to the chat that offered the choice. The orchestrator decides how to proceed on the same card.

### Deliver worker results in chat

A card update appears on Switchboard. To also deliver an important result in the original Control UI chat, the orchestrator needs the `message` tool. If it has an explicit `tools.allow` list, add `message` to that list. To limit sends to the current chat, set the following fields under the orchestrator's `tools.message` configuration.

```json
{
  "actions": { "allow": ["send"] },
  "crossContext": { "allowWithinProvider": false, "allowAcrossProviders": false },
  "broadcast": { "enabled": false }
}
```

Tell the orchestrator to send new answers, failures, and decisions from its workers with `message(action="send", message=...)` and omit the target. A successful send receipt confirms delivery to the chat. The person can return to the same chat to read the update. Repeated notifications can stay silent.

Use `switchboard_assign` with a card ID and agent ID to create an idle worker with that agent’s configured tools. Send the brief to the returned `worker.sessionKey`. For a writing worker in Git, the receipt includes the separate checkout path, branch, and selected base commit. Repeating an assignment on the same card returns its saved worker. Supply a distinct label to assign the same agent a second time.

Switchboard keeps its cards, worker links, and attachments in its own Gateway database. A session update, a finished assignment, or a merged pull request leaves a Switchboard card where the orchestrator placed it.
