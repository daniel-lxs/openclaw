import { createHash } from "node:crypto";
import type { ProgressCardStep } from "../../packages/gateway-protocol/src/index.js";

export function assignmentChecklistSignature(stepsJson: string) {
  return createHash("sha256").update(stepsJson).digest("hex");
}

export type AssignmentChecklist = {
  sessionId: string;
  updatedAt: number;
  steps: ProgressCardStep[];
};

export type ProgressCardWrite = {
  markdown?: string;
  steps?: ProgressCardStep[];
  expectedRevision?: number;
  assignmentChecklist?: AssignmentChecklist;
};

export function normalizeProgressCardWrite(input: ProgressCardWrite): ProgressCardWrite {
  return {
    markdown: input.markdown?.trim() ? input.markdown : undefined,
    steps: input.steps && input.steps.length > 0 ? input.steps : undefined,
    expectedRevision: input.expectedRevision,
    assignmentChecklist: input.assignmentChecklist,
  };
}

/** The authored sequential plan and parallel assignment progress have separate writers. */
export function presentProgressCardContent(
  authoredMarkdown: string | undefined,
  steps: ProgressCardStep[] | undefined,
  checklist: ProgressCardStep[] | undefined,
): {
  markdown?: string;
  steps?: ProgressCardStep[];
  stepsSource?: "assignments";
  hasActiveAssignments?: true;
} {
  let markdown = authoredMarkdown;
  if (steps?.length && checklist?.length) {
    const lines = checklist.map(({ step, status }) => {
      const text = step.replace(/[\\`*_{}[\]()<>#!|~]/gu, "\\$&");
      return `- [${status === "completed" ? "x" : " "}] ${text}`;
    });
    markdown = [markdown, ["**Worker assignments**", ...lines].join("\n")]
      .filter(Boolean)
      .join("\n\n");
  }
  const visibleSteps = steps?.length ? steps : checklist;
  return {
    ...(markdown ? { markdown } : {}),
    ...(visibleSteps?.length ? { steps: visibleSteps } : {}),
    ...(!steps?.length && checklist?.length ? { stepsSource: "assignments" } : {}),
    ...(checklist?.some((step) => step.status === "in_progress")
      ? { hasActiveAssignments: true }
      : {}),
  };
}
