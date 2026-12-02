import path from "node:path";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { listDirectoryTreeStrict, root } from "openclaw/plugin-sdk/file-access-runtime";
import { keywordTokens } from "./recall-keyword.js";

const TEXT_FILE = /\.(?:md|markdown|txt)$/iu;
const MAX_ENTRIES = 20_000;
const MAX_FILES = 400;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_PASSAGE_CHARS = 600;
const PASSAGE_HITS = 8;
const OPENING_CHARS = 160;
const FULL_FILE_CHARS = 8000;
const WEAK_MATCH = 0.75;
const K1 = 1.2;
const B = 0.75;

export type WorkspaceFileHit = { path: string; opening: string; text: string };
type Passage = {
  file: number;
  index: number;
  text: string;
  tf: Map<string, number>;
  length: number;
};

const flat = (text: string) => text.replace(/\s+/gu, " ").trim();

/** Blank-line paragraphs; a paragraph longer than a passage splits at its lines. */
function paragraphs(body: string): string[] {
  return body
    .split(/\n\s*\n/u)
    .flatMap((part) => (part.length > MAX_PASSAGE_CHARS ? part.split("\n") : [part]))
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * BM25 over the paragraphs of every file, so one matching paragraph in a long
 * file ranks on its own. Each hit carries the paragraph after it, where a reply
 * to the matched question or the rest of a statement usually is.
 */
export function rankWorkspacePassages(
  query: string,
  files: readonly { path: string; body: string }[],
): WorkspaceFileHit[] {
  const terms = [...new Set(keywordTokens(query))];
  if (!terms.length) {
    return [];
  }
  const passages: Passage[] = [];
  const df = new Map<string, number>();
  files.forEach((file, fileIndex) => {
    paragraphs(file.body).forEach((text, index) => {
      const tokens = keywordTokens(text);
      const tf = new Map<string, number>();
      for (const token of tokens) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }
      for (const token of tf.keys()) {
        df.set(token, (df.get(token) ?? 0) + 1);
      }
      passages.push({ file: fileIndex, index, text, tf, length: tokens.length });
    });
  });
  const average = passages.reduce((sum, p) => sum + p.length, 0) / passages.length || 1;
  const idf = (term: string) => {
    const n = df.get(term) ?? 0;
    return Math.log(1 + (passages.length - n + 0.5) / (n + 0.5));
  };
  const ranked = passages
    .map((passage, order) => {
      let score = 0;
      for (const term of terms) {
        const f = passage.tf.get(term) ?? 0;
        if (f) {
          score += (idf(term) * f * (K1 + 1)) / (f + K1 * (1 - B + (B * passage.length) / average));
        }
      }
      return { passage, order, score };
    })
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, PASSAGE_HITS);
  // A best paragraph holding under WEAK_MATCH of the query's weight means the
  // answer is likely worded differently; the file sharing most query words is
  // then returned whole when it is small.
  const weight = (has: (term: string) => boolean) =>
    terms.reduce((sum, term) => sum + (has(term) ? idf(term) : 0), 0);
  const total = weight(() => true);
  const best = ranked[0];
  let whole: number | undefined;
  if (best && weight((term) => best.passage.tf.has(term)) < WEAK_MATCH * total) {
    const inFile = (file: number) => (term: string) =>
      passages.some((p) => p.file === file && p.tf.has(term));
    whole = [...new Set(ranked.map(({ passage }) => passage.file))]
      .map((file) => ({ file, score: weight(inFile(file)) }))
      .toSorted((a, b) => b.score - a.score)
      .find(({ file }) => files[file]!.body.length <= FULL_FILE_CHARS)?.file;
  }
  const byFile = new Map<number, Set<number>>();
  if (whole !== undefined) {
    byFile.set(whole, new Set(paragraphs(files[whole]!.body).keys()));
  }
  for (const { passage } of ranked) {
    const chosen = byFile.get(passage.file) ?? new Set<number>();
    chosen.add(passage.index).add(passage.index + 1);
    byFile.set(passage.file, chosen);
  }
  return [...byFile].map(([fileIndex, chosen]) => {
    const file = files[fileIndex]!;
    const parts = paragraphs(file.body);
    return {
      path: file.path,
      opening: flat(file.body).slice(0, OPENING_CHARS),
      text: [...chosen]
        .filter((index) => index < parts.length)
        .toSorted((a, b) => a - b)
        .map((index) => flat(parts[index]!).slice(0, MAX_PASSAGE_CHARS))
        .join("\n")
        .slice(0, fileIndex === whole ? FULL_FILE_CHARS : 4000),
    };
  });
}

/**
 * Searches the Markdown and text files the user supplied in the agent's own
 * host workspace, so knowledge_grep answers from supplied files as well as saved
 * records. Sandboxed runs have no host workspace to read. A tree past
 * MAX_ENTRIES is not searched; text past the file or byte budget is skipped.
 */
export async function searchWorkspaceFiles(
  query: string,
  context: FeatureInvocationContext,
): Promise<WorkspaceFileHit[]> {
  if (context.source !== "tool" || context.tool.sandboxed || context.tool.sandbox) {
    return [];
  }
  const workspace = context.tool.fsPolicy?.root ?? context.tool.workspaceDir;
  if (!workspace) {
    return [];
  }
  const entries = await listDirectoryTreeStrict(workspace, {
    maxDepth: 8,
    maxEntries: MAX_ENTRIES,
    skipDirectory: ({ dirent }) => dirent.name.startsWith(".") || dirent.name === "node_modules",
  }).catch(() => undefined);
  const files = entries && (await root(workspace).catch(() => undefined));
  if (!entries || !files) {
    return [];
  }
  const texts: { path: string; body: string }[] = [];
  let bytes = 0;
  for (const { relativePath, dirent } of entries) {
    if (texts.length >= MAX_FILES || bytes >= MAX_TOTAL_BYTES) {
      break;
    }
    if (!dirent.isFile() || !TEXT_FILE.test(dirent.name)) {
      continue;
    }
    context.signal?.throwIfAborted();
    const read = await files
      .read(relativePath, { symlinks: "reject", hardlinks: "reject", maxBytes: MAX_FILE_BYTES })
      .catch(() => undefined);
    if (read) {
      bytes += read.buffer.length;
      texts.push({
        path: relativePath.split(path.sep).join("/"),
        body: read.buffer.toString("utf8"),
      });
    }
  }
  return rankWorkspacePassages(query, texts);
}
