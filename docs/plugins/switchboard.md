---
summary: "Follow the orchestrator’s work, answer decisions, and inspect card evidence."
read_when:
  - You want a task board controlled by your orchestrator
title: "Switchboard"
---

Open **Switchboard** in the Control UI. On a phone, the board opens on **Needs my attention** when something is waiting. Swipe between columns or tap a column name at the top to jump to it. Tap a card title to open it. On a wider screen the card opens over the board and the chat with your orchestrator stays in view. The open card leads with its status, when it last changed, the latest update and any question for you; earlier updates, checks, details and linked sessions follow in their own sections.

Choose **Remove from board** on an open card to archive it. Its linked sessions stay available, and any work in progress continues. You can ask the orchestrator to restore the card to its previous column.

A card that asks you something shows its questions on the board and at the top of the open card. Tap an answer to send it. Once its last question is answered, the open card closes, and the board shows your answer on the card until the orchestrator takes the question off.

To ask about a card, choose the chat button next to its title. To answer a question in your own words, choose **Something else** (or **Answer** when there are no choices). The card title appears above the message box. Your next message includes a reference to the card and the questions that were open when you attached it. The attachment then clears. Choose **×** to remove it before sending, or open the card’s chat again to attach it to another message.

| Column             | What belongs there                               |
| ------------------ | ------------------------------------------------ |
| Parked             | Work saved for later                             |
| Needs my attention | The orchestrator needs your answer or decision   |
| Working            | Work in progress                                 |
| Stalled            | Work waiting on another dependency               |
| Done               | Work whose outcome the orchestrator has verified |

The orchestrator controls placement. A card can link several sessions and retain comments, checks, files, and decisions across handoffs. The card and its open details show the same saved column.

## Enable Switchboard

Install the plugin archive with `openclaw plugins install ./switchboard.tgz`, or run `openclaw plugins enable switchboard` if your build includes it. Restart the Gateway. If the orchestrator has an explicit tool allowlist, include `switchboard`.

Use `switchboard_create` to start a card, `switchboard_move` to place it directly with one line on the card saying why, and `switchboard_report` to save a column, summary, questions, and buttons together. Give each question the answers to pick in `options` and, when it helps, one line in `fact` with what the person needs to know to decide. Answers go to the chat that asked the question. The orchestrator then withdraws the answered questions with `withdraw` and continues on the same card.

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

### Assign a worker

From an orchestrator chat with access beyond a single workspace, call `switchboard_assign` with the card ID, an agent ID, and a `brief` describing the work. To assign another agent, include it in the orchestrator’s `subagents.allowAgents`. The worker starts immediately and uses `switchboard_result` to put its findings on the card. Switchboard saves the worker’s session key and run ID. Repeating the assignment returns the same worker. Give it a different label to start another assignment for the same agent on that card.

In Git, the worker gets a separate checkout at the current commit of the orchestrator’s checkout, or the worker’s repository if the orchestrator has none. Otherwise it uses its own workspace. To use a folder or checkout you have already prepared for the worker, pass its absolute path as `cwd`.

### Hear about later worker results

When the orchestrator links a worker's session to a card, Switchboard remembers which orchestrator chat linked it. The worker can then correct its result or add proof with `switchboard_result`, even after the card is in **Done**. The change goes on the card as a note and proof, and the card stays where it is. The worker says whether the change alters the outcome it reported. Each result starts with a short headline that says what is done or what the person needs to do. Without one, Switchboard uses the note's first sentence without IDs or hashes, cut to 80 characters. If the change alters the outcome, the orchestrator chat that linked the worker is woken with that headline; the chat shows it as one line, and tapping it opens the full update naming the card. That wake waits on the card until the chat has run a turn with it, so a Gateway restart or a reset of the chat does not lose it. A re-check, extra detail or proof of the same outcome wakes nobody: the orchestrator reads it with the person's next message. Assign includes `switchboard_result` for this run. If the worker has an explicit tool allowlist, include `switchboard_result` there too.

Switchboard keeps its cards, worker links, and attachments in its own Gateway database. A session update, a finished assignment, or a merged pull request leaves a Switchboard card where the orchestrator placed it.
