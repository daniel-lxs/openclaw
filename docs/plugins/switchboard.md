---
summary: "Follow the orchestrator’s work, answer decisions, and inspect card evidence."
read_when:
  - You want a task board controlled by your orchestrator
title: "Switchboard"
---

Open **Switchboard** in the Control UI. On a phone, the board opens on **Needs my attention** when something is waiting. Swipe between columns or tap a column name at the top to jump to it. Tap a card title to open it. On a wider screen the card opens over the board and the chat with your orchestrator stays in view. The open card leads with its status, the latest update and any question for you; earlier updates, checks, details and linked sessions follow in their own sections.

A card that asks you something shows its questions on the board and at the top of the open card. Tap an answer to send it. Once its last question is answered, the open card closes, and the board shows your answer on the card until the orchestrator takes the question off.

To answer in your own words or talk it over, choose **Something else** (or **Answer** when a question has no choices). The chat with your orchestrator opens with the card and its open questions above the message box, and the card stays open while you type. They go with your next message. Choose **×** to remove them before sending, or **Attach card** to add them again later. To ask about any card, choose the chat button next to its title: the whole card goes with your message.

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

Use `switchboard_create` to start a card, `switchboard_move` to place it directly, and `switchboard_report` to save a column, summary, questions, and buttons together. Give each question the answers to pick in `options` and, when it helps, one line in `fact` with what the person needs to know to decide. Answers go to the chat that asked the question. The orchestrator then withdraws the answered questions with `withdraw` and continues on the same card.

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

### Hear about later worker results

When the orchestrator links a worker's session to a card, Switchboard remembers which orchestrator chat linked it. The worker can then correct its result or add proof with `switchboard_result`, even after the card is in **Done**. The change goes on the card as a note and proof, and the card stays where it is. The worker says whether the change alters the outcome it reported. If it does, the orchestrator chat that linked the worker is woken with one line naming the card and quoting the note. That wake waits on the card until the chat has run a turn with it, so a Gateway restart or a reset of the chat does not lose it. A re-check, extra detail or proof of the same outcome wakes nobody: the orchestrator reads it with the person's next message. Add `switchboard_result` to the worker agent's tool allowlist.

Switchboard keeps its cards, worker links, and attachments in its own Gateway database. A session update, a finished assignment, or a merged pull request leaves a Switchboard card where the orchestrator placed it.
