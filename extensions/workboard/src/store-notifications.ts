import type {
  WorkboardAutomation,
  WorkboardCard,
  WorkboardFollow,
  WorkboardReport,
  WorkboardNotification,
  WorkboardNotificationSubscription,
} from "@openclaw/workboard-contract";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import {
  assignmentRunPatch,
  stopAssignmentAttempts,
  type AssignmentRunObservation,
} from "./assignment-attempts.js";
import { cardRunId, cardSessionKey, compareNotifications } from "./store-card-helpers.js";
import type {
  WorkboardCardPatch,
  WorkboardNotificationEventsInput,
  WorkboardNotificationListOptions,
  WorkboardNotificationSubscribeInput,
} from "./store-inputs.js";
import { normalizeBoardId, normalizeBoundedString } from "./store-normalizers.js";
import { normalizeNotificationSubscription } from "./store-notification-subscription.js";
import { WorkboardWorkflowStore } from "./store-workflow.js";

export class WorkboardNotificationStore extends WorkboardWorkflowStore {
  async recordAssignmentRun(observation: AssignmentRunObservation, cardId?: string) {
    return await this.enqueueMutation(async () => {
      const cards = cardId
        ? [await this.requireCard(cardId)]
        : await this.listSessionCards(observation.sessionKey);
      let updated = false;
      for (const card of cards) {
        const patch = assignmentRunPatch(card, observation);
        if (patch) {
          await this.updateCard(card, patch, {
            ownsAssignmentAttempts: true,
            event: {
              kind:
                observation.status === "queued"
                  ? "attempt_accepted"
                  : observation.status === "running"
                    ? "attempt_started"
                    : "attempt_updated",
              sessionKey: observation.sessionKey,
              runId: observation.runId,
            },
            eventAt: observation.at,
          });
          updated = true;
        }
      }
      return updated;
    });
  }

  async updateFollow(
    id: string,
    next: (card: WorkboardCard) => WorkboardFollow | null | undefined,
    link: Pick<WorkboardCardPatch, "sessionKey" | "runId"> = {},
    assignment?: WorkboardAutomation["assignment"],
    stoppedWorker?: string,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const card = await this.requireCard(id);
      const follow = next(card);
      if (follow === undefined) {
        return card;
      }
      const previousWorker = cardSessionKey(card);
      // A replacement is followed before its send. The prior run remains in the attempt history.
      const patch: WorkboardCardPatch =
        previousWorker && link.sessionKey && previousWorker !== link.sessionKey
          ? { runId: null, execution: null, ...link }
          : link;
      const retired =
        stoppedWorker ??
        (assignment && previousWorker !== assignment.workerSessionKey ? previousWorker : undefined);
      if (retired && card.metadata?.automation?.assignment?.workerSessionKey === retired) {
        if (stoppedWorker && card.status === "running") {
          patch.status = "blocked";
        } else if (
          !stoppedWorker &&
          (card.status === "running" ||
            (card.status === "blocked" &&
              card.metadata.lifecycleStatusSourceUpdatedAt !== undefined))
        ) {
          patch.status = "ready";
        }
        const now = Math.max(Date.now(), card.updatedAt);
        const attempts = stopAssignmentAttempts(card, retired, now);
        if (attempts || patch.status === "blocked") {
          patch.metadata = {
            ...(attempts ? { attempts } : {}),
            ...(patch.status === "blocked" ? { lifecycleStatusSourceUpdatedAt: now } : {}),
          };
        }
        if (stoppedWorker && card.execution?.status === "running") {
          patch.execution = { ...card.execution, status: "idle", updatedAt: Date.now() };
        }
      }
      // A follow can name a queued input. The lifecycle owner changes the current
      // physical run only when that input actually starts.
      if (
        !assignment &&
        card.metadata?.automation?.assignment?.workerSessionKey === link.sessionKey &&
        link.sessionKey
      ) {
        delete patch.runId;
      }
      return await this.updateCard(card, patch, {
        automationFollow: follow,
        assignment,
        ...(retired && { ownsAssignmentAttempts: true }),
      });
    });
  }

  async updateReport(
    id: string,
    next: (card: WorkboardCard) => WorkboardReport,
    patch: (card: WorkboardCard) => Pick<WorkboardCardPatch, "status"> = () => ({}),
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const card = await this.requireCard(id);
      return await this.updateCard(card, patch(card), { automationReport: next(card) });
    });
  }

  async subscribeNotifications(
    input: WorkboardNotificationSubscribeInput,
  ): Promise<WorkboardNotificationSubscription> {
    return await this.enqueueMutation(async () => {
      const subscription = normalizeNotificationSubscription(input);
      await this.subscriptionStore.register(subscription.id, { version: 1, subscription });
      return subscription;
    });
  }

  async listNotificationSubscriptions(
    input: WorkboardNotificationListOptions = {},
  ): Promise<{ subscriptions: WorkboardNotificationSubscription[] }> {
    const boardId = normalizeBoardId(input.boardId);
    const cardId = normalizeBoundedString(input.cardId, undefined, 120, "card id");
    const subscriptions = (await this.subscriptionStore.entries({ boardId, cardId }))
      .map(({ value }) => value.subscription)
      .filter((subscription) => !cardId || subscription.cardId === cardId)
      .toSorted((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return { subscriptions };
  }

  async deleteNotificationSubscription(id: string): Promise<{ deleted: boolean }> {
    return await this.enqueueMutation(async () => ({
      deleted: await this.subscriptionStore.delete(id.trim()),
    }));
  }

  async notificationEvents(input: WorkboardNotificationEventsInput = {}): Promise<{
    subscription?: WorkboardNotificationSubscription;
    events: WorkboardNotification[];
  }> {
    const subscriptionId = normalizeBoundedString(
      input.subscriptionId,
      undefined,
      120,
      "subscription id",
    );
    const boardId = normalizeBoardId(input.boardId);
    const cardId = normalizeBoundedString(input.cardId, undefined, 120, "card id");
    const limit = resolveIntegerOption(input.limit, 50, { min: 1, max: 200 });
    const subscriptionEntry = subscriptionId
      ? await this.subscriptionStore.lookup(subscriptionId)
      : undefined;
    if (subscriptionId && !subscriptionEntry?.subscription) {
      throw new Error(`notification subscription not found: ${subscriptionId}`);
    }
    const subscription = subscriptionEntry?.subscription;
    const effectiveCardId = subscription?.cardId ?? cardId;
    const effectiveBoardId = effectiveCardId ? undefined : (subscription?.boardId ?? boardId);
    const effectiveSessionKey = subscription?.sessionKey;
    const effectiveRunId = subscription?.runId;
    const events: WorkboardNotification[] = [];
    const selectedCard = effectiveCardId ? await this.get(effectiveCardId) : undefined;
    const cards = effectiveCardId
      ? selectedCard
        ? [selectedCard]
        : []
      : await this.list({ boardId: effectiveBoardId });
    for (const card of cards) {
      if (card.metadata?.archivedAt || (effectiveCardId && card.id !== effectiveCardId)) {
        continue;
      }
      const stale = card.metadata?.stale;
      const notifications = [
        ...(card.metadata?.notifications ?? []),
        ...(stale
          ? [
              {
                id: `stale:${card.id}:${stale.detectedAt}`,
                kind: "stale" as const,
                createdAt: stale.detectedAt,
                sequence: stale.detectedAt * 1000,
                message: stale.reason,
                ...(cardSessionKey(card) ? { sessionKey: cardSessionKey(card) } : {}),
                ...(cardRunId(card) ? { runId: cardRunId(card) } : {}),
              },
            ]
          : []),
      ];
      for (const event of notifications) {
        const eventSessionKey = event.sessionKey ?? cardSessionKey(card);
        const eventRunId = event.runId ?? cardRunId(card);
        if (effectiveSessionKey && eventSessionKey !== effectiveSessionKey) {
          continue;
        }
        if (effectiveRunId && eventRunId !== effectiveRunId) {
          continue;
        }
        if (subscription?.eventKinds?.length && !subscription.eventKinds.includes(event.kind)) {
          continue;
        }
        // Cursor advancement must use the same mixed-sequence ordering as
        // event delivery or valid same-millisecond notifications disappear.
        if (
          subscription?.lastEventAt !== undefined &&
          compareNotifications(event, {
            id: subscription.lastEventId ?? "",
            kind: event.kind,
            createdAt: subscription.lastEventAt,
            ...(subscription.lastEventSequence !== undefined
              ? { sequence: subscription.lastEventSequence }
              : {}),
            message: "",
          }) <= 0
        ) {
          continue;
        }
        events.push(event);
      }
    }
    const sorted = events.toSorted(compareNotifications).slice(0, limit);
    return { ...(subscription ? { subscription } : {}), events: sorted };
  }

  async advanceNotificationEvents(input: WorkboardNotificationEventsInput = {}): Promise<{
    subscription?: WorkboardNotificationSubscription;
    events: WorkboardNotification[];
  }> {
    const subscriptionId = normalizeBoundedString(
      input.subscriptionId,
      undefined,
      120,
      "subscription id",
    );
    if (!subscriptionId) {
      throw new Error("subscriptionId is required to advance notification events.");
    }
    return await this.enqueueMutation(async () => {
      const result = await this.notificationEvents({ ...input, subscriptionId });
      if (!result.subscription || !result.events.length) {
        return result;
      }
      const last = result.events.at(-1)!;
      const lastSequence = last.sequence;
      const subscription: WorkboardNotificationSubscription = {
        ...result.subscription,
        lastEventAt: last.createdAt,
        lastEventId: last.id,
        ...(lastSequence !== undefined ? { lastEventSequence: lastSequence } : {}),
        updatedAt: Date.now(),
      };
      delete subscription.deliveredEventIds;
      if (lastSequence === undefined) {
        delete subscription.lastEventSequence;
      }
      await this.subscriptionStore.register(subscription.id, {
        version: 1,
        subscription,
      });
      return { subscription, events: result.events };
    });
  }
}
