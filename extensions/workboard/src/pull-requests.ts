import type { WorkboardCard, WorkboardPullRequest } from "@openclaw/workboard-contract";
import { workboardCardPullRequestUrls } from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardStore } from "./store.js";

const GH_TIMEOUT_MS = 30_000;
const VIEW_FIELDS =
  "title,state,isDraft,mergeable,mergeStateStatus,headRefOid,statusCheckRollup,url";

export type RunGh = (args: string[]) => Promise<string>;

const runGh: RunGh = async (args) => {
  const result = await runCommandWithTimeout(["gh", ...args], {
    timeoutMs: GH_TIMEOUT_MS,
    env: { GH_PROMPT_DISABLED: "1" },
  }).catch((error: unknown) => {
    throw (error as { code?: string }).code === "ENOENT"
      ? new Error(
          "The GitHub command line tool (gh) is not installed where OpenClaw runs. Install it and run gh auth login.",
        )
      : error;
  });
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || `GitHub did not answer (${result.termination ?? result.code}).`,
    );
  }
  return result.stdout;
};

function countChecks(rollup: unknown) {
  const checks = { passed: 0, failed: 0, pending: 0 };
  for (const entry of Array.isArray(rollup) ? rollup : []) {
    const check = asNonArrayRecord(entry);
    const outcome = check.conclusion || check.state || check.status;
    if (outcome === "SUCCESS" || outcome === "NEUTRAL" || outcome === "SKIPPED") {
      checks.passed += 1;
    } else if (
      outcome === "PENDING" ||
      outcome === "EXPECTED" ||
      outcome === "QUEUED" ||
      outcome === "IN_PROGRESS" ||
      outcome === "WAITING" ||
      outcome === "REQUESTED"
    ) {
      checks.pending += 1;
    } else {
      checks.failed += 1;
    }
  }
  return checks;
}

/** Mirrors the merge states the core GitHub action accepts; anything else has no Land button. */
function landBlocker(view: Record<string, unknown>): WorkboardPullRequest["blocker"] {
  if (view.isDraft) {
    return "draft";
  }
  if (view.mergeable === "CONFLICTING" || view.mergeStateStatus === "DIRTY") {
    return "conflicts";
  }
  if (view.mergeStateStatus === "BEHIND") {
    return "behind";
  }
  if (view.mergeStateStatus === "BLOCKED") {
    return "blocked";
  }
  if (
    view.mergeable !== "MERGEABLE" ||
    !["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(String(view.mergeStateStatus))
  ) {
    return "checking";
  }
  return undefined;
}

async function readPullRequest(url: string, gh: RunGh): Promise<WorkboardPullRequest> {
  const view = asNonArrayRecord(JSON.parse(await gh(["pr", "view", url, "--json", VIEW_FIELDS])));
  const state = view.state === "MERGED" ? "merged" : view.state === "CLOSED" ? "closed" : "open";
  const blocker = state === "open" ? landBlocker(view) : undefined;
  return {
    url,
    title: typeof view.title === "string" ? view.title : "",
    state,
    head: typeof view.headRefOid === "string" ? view.headRefOid : "",
    checks: countChecks(view.statusCheckRollup),
    ...(blocker ? { blocker } : {}),
  };
}

export async function readCardPullRequests(
  card: WorkboardCard,
  gh: RunGh = runGh,
): Promise<Array<WorkboardPullRequest | { url: string; error: string }>> {
  return await Promise.all(
    workboardCardPullRequestUrls(card).map((url) =>
      readPullRequest(url, gh).catch((error: unknown) => ({
        url,
        error: formatErrorMessage(error),
      })),
    ),
  );
}

/** Rebase merges are never used: GitHub rewrites those commits without a signature. */
async function mergeFlag(url: string, gh: RunGh) {
  const parts = url.split("/");
  const settings = asNonArrayRecord(JSON.parse(await gh(["api", `repos/${parts[3]}/${parts[4]}`])));
  if (settings.allow_squash_merge !== false) {
    return "--squash";
  }
  if (settings.allow_merge_commit !== false) {
    return "--merge";
  }
  throw new Error("This repository only allows rebase merges. Merge it on GitHub.");
}

/**
 * Land or close one pull request the card links to. The card leaves the view once none of
 * its pull requests is still open.
 */
export async function finishCardPullRequest(params: {
  store: WorkboardStore;
  cardId: string;
  url: string;
  action: "land" | "close";
  /** Head commit the person was shown; required to land. */
  head?: string;
  /** Merge decision whose Land button the person selected. */
  askId?: string;
  assertCurrent?: () => void;
  gh?: RunGh;
}): Promise<{ outcome: "merged" | "closed" | "queued"; removed: boolean }> {
  const { store, cardId, url, action, gh = runGh } = params;
  const card = await store.get(cardId);
  if (!card || card.metadata?.archivedAt) {
    throw new Error("This item is already gone. Refresh the page.");
  }
  const mergeAsks =
    card.metadata?.automation?.report?.asks?.filter((ask) => ask.kind === "merge") ?? [];
  if (card.status !== "done" && card.status !== "review" && !mergeAsks.length) {
    throw new Error("This work is not finished yet.");
  }
  const urls = workboardCardPullRequestUrls(card);
  if (!urls.includes(url)) {
    throw new Error("That pull request is no longer linked to this item. Refresh the page.");
  }
  const selectedAsk = params.askId
    ? mergeAsks.find((ask) => ask.id === params.askId)
    : urls.length === 1 && mergeAsks.length === 1
      ? mergeAsks[0]
      : undefined;
  if (params.askId && !selectedAsk) {
    throw new Error("That merge decision has changed. Refresh the page.");
  }
  let pull = await readPullRequest(url, gh);
  if (pull.state === "open") {
    let args: string[];
    if (action === "land") {
      if (pull.head !== params.head) {
        throw new Error("The pull request changed since you looked. Check it again, then land.");
      }
      if (pull.blocker) {
        throw new Error("GitHub does not report this pull request ready to merge.");
      }
      args = ["pr", "merge", url, await mergeFlag(url, gh), "--match-head-commit", pull.head];
    } else {
      args = ["pr", "close", url];
    }
    params.assertCurrent?.();
    // A failed or timed-out command may still have taken effect, so GitHub decides.
    const failure = await gh(args).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error : new Error(formatErrorMessage(error))),
    );
    pull = await readPullRequest(url, gh);
    if (pull.state === "open") {
      if (failure) {
        throw failure;
      }
      return { outcome: "queued", removed: false };
    }
  } else if (action === "land" && pull.state === "closed") {
    throw new Error("This pull request was closed without merging.");
  }
  let latest = card;
  if (selectedAsk) {
    latest = await store.updateReport(cardId, (current) => {
      const report = current.metadata!.automation!.report!;
      return { ...report, asks: report.asks?.filter((ask) => ask.id !== selectedAsk.id) };
    });
  }
  if (
    (latest.status !== "done" && latest.status !== "review") ||
    latest.metadata?.automation?.report?.asks?.length
  ) {
    return { outcome: pull.state === "merged" ? "merged" : "closed", removed: false };
  }
  const others = await Promise.all(
    workboardCardPullRequestUrls(latest)
      .filter((other) => other !== url)
      .map((other) => readPullRequest(other, gh)),
  );
  const removed = others.every((other) => other.state !== "open");
  if (removed) {
    await store.archive(cardId, true, { expectedUpdatedAt: latest.updatedAt });
  }
  return { outcome: pull.state === "merged" ? "merged" : "closed", removed };
}
