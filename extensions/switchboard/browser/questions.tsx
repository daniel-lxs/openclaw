/** @jsxImportSource @solidjs/web */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createSignal, For, Show } from "solid-js";
import type { SwitchboardAsk, SwitchboardCard, SwitchboardConversation } from "../src/contract.js";

export function createAnswers() {
  const [picks, setPicks] = createSignal<Readonly<Record<string, string>>>({});
  const [sent, setSent] = createSignal<Readonly<Record<string, string>>>({});
  return {
    picks,
    sent,
    pick: (id: string, value: string) => setPicks((all) => ({ ...all, [id]: value })),
    markSent: (answered: Record<string, string>) => setSent((all) => ({ ...all, ...answered })),
    docked: undefined as { cardId: string; questions: string[] } | undefined,
  };
}
export type Answers = ReturnType<typeof createAnswers>;

const openQuestions = (card: SwitchboardCard | undefined, answers: Answers) =>
  (card?.report?.asks ?? [])
    .filter((ask) => (ask.answer ?? answers.sent()[ask.id]) === undefined)
    .map((ask) => ask.text);

export function dockCard(
  host: ControlUiHost,
  target: SwitchboardConversation,
  card: SwitchboardCard,
  answers: Answers,
  questions = openQuestions(card, answers),
) {
  host.dock?.openSession({
    ...target,
    label: host.redact(card.title),
    context: {
      page: "switchboard",
      title: card.title,
      detail: {
        cardId: card.id,
        ...(questions.length && { excerpt: host.redact(questions.join("\n")) }),
      },
    },
  });
  answers.docked = { cardId: card.id, questions };
}

export function followDocked(
  host: ControlUiHost,
  target: SwitchboardConversation | undefined,
  cards: readonly SwitchboardCard[],
  answers: Answers,
) {
  const docked = answers.docked;
  const card = cards.find((item) => item.id === docked?.cardId);
  const questions = openQuestions(card, answers);
  if (
    docked &&
    card &&
    target &&
    host.dock?.openSessionKey === target.sessionKey &&
    questions.length < docked.questions.length &&
    questions.every((question) => docked.questions.includes(question))
  ) {
    dockCard(host, target, card, answers, questions);
  }
}

export function Questions(props: {
  host: ControlUiHost;
  card: SwitchboardCard;
  answers: Answers;
  writable: boolean;
}) {
  const text = (value: string) => props.host.redact(value);
  const asks = () => props.card.report?.asks ?? [];
  const picked = (ask: SwitchboardAsk) => props.answers.picks()[ask.id]?.trim() ?? "";
  const sentAnswer = (ask: SwitchboardAsk) => ask.answer ?? props.answers.sent()[ask.id];
  const open = () => asks().filter((ask) => sentAnswer(ask) === undefined);
  const ready = () => open().filter((ask) => picked(ask));
  const [writing, setWriting] = createSignal<ReadonlySet<string>>(new Set());
  const [sending, setSending] = createSignal(false);
  const [failure, setFailure] = createSignal("");
  const ownWords = (ask: SwitchboardAsk) =>
    !ask.options?.length ||
    writing().has(ask.id) ||
    Boolean(picked(ask) && !ask.options.includes(picked(ask)));
  const write = (ask: SwitchboardAsk, on: boolean) =>
    setWriting((ids) => {
      const next = new Set(ids);
      if (on) {
        next.add(ask.id);
      } else {
        next.delete(ask.id);
      }
      return next;
    });

  async function send() {
    const answered = ready();
    const report = props.card.report;
    if (!answered.length || !report || sending()) {
      return;
    }
    setSending(true);
    setFailure("");
    const href = props.host.navigation.pageHref({
      id: "switchboard",
      params: { cardId: props.card.id },
    });
    const byAsker = new Map<string, SwitchboardAsk[]>();
    for (const ask of answered) {
      const by = ask.by ?? report.by;
      const key = `${by.agentId}\n${by.sessionKey}`;
      byAsker.set(key, [...(byAsker.get(key) ?? []), ask]);
    }
    try {
      for (const group of byAsker.values()) {
        await props.host.request("chat.send", {
          ...(group[0]!.by ?? report.by),
          message: [
            `About "${props.card.title}" ([Switchboard card](${href})):`,
            ...group.map((ask) => `> ${ask.text}\n\n${picked(ask)}`),
          ].join("\n\n"),
          idempotencyKey: `switchboard:${props.card.id}:${group.map((ask) => ask.id).join(",")}`,
        });
        const saved = group.map((ask) => ({ id: ask.id, answer: picked(ask) }));
        props.answers.markSent(Object.fromEntries(saved.map((item) => [item.id, item.answer])));
        await props.host.request("switchboard.asks.answer", {
          cardId: props.card.id,
          answers: saved,
        });
      }
    } catch (cause) {
      setFailure(
        props.host.redact(cause instanceof Error ? cause.message : "Couldn’t send your answer."),
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <div class="switchboard-questions">
      <For each={asks()} keyed={(ask) => ask.id}>
        {(ask) => {
          const sent = () => sentAnswer(ask());
          return (
            <div class="switchboard-question">
              <p class="switchboard-question-text">{text(ask().text)}</p>
              <Show when={ask().fact}>
                {(fact) => <p class="switchboard-question-fact">{text(fact())}</p>}
              </Show>
              <Show
                when={sent() === undefined}
                fallback={<p class="switchboard-question-sent">Sent: {text(sent()!)}</p>}
              >
                <Show when={ask().options?.length}>
                  <div class="chip-row" role="group" aria-label="Answers">
                    <For each={ask().options ?? []}>
                      {(option) => (
                        <Show
                          when={props.writable}
                          fallback={<span class="chip switchboard-answer">{text(option)}</span>}
                        >
                          <button
                            type="button"
                            class="chip switchboard-answer"
                            aria-pressed={
                              !ownWords(ask()) && picked(ask()) === option ? "true" : "false"
                            }
                            onClick={() => {
                              write(ask(), false);
                              props.answers.pick(ask().id, option);
                            }}
                          >
                            {text(option)}
                          </button>
                        </Show>
                      )}
                    </For>
                    <Show when={props.writable}>
                      <button
                        type="button"
                        class="chip switchboard-answer"
                        aria-pressed={ownWords(ask()) ? "true" : "false"}
                        onClick={() => {
                          if (!ownWords(ask())) {
                            props.answers.pick(ask().id, "");
                          }
                          write(ask(), true);
                        }}
                      >
                        Something else…
                      </button>
                    </Show>
                  </div>
                </Show>
                <Show when={props.writable && ownWords(ask())}>
                  <input
                    class="switchboard-own-answer"
                    type="text"
                    aria-label={text(ask().text)}
                    placeholder={ask().options?.length ? "Your answer" : "Type your answer"}
                    value={props.answers.picks()[ask().id] ?? ""}
                    onInput={(event) => props.answers.pick(ask().id, event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.isComposing) {
                        event.preventDefault();
                        void send();
                      }
                    }}
                  />
                </Show>
              </Show>
            </div>
          );
        }}
      </For>
      <Show when={props.writable && open().length}>
        <div class="switchboard-questions-send">
          <Show when={open().length > 1}>
            <small>
              {ready().length} of {open().length} answered
            </small>
          </Show>
          <button
            type="button"
            class="btn primary"
            disabled={!ready().length || sending()}
            onClick={() => void send()}
          >
            {sending()
              ? "Sending…"
              : ready().length > 1
                ? `Send ${ready().length} answers`
                : "Send answer"}
          </button>
        </div>
      </Show>
      <Show when={failure()}>
        {(message) => (
          <p class="switchboard-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
    </div>
  );
}
