export const SWITCHBOARD_COLUMNS = [
  "Parked",
  "Needs my attention",
  "Working",
  "Stalled",
  "Done",
] as const;
export type SwitchboardColumn = (typeof SWITCHBOARD_COLUMNS)[number];
export const SWITCHBOARD_PLUGIN_ID = "daniel-lxs-switchboard";
export const SWITCHBOARD_CHANGED_EVENT = `plugin.${SWITCHBOARD_PLUGIN_ID}.changed`;

export type SwitchboardConversation = { agentId: string; sessionKey: string };
export type SwitchboardReportAction = { id: string; label: string } & (
  | { reply: string; by?: SwitchboardConversation }
  | { url: string }
);
export type SwitchboardAsk = {
  id: string;
  at: number;
  by?: SwitchboardConversation;
  kind: "question" | "merge" | "ship" | "post";
  text: string;
  options?: string[];
  fact?: string;
  answer?: string;
};
export type SwitchboardReport = {
  by: SwitchboardConversation;
  line?: string;
  asks?: SwitchboardAsk[];
  actions?: SwitchboardReportAction[];
  next?: { kind: "try"; url: string } | { kind: "merge_branch" };
  verified?: string[];
};
export type SwitchboardProof = {
  id: string;
  createdAt: number;
  status: "passed" | "failed" | "skipped" | "unknown";
  label?: string;
  command?: string;
  url?: string;
  note?: string;
};
export type SwitchboardAttachment = {
  id: string;
  cardId: string;
  createdAt: number;
  fileName: string;
  byteSize: number;
  mimeType?: string;
  note?: string;
};
export type SwitchboardArtifact = {
  id: string;
  createdAt: number;
  label?: string;
  url?: string;
  path?: string;
  mimeType?: string;
};
export type SwitchboardComment = {
  id: string;
  createdAt: number;
  body: string;
  updatedAt?: number;
};
export type SwitchboardEvent = {
  id: string;
  at: number;
  by?: SwitchboardConversation;
  kind: string;
  column?: SwitchboardColumn;
  fromColumn?: SwitchboardColumn;
  fromStatus?: string;
  toStatus?: string;
  sessionKey?: string;
  runId?: string;
};
export type SwitchboardLink = {
  id: string;
  type: string;
  createdAt: number;
  targetCardId?: string;
  title?: string;
  url?: string;
};
export type SwitchboardWorker = {
  agentId: string;
  label?: string;
  sessionKey: string;
  sessionId?: string;
  runId?: string;
  reportedRunId?: string;
  cwd?: string;
  worktree?: { id: string; branch: string; path: string; baseCommit?: string };
};

export type SwitchboardFollowUp = {
  revision: number;
  heard: number;
  to: SwitchboardConversation;
};

export type SwitchboardCard = {
  /** Linked worker runs still expected to report to this card. */
  runs?: Record<string, string>;
  workers?: SwitchboardWorker[];
  linkedBy?: Record<string, SwitchboardConversation>;
  followUp?: SwitchboardFollowUp;
  id: string;
  title: string;
  notes?: string;
  column: SwitchboardColumn;
  position: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  sessionKeys: string[];
  priority?: "low" | "normal" | "high" | "urgent";
  labels?: string[];
  sourceUrl?: string;
  report?: SwitchboardReport;
  comments?: SwitchboardComment[];
  proof?: SwitchboardProof[];
  artifacts?: SwitchboardArtifact[];
  attachments?: SwitchboardAttachment[];
  links?: SwitchboardLink[];
  events?: SwitchboardEvent[];
};
export type SwitchboardCardList = {
  cards: SwitchboardCard[];
  orchestrator?: SwitchboardConversation;
  needsWorker?: boolean;
};
export type SwitchboardAttachmentPayload = {
  attachment: SwitchboardAttachment;
  contentBase64: string;
};
export type SwitchboardSnapshot = {
  cards: SwitchboardCard[];
  attachments: SwitchboardAttachmentPayload[];
  sourceRecords?: { id: string; record: Record<string, unknown> }[];
};
