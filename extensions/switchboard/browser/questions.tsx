/** @jsxImportSource @solidjs/web */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createSignal, For, Show } from "solid-js";
import type { SwitchboardAsk, SwitchboardCard, SwitchboardConversation } from "../src/contract.js";

export function createAnswers() {
  const [sent, setSent] = createSignal<Readonly<Record<string, string>>>({});
  return {
    sent,
    markSent: (answered: Record<string, string>) => setSent((all) => ({ ...all, ...answered })),
    docked: undefined as { cardId: string; questions: string[] } | undefined,
  };
}
export type Answers = ReturnType<typeof createAnswers>;

type Choice = { label: string; reply: string; by?: SwitchboardConversation };

const sentAnswer = (ask: SwitchboardAsk, answers: Answers) => ask.answer ?? answers.sent()[ask.id];

export const openQuestions = (card: SwitchboardCard | undefined, answers: Answers) =>
  (card?.report?.asks ?? [])
    .filter((ask) => sentAnswer(ask, answers) === undefined)
    .map((ask) => ask.text);

export const repliesAnswerQuestion = (card: SwitchboardCard) => {
  const asks = card.report?.asks ?? [];
  return asks.length === 1 && !asks[0]!.options?.length;
};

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
  compact?: boolean;
  onSomethingElse?: () => void;
  onAnswered?: (open: number) => void;
}) {
  const text = (value: string) => props.host.redact(value);
  const asks = () => props.card.report?.asks ?? [];
  const [sending, setSending] = createSignal<string>();
  const [failure, setFailure] = createSignal("");
  const choices = (ask: SwitchboardAsk): Choice[] =>
    ask.options?.length
      ? ask.options.map((option) => ({ label: option, reply: option }))
      : repliesAnswerQuestion(props.card)
        ? (props.card.report?.actions ?? []).flatMap((action) =>
            "reply" in action ? [{ label: action.label, reply: action.reply, by: action.by }] : [],
          )
        : [];

  async function answer(ask: SwitchboardAsk, choice: Choice) {
    const report = props.card.report;
    if (!report || sending()) {
      return;
    }
    setSending(ask.id);
    setFailure("");
    const href = props.host.navigation.pageHref({
      id: "switchboard",
      params: { cardId: props.card.id },
    });
    try {
      await props.host.request("chat.send", {
        ...(choice.by ?? ask.by ?? report.by),
        message: `About "${props.card.title}" ([Switchboard card](${href})):\n\n> ${ask.text}\n\n${choice.reply}`,
        idempotencyKey: `switchboard:${props.card.id}:${ask.id}`,
      });
      props.answers.markSent({ [ask.id]: choice.label });
      await props.host.request("switchboard.asks.answer", {
        cardId: props.card.id,
        answers: [{ id: ask.id, answer: choice.label }],
      });
      props.onAnswered?.(openQuestions(props.card, props.answers).length);
    } catch (cause) {
      setFailure(
        props.host.redact(cause instanceof Error ? cause.message : "Couldn’t send your answer."),
      );
    } finally {
      setSending(undefined);
    }
  }

  return (
    <div class={["switchboard-questions", { "switchboard-questions--compact": props.compact }]}>
      <For each={asks()} keyed={(ask) => ask.id}>
        {(ask) => {
          const sent = () => sentAnswer(ask(), props.answers);
          return (
            <div class="switchboard-question">
              <Show
                when={sent() === undefined}
                fallback={
                  <p class="switchboard-answered" role="status" title={text(ask().text)}>
                    <span aria-hidden="true">✓</span>
                    <span>
                      You answered <strong>{text(sent()!)}</strong>
                    </span>
                  </p>
                }
              >
                <p class="switchboard-question-text">{text(ask().text)}</p>
                <Show when={!props.compact && ask().fact}>
                  {(fact) => <p class="switchboard-question-fact">{text(fact())}</p>}
                </Show>
                <div class="switchboard-answers" role="group" aria-label="Answers">
                  <For each={choices(ask())}>
                    {(choice) => (
                      <Show
                        when={props.writable}
                        fallback={<span class="btn btn--sm">{text(choice.label)}</span>}
                      >
                        <button
                          type="button"
                          class="btn btn--sm"
                          disabled={Boolean(sending())}
                          onClick={() => void answer(ask(), choice)}
                        >
                          {text(choice.label)}
                        </button>
                      </Show>
                    )}
                  </For>
                  <Show when={props.writable && props.onSomethingElse}>
                    <button
                      type="button"
                      class="btn btn--sm btn--ghost"
                      onClick={() => props.onSomethingElse?.()}
                    >
                      {choices(ask()).length ? "Something else" : "Answer"}
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          );
        }}
      </For>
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
