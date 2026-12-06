import { randomUUID } from "node:crypto";
import type { SwitchboardAttachment, SwitchboardCard } from "./contract.js";
import type { CardMutation, ProofInput, SwitchboardOperations } from "./operations.js";
import { editReport } from "./report.js";

/** One store transaction owns the card and any proof bytes it records. */
export function createCardOperations(records: {
  read: (id: string) => SwitchboardCard;
  all: () => SwitchboardCard[];
  save: (card: SwitchboardCard, creating: boolean) => void;
  storeBytes: (attachment: SwitchboardAttachment, bytes: Uint8Array) => void;
}) {
  function addProof(card: SwitchboardCard, { proof, file }: ProofInput, now: number) {
    (card.proof ??= []).push({ id: randomUUID(), createdAt: now, ...proof });
    if (file) {
      const attachment: SwitchboardAttachment = {
        id: randomUUID(),
        cardId: card.id,
        createdAt: now,
        fileName: file.fileName,
        mimeType: file.mimeType,
        byteSize: file.bytes.byteLength,
        note: [proof.label, file.copyNote].filter(Boolean).join(" ") || undefined,
      };
      records.storeBytes(attachment, file.bytes);
      (card.attachments ??= []).push(attachment);
    }
  }

  function linkedCard(sessionKey: string) {
    const linked = list({}).filter((card) => card.linkedBy?.[sessionKey]);
    if (linked.length !== 1) {
      throw new Error(
        linked.length
          ? `This conversation works on several cards. Give the card ID: ${linked.map((card) => `${card.id} (${card.title})`).join(", ")}.`
          : "This conversation is not linked to a Switchboard card.",
      );
    }
    return linked[0]!;
  }

  function list({ includeArchived, column }: SwitchboardOperations["list"]["input"]) {
    return records
      .all()
      .filter(
        (card) => (includeArchived || !card.archivedAt) && (!column || column === card.column),
      )
      .toSorted(
        (a, b) => a.position - b.position || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
  }

  function mutate(input: CardMutation): SwitchboardCard {
    const now = Date.now();
    if (input.kind === "create") {
      const card: SwitchboardCard = {
        ...input.fields,
        id: randomUUID(),
        column: input.fields.column ?? "Parked",
        sessionKeys: [...new Set(input.fields.sessionKeys)],
        position: input.fields.position ?? now,
        createdAt: now,
        updatedAt: now,
      };
      records.save(card, true);
      return card;
    }
    const card =
      input.kind === "result" && !input.id
        ? linkedCard(input.sessionKey)
        : records.read(input.id ?? "");
    const oldColumn = card.column;
    switch (input.kind) {
      case "update":
        Object.assign(card, input.fields);
        break;
      case "report": {
        const { column, sessionKeys } = input.fields;
        if (column !== undefined) {
          card.column = column;
        }
        if (sessionKeys !== undefined) {
          card.sessionKeys = sessionKeys;
        }
        card.report = editReport(card.report, input.fields, input.by, now);
        break;
      }
      case "answer":
        for (const { id, answer } of input.answers) {
          const ask = card.report?.asks?.find((item) => item.id === id);
          if (ask) {
            ask.answer = answer;
          }
        }
        break;
      case "assign": {
        const { worker } = input;
        const existing = card.workers?.find(
          (item) => item.agentId === worker.agentId && item.label === worker.label,
        );
        if (card.archivedAt && !(existing && worker.runId)) {
          throw new Error("Restore the card before assigning a worker.");
        }
        if (existing) {
          if (existing.runId && worker.runId && existing.runId !== worker.runId) {
            throw new Error("This assignment already has a different run.");
          }
          if (worker.runId && existing.sessionKey !== worker.sessionKey) {
            const prior = existing.sessionKey;
            card.sessionKeys = card.sessionKeys.filter((key) => key !== prior);
            if (card.linkedBy?.[prior]) {
              card.linkedBy[worker.sessionKey] = card.linkedBy[prior];
            }
          }
          if (worker.runId) {
            Object.assign(existing, worker);
          }
        } else {
          (card.workers ??= []).push(worker);
        }
        card.sessionKeys.push(existing?.sessionKey ?? worker.sessionKey);
        break;
      }
      case "archive":
        if (input.archived) {
          card.archivedAt = card.archivedAt ?? now;
        } else {
          delete card.archivedAt;
        }
        break;
      case "comment":
        (card.comments ??= []).push({ id: randomUUID(), createdAt: now, body: input.body });
        break;
      case "proof":
        addProof(card, input, now);
        break;
      case "result": {
        const to = card.linkedBy?.[input.sessionKey];
        if (!to) {
          throw new Error("Only a worker linked to this card can add to its result.");
        }
        if (!input.proof && card.comments?.at(-1)?.body === input.note) {
          return card;
        }
        (card.comments ??= []).push({ id: randomUUID(), createdAt: now, body: input.note });
        if (input.proof) {
          addProof(card, { proof: input.proof, file: input.file }, now);
        }
        card.followUp = {
          revision: (card.followUp?.revision ?? 0) + 1,
          heard: card.followUp?.heard ?? 0,
          to,
        };
        break;
      }
      case "heard":
        if (card.followUp) {
          card.followUp.heard = Math.max(
            card.followUp.heard,
            Math.min(input.revision, card.followUp.revision),
          );
        }
        break;
    }
    card.sessionKeys = [...new Set(card.sessionKeys)];
    const by = "by" in input ? input.by : undefined;
    const linkedBy = Object.fromEntries(
      card.sessionKeys.flatMap((key) => {
        const to = card.linkedBy?.[key] ?? (key !== by?.sessionKey ? by : undefined);
        return to ? [[key, to]] : [];
      }),
    );
    card.linkedBy = Object.keys(linkedBy).length ? linkedBy : undefined;
    if (card.column !== oldColumn) {
      (card.events ??= []).push({
        id: randomUUID(),
        kind: "placed",
        at: now,
        fromColumn: oldColumn,
        column: card.column,
      });
    }
    card.updatedAt = Math.max(now, card.updatedAt + 1);
    records.save(card, false);
    return card;
  }

  return { list, mutate };
}
