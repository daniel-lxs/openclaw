import type { SessionActorMemoryState } from "../config/sessions/session-actor-memory-state.js";
import type { SessionActorMemoryStorageContext } from "../config/sessions/session-actor-memory-storage-context.js";
import {
  assignmentChecklistSignature,
  normalizeProgressCardWrite,
  presentProgressCardContent,
} from "./progress-card-values.js";
import type {
  SessionActorMemoryProgressCard,
  SessionActorProgressCardCommand,
} from "./session-actor-progress-card-contract.js";

function presentCard(sessionKey: string, card: SessionActorMemoryProgressCard | undefined) {
  if (!card || (!card.markdown && !card.steps?.length && !card.assignmentSteps?.length)) {
    return null;
  }
  return {
    sessionKey,
    revision: card.revision,
    updatedAt: card.updatedAt,
    ...presentProgressCardContent(card.markdown, card.steps, card.assignmentSteps),
  };
}

export function readSessionActorProgressCard(
  context: SessionActorMemoryStorageContext,
  sessionKey: string,
) {
  return presentCard(sessionKey, context.get(sessionKey)?.progressCard);
}

export function clearSessionActorProgressCardForReset(state: SessionActorMemoryState): boolean {
  if (!state.progressCard) {
    return false;
  }
  state.progressCard = { revision: state.progressCard.revision + 1, updatedAt: Date.now() };
  return true;
}

export function executeSessionActorProgressCardCommand(
  context: SessionActorMemoryStorageContext,
  command: SessionActorProgressCardCommand,
) {
  const { sessionKey } = command.input;
  if (!context.get(sessionKey)?.hot.entry) {
    throw new Error(`progress-card session not found: ${sessionKey}`);
  }
  const state = context.edit(sessionKey);
  if (command.type === "progressCard.clearForReset") {
    return clearSessionActorProgressCardForReset(state);
  }
  const input = normalizeProgressCardWrite(command.input);
  const current = state.progressCard;
  if (input.assignmentChecklist) {
    const { sessionId, steps, updatedAt } = input.assignmentChecklist;
    if (state.hot.entry?.sessionId !== sessionId) {
      return { card: null, changed: false };
    }
    const signature = assignmentChecklistSignature(JSON.stringify(steps));
    if (
      (!current?.assignmentSignature && !steps.length) ||
      current?.assignmentSignature === signature ||
      (current?.assignmentUpdatedAt !== undefined && current.assignmentUpdatedAt > updatedAt)
    ) {
      return { card: presentCard(sessionKey, current), changed: false };
    }
    state.progressCard = {
      ...current,
      revision: (current?.revision ?? 0) + 1,
      updatedAt: Date.now(),
      assignmentSteps: structuredClone(steps),
      assignmentSignature: signature,
      assignmentUpdatedAt: updatedAt,
    };
    return { card: presentCard(sessionKey, state.progressCard) };
  }
  if (!input.markdown && !input.steps) {
    if (
      input.expectedRevision !== undefined &&
      (current?.revision !== input.expectedRevision || !presentCard(sessionKey, current))
    ) {
      return { card: presentCard(sessionKey, current) };
    }
    clearSessionActorProgressCardForReset(state);
    if (current?.assignmentSignature && state.progressCard) {
      state.progressCard.assignmentSignature = current.assignmentSignature;
      state.progressCard.assignmentUpdatedAt = current.assignmentUpdatedAt;
    }
    return { cleared: true as const };
  }
  state.progressCard = {
    revision: (current?.revision ?? 0) + 1,
    updatedAt: Date.now(),
    assignmentSteps: current?.assignmentSteps,
    assignmentSignature: current?.assignmentSignature,
    assignmentUpdatedAt: current?.assignmentUpdatedAt,
    ...(input.markdown ? { markdown: input.markdown } : {}),
    ...(input.steps ? { steps: structuredClone(input.steps) } : {}),
  };
  return { card: presentCard(sessionKey, state.progressCard) };
}
