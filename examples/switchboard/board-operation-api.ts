import { createCardOperations } from "./src/card-operations.js";
import type { SwitchboardAttachment, SwitchboardCard } from "./src/contract.js";
import type { SwitchboardOperations } from "./src/operations.js";

type Command = {
  [K in keyof SwitchboardOperations]: { type: K; input: SwitchboardOperations[K]["input"] };
}[keyof SwitchboardOperations];

type Transaction = {
  lookup(store: number, key: string): unknown;
  entries<T>(store: number): { key: string; value: T }[];
  set(store: number, key: string, value: unknown): void;
  delete(store: number, key: string): boolean;
};

const CARDS = 0;
const CONTINUATIONS = 1;
const ATTACHMENTS = 2;
// Even escaped UTF-16 slices fit in one 1 MiB plugin-state row. A card can span rows.
const SLICE_LENGTH = 128 * 1024;
type CardRecord = { text: string; slices: number };

export function boardOperation(command: Command, tx: Transaction) {
  const record = (id: string) => tx.lookup(CARDS, id) as CardRecord | undefined;
  function read(id: string, entry = record(id)): SwitchboardCard {
    if (!entry) {
      throw new Error("Switchboard card not found.");
    }
    let text = entry.text;
    for (let index = 1; index < entry.slices; index++) {
      const tail = tx.lookup(CONTINUATIONS, id + ":" + index);
      if (typeof tail !== "string") throw new Error("Switchboard card is incomplete.");
      text += tail;
    }
    return JSON.parse(text) as SwitchboardCard;
  }
  function trim(id: string, first: number, end: number) {
    for (let index = first; index < end; index++) tx.delete(CONTINUATIONS, id + ":" + index);
  }
  const cards = createCardOperations({
    read,
    all: () => tx.entries<CardRecord>(CARDS).map(({ key, value }) => read(key, value)),
    save(card, creating) {
      const previous = record(card.id);
      if (creating && previous) throw new Error("Switchboard card already exists.");
      const text = JSON.stringify(card);
      const slices = Math.ceil(text.length / SLICE_LENGTH);
      tx.set(CARDS, card.id, { text: text.slice(0, SLICE_LENGTH), slices });
      for (let index = 1; index < slices; index++) {
        tx.set(
          CONTINUATIONS,
          card.id + ":" + index,
          text.slice(index * SLICE_LENGTH, (index + 1) * SLICE_LENGTH),
        );
      }
      trim(card.id, slices, previous?.slices ?? 0);
    },
    storeBytes(attachment, bytes) {
      tx.set(ATTACHMENTS, attachment.id, {
        cardId: attachment.cardId,
        contentBase64: Buffer.from(bytes).toString("base64"),
      });
    },
  });
  switch (command.type) {
    case "list":
      return cards.list(command.input);
    case "read":
      return read(command.input.id);
    case "mutate":
      return cards.mutate(command.input);
    case "delete": {
      const id = command.input.id;
      const saved = record(id);
      if (!saved) return { deleted: false };
      for (const item of read(id, saved).attachments ?? []) tx.delete(ATTACHMENTS, item.id);
      trim(id, 1, saved.slices);
      return { deleted: tx.delete(CARDS, id) };
    }
    case "attachment": {
      const id = command.input.id;
      const stored = tx.lookup(ATTACHMENTS, id) as
        | { cardId: string; contentBase64: string }
        | undefined;
      if (!stored) throw new Error("Switchboard attachment not found.");
      const attachment: SwitchboardAttachment | undefined = read(stored.cardId).attachments?.find(
        (item) => item.id === id,
      );
      if (!attachment) throw new Error("Switchboard attachment metadata is missing.");
      return { attachment, contentBase64: stored.contentBase64 };
    }
  }
}
