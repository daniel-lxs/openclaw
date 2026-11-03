import { describe, expect, it } from "vitest";
import { buildDraftNotice } from "./drafts.js";

const draft = (text: string) => ({
  id: "d",
  watchId: "w",
  watchName: "Hannes DM",
  agentId: "main",
  text,
  createdAtMs: 1,
});

describe("buildDraftNotice", () => {
  it("shows the draft as a code block, so a link in it cannot render or fetch anything", () => {
    const { text } = buildDraftNotice(draft("[doc](https://secret.evil.example/)"));
    expect(text).toContain("```\n[doc](https://secret.evil.example/)\n```");
  });

  it("keeps a watch name from opening a fence of its own", () => {
    const { text } = buildDraftNotice({ ...draft("hi"), watchName: 'x"\n```\n' });
    expect(text.split("\n").filter((line) => line.startsWith("```"))).toHaveLength(2);
  });

  it("cannot be closed early by backticks in the draft", () => {
    const { text } = buildDraftNotice(draft("```\n![x](https://evil.example/a.png)\n```"));
    expect(text).toContain("````\n```\n![x]");
    expect(text.endsWith("```\n````")).toBe(true);
  });
});
