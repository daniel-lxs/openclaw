const DRAFT_NOTICE_TYPE = "screen-watch.draft";
const MAX_DRAFT_CHARS = 4000;

export type Draft = {
  id: string;
  watchId: string;
  watchName: string;
  agentId: string;
  text: string;
  createdAtMs: number;
};

export type DraftStore = {
  register(key: string, value: Draft): Promise<void>;
  entries(): Promise<Array<{ key: string; value: Draft }>>;
};

export type DraftNotifier = (draft: Draft, notice: DraftNotice) => Promise<boolean>;

export type DraftNotice = {
  type: string;
  text: string;
  data: Record<string, unknown>;
};

export function buildDraftNotice(draft: Draft): DraftNotice {
  // A model wrote this from a stranger's message, and transcripts render markdown. A link
  // or image could make the client fetch a URL carrying private text, so it stays literal.
  const longestRun = Math.max(0, ...(draft.text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const name = draft.watchName.replace(/\s+/g, " ");
  return {
    type: DRAFT_NOTICE_TYPE,
    text: `Draft reply from Screen Watch "${name}". Nothing was sent; send it yourself if you want it.\n\n${fence}\n${draft.text}\n${fence}`,
    data: { draftId: draft.id, watchId: draft.watchId },
  };
}

/** Saving is the end of the line: drafts sit here until the owner copies one. */
export async function saveDraft(params: {
  store: DraftStore;
  notify: DraftNotifier;
  watch: { id: string; name: string; agentId: string };
  text: string;
  now: number;
}): Promise<{ draft: Draft; noticePosted: boolean }> {
  const text = params.text.trim();
  if (!text || text.length > MAX_DRAFT_CHARS) {
    throw new Error(`A draft needs 1 to ${MAX_DRAFT_CHARS} characters`);
  }
  const draft: Draft = {
    id: `${params.watch.id}-${params.now}`,
    watchId: params.watch.id,
    watchName: params.watch.name,
    agentId: params.watch.agentId,
    text,
    createdAtMs: params.now,
  };
  await params.store.register(draft.id, draft);
  // The stored draft is what counts; a session with nowhere to show it loses nothing.
  const noticePosted = await params.notify(draft, buildDraftNotice(draft)).catch(() => false);
  return { draft, noticePosted };
}

export async function listDrafts(store: DraftStore, agentId?: string): Promise<Draft[]> {
  const rows = await store.entries();
  return rows
    .map((row) => row.value)
    .filter((draft) => !agentId || draft.agentId === agentId)
    .toSorted((left, right) => right.createdAtMs - left.createdAtMs);
}
