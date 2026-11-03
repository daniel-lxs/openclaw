# Screen Watch

Watches one app window on a paired Mac and wakes the agent only when a described event
appears, such as "an unread badge appeared on #general". Each watch has its own target
interval, from a second to 30 days, and it can change while the watch runs.

## Set up

1. Build the capture helper on the Mac being watched: `extensions/screen-watch/native/build.sh`.
2. Run `openclaw node run` there and grant the process Screen Recording. The OpenClaw Mac app's
   own node does not run plugin node-host commands.
3. Enable the plugin and allow its node commands:

```json5
{
  plugins: {
    entries: {
      "screen-watch": { enabled: true, config: { allowScreenshotEgress: true } },
    },
  },
  gateway: {
    nodes: { commands: { allow: ["screen-watch.capture", "screen-watch.windows"] } },
  },
  agents: { defaults: { decisionModel: "openrouter/typesafe/jev-1.14" } },
}
```

`allowScreenshotEgress` sends changed window frames to the agent's Decision provider. Without
it, checks still run but nothing is classified. OpenRouter also needs
`models.providers.openrouter.headers: { "TypeSafe-Danger-Zone-Images": "true" }`.

## Use

The agent has a `screen_watch` tool. Operators call the same actions as Gateway methods:

```sh
openclaw gateway call screen-watch.windows --params '{}'
openclaw gateway call screen-watch.create --params '{"name":"General unread","windowId":48,
  "condition":"An unread badge appeared on the #general channel","intervalSeconds":30}'
openclaw gateway call screen-watch.update --params '{"id":"general-unread","intervalSeconds":3600}'
openclaw gateway call screen-watch.status --params '{"id":"general-unread"}'
```

`pause`, `resume` and `delete` take `id`. `crop` and `masks` on create take fractions of the
window; masked pixels are painted over before anything is compared or sent. A restarted app gets
new window ids, so the watch reports `window_gone`: pass the new `windowId` to `update`. It must be
a window of the same app.

## Drafting Discord replies

A watch with `draft` starts an isolated Automation on each event. That run gets two tools and
nothing else: `screen_watch_read` for a picture of the window and `screen_watch_draft` to save one
reply. Both work only inside that run. The Automation has `delivery: none` and no failure alerts,
and the plugin checks all of it before every run, refusing
it if either was edited. Nothing in this path can send a message. The owner sends the reply themselves.

```sh
openclaw gateway call screen-watch.create --params '{"name":"Hannes DM","windowId":65,
  "condition":"Hannes has an unread direct message badge in the Direct Messages list",
  "intervalSeconds":30,"captureHidden":true,
  "crop":{"x":0,"y":0,"width":0.3,"height":1},"readCrop":{"x":0,"y":0,"width":1,"height":1},
  "draft":{"instructions":"Reply in my usual short style."}}'
openclaw gateway call screen-watch.drafts --params '{}'
```

Each draft also appears as a notice in the agent's main session, in the transcript only, as a literal
code block. The agent's `drafts` action returns ids and times but never the text, because a stranger's
message steered it and that agent may hold send tools. Use the operator method above.

Limits to know about:

- Discord shows a message body only when that conversation is open. Leave the Hannes DM open, or
  the run can only say a message arrived.
- A conversation focused on screen is read at once, so Discord may show no badge.
- `captureHidden` is for apps that keep painting while hidden. Discord sets
  `backgroundThrottling: false`; most apps do not, and a stale window looks like a quiet one.
- A name on screen is not proof of who wrote it. Anyone displaying "Hannes" passes.
- `crop` keeps other conversations out of frames sent to the Decision model, and `readCrop` decides
  what the chat model sees. Images need a hosted route: custom endpoints refuse them.
- A locked screen stops capture, so messages that arrive while locked are noticed after unlock.
- `allowScreenshotEgress` covers two destinations: the Decision model and, for a draft run, the chat
  model. The window's picture can also remain in that run's session transcript.

## How a check runs

The helper captures only that window with ScreenCaptureKit. The node compares 12 px tile means
with the last classified frame, so a quiet check sends no pixels off the node, and neither does any check while consent is off. A changed frame
goes to the Decision model, which answers `holds`, `absent` or `unsure`. The agent wakes when a
reliable `absent` becomes a reliable `holds`, and it takes two `absent` answers in a row to re-arm. The first frame only sets the baseline, a badge
that stays wakes nothing further, and `unsure` keeps the old baseline and asks again.

A locked screen, a minimized or missing window, a disconnected node or a denied permission is
`unavailable`, never "no event". Status shows the reason, probes back off, and recovery starts
a new baseline. A polled watch can still miss an event that comes and goes between checks.
