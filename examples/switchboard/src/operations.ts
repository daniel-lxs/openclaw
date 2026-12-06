import type {
  SwitchboardAsk,
  SwitchboardAttachmentPayload,
  SwitchboardCard,
  SwitchboardColumn,
  SwitchboardConversation,
  SwitchboardProof,
  SwitchboardReport,
  SwitchboardWorker,
} from "./contract.js";

export type CardEdit = Partial<
  Pick<
    SwitchboardCard,
    "title" | "notes" | "column" | "sessionKeys" | "priority" | "labels" | "sourceUrl" | "position"
  >
>;
export type ReportEdit = {
  line?: string;
  actions?: ({ label: string; reply: string } | { label: string; url: string })[];
  asks?: Pick<SwitchboardAsk, "kind" | "text" | "options" | "fact">[];
  withdraw?: string[];
  verified?: string[];
  next?: NonNullable<SwitchboardReport["next"]> | { kind: "none" };
  column?: SwitchboardColumn;
  sessionKeys?: string[];
};
export type CardMutation =
  | { kind: "create"; fields: CardEdit & { title: string }; by?: SwitchboardConversation }
  | { kind: "update"; id: string; fields: CardEdit; by?: SwitchboardConversation }
  | { kind: "report"; id: string; fields: ReportEdit; by: SwitchboardConversation }
  | { kind: "assign"; id: string; worker: SwitchboardWorker; by?: SwitchboardConversation }
  | { kind: "run"; id: string; sessionKey: string; runId: string }
  | { kind: "stopped"; id: string; sessionKey: string; runId: string; note: string; ended: boolean }
  | { kind: "heard"; id: string; revision: number }
  | { kind: "answer"; id: string; answers: { id: string; answer: string }[] }
  | { kind: "archive"; id: string; archived: boolean }
  | { kind: "comment"; id: string; body: string }
  | ({ kind: "proof"; id: string } & ProofInput)
  | ({
      kind: "result";
      id?: string;
      sessionKey: string;
      runId?: string;
      note: string;
    } & Partial<ProofInput>);
export type ProofInput = {
  proof: Omit<SwitchboardProof, "id" | "createdAt">;
  file?: { fileName: string; mimeType: string; bytes: Uint8Array; copyNote?: string };
};
export type SwitchboardOperations = {
  list: {
    input: { includeArchived?: boolean; column?: SwitchboardColumn };
    output: SwitchboardCard[];
  };
  read: { input: { id: string }; output: SwitchboardCard };
  mutate: { input: CardMutation; output: SwitchboardCard };
  delete: { input: { id: string }; output: { deleted: boolean } };
  attachment: { input: { id: string }; output: SwitchboardAttachmentPayload | null };
};
