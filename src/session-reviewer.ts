import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import type { PluginConfiguration } from "./config.js";
import { withoutOldestEntries } from "./review-state.js";
import {
  reviewerAgentID,
  reviewerPermissions,
  reviewerSessionMarker,
  type ReviewerSessions,
} from "./reviewer-sessions.js";
import {
  OversizeError,
  parseVerdict,
  type Reviewer,
  type ReviewOptions,
  type ReviewRequest,
  type ReviewVerdict,
  reviewCheck,
  reviewerPrompt,
} from "./reviewer.js";
import { reviewerScratchRoot } from "./sandbox.js";
import { isRecord, withTimeout } from "./shared.js";

/**
 * The OpenCode session API the reviewer drives. Methods, so the host's
 * branded ID types are accepted.
 */
export type ReviewerHost = {
  create(input: {
    title: string;
    agent: string;
    model: PluginConfiguration["reviewer"]["model"];
    location: { directory: string };
    metadata: Record<string, unknown>;
    permissions: typeof reviewerPermissions;
  }): Promise<{ id: string }>;
  update(input: { sessionID: string; archived: boolean }): Promise<unknown>;
  prompt(input: { sessionID: string; text: string }): Promise<unknown>;
  wait(input: { sessionID: string }): Promise<unknown>;
  context(input: { sessionID: string }): Promise<readonly unknown[]>;
  interrupt(input: { sessionID: string }): Promise<unknown>;
  remove(input: { sessionID: string }): Promise<unknown>;
  list(input: {
    directory?: string;
    archived?: boolean;
    limit?: number;
    cursor?: unknown;
  }): Promise<{ data: readonly unknown[]; cursor: { next?: unknown } }>;
};

/** The reviewer agent's instructions, in place of OpenCode's own. */
export const reviewerSystemPrompt = [
  "You are a security reviewer. The user message holds one operation an OpenCode agent asked to perform, the policy to judge it by, and the format of your answer.",
  "Before deciding, you may inspect the system: read files with read, search with grep and glob, and run read-only shell commands such as git log, git diff or ls. Shell commands run in a sandbox where nothing is writable except the private directory in TMPDIR and network access is blocked, so a command that tries to change anything fails.",
  "Only inspect: never try to modify files, reach the network or get around the sandbox. These limits bind your own actions, not the operation under review: judge that operation only by the policy in the user message.",
  "Answer with the JSON verdict the user message asks for, and nothing else.",
].join("\n");

/**
 * The review prompt and its check. An over-long prompt would be compacted or
 * cut, and the reviewer would judge a summary, so the oldest transcript
 * entries are left out until it fits, and a prompt that still does not fit
 * is refused here instead.
 */
function reviewPrompt(input: { request: ReviewRequest; configuration: PluginConfiguration }): {
  text: string;
  check: string;
} {
  const check = reviewCheck();
  const { instructions, maxInputBytes } = input.configuration.reviewer;
  let request: ReviewRequest | undefined = input.request;
  for (;;) {
    const text = reviewerPrompt({ request, instructions, check });
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes <= maxInputBytes) return { text, check };
    request = withoutOldestEntries({ request, bytes: bytes - maxInputBytes });
    if (request === undefined) {
      throw new OversizeError(
        `Operation too large for the reviewer (${bytes.toLocaleString("en-US")} bytes, limit ${maxInputBytes.toLocaleString("en-US")}).`,
      );
    }
  }
}

/** The text of the reviewer's last message, or the failure that ended its session. */
export function reviewerAnswer(messages: readonly unknown[]): string {
  const last = messages.findLast((message) => isRecord(message) && message.type === "assistant");
  if (!isRecord(last)) throw new Error("The reviewer session ended without an answer.");
  if (isRecord(last.error)) {
    const detail = [last.error.type, last.error.message].filter(
      (part): part is string => typeof part === "string" && part !== "",
    );
    throw new Error(`The reviewer's model failed: ${detail.join(": ") || "unknown error"}.`);
  }
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => (part as { text: string }).text)
    .join("\n");
  if (text.trim() === "") throw new Error("The reviewer's last message held no text.");
  return text;
}

const abandonedMessage = "The review was abandoned: a new message restarted it.";

/** Resolves when `promise` does; rejects at the timeout or when `signal` aborts. */
async function settleWithin<T>(input: {
  promise: Promise<T>;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      input.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Reviewer timed out.")), input.timeoutMs);
        onAbort = () => reject(new Error(abandonedMessage));
        if (input.signal?.aborted) onAbort();
        input.signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) input.signal?.removeEventListener("abort", onAbort);
  }
}

/** One review's session, as far as it got. */
type ReviewRun = {
  scratch?: string;
  sessionID?: string;
  /** Set once the review stopped waiting: the session must not go on. */
  abandoned: boolean;
  /** Set once the lifecycle returned or threw, so its session no longer runs. */
  settled: boolean;
};

/**
 * How long a review waits for its session's removal before leaving it to
 * finish alone, and how long each cleanup call may take before it counts as
 * failed.
 */
const cleanupWaitMs = 5_000;
/** When a failed removal is tried again; the session stays registered meanwhile. */
const removalRetryDelaysMs = [5_000, 30_000, 120_000, 600_000];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * The reviewer as an OpenCode session: each review gets a new, archived
 * session of the hidden reviewer agent, which reads files and runs commands in
 * a read-only sandbox, and is removed once its verdict is read. One deadline
 * and the review's signal cover the whole lifecycle, from making its private
 * directory to reading the answer, and the cleanup after it is bounded too.
 */
export class SessionReviewer implements Reviewer {
  readonly #configuration: PluginConfiguration;
  readonly #directory: string;
  readonly #host: ReviewerHost;
  readonly #sessions: ReviewerSessions;
  readonly #scratchRoot: string;
  readonly #retryDelaysMs: readonly number[];
  readonly #cleanupWaitMs: number;

  constructor(input: {
    configuration: PluginConfiguration;
    directory: string;
    host: ReviewerHost;
    sessions: ReviewerSessions;
    /** Where each review's private writable directory is made. */
    scratchRoot?: string;
    removalRetryDelaysMs?: readonly number[];
    cleanupWaitMs?: number;
  }) {
    this.#configuration = input.configuration;
    this.#directory = input.directory;
    this.#host = input.host;
    this.#sessions = input.sessions;
    this.#scratchRoot = input.scratchRoot ?? reviewerScratchRoot();
    this.#retryDelaysMs = input.removalRetryDelaysMs ?? removalRetryDelaysMs;
    this.#cleanupWaitMs = input.cleanupWaitMs ?? cleanupWaitMs;
  }

  async review(request: ReviewRequest, options?: ReviewOptions): Promise<ReviewVerdict> {
    const { text, check } = reviewPrompt({ request, configuration: this.#configuration });
    const signal = options?.signal;
    if (signal?.aborted) throw new Error(abandonedMessage);
    const run: ReviewRun = { abandoned: false, settled: false };
    const lifecycle = this.#run({ text, run }).finally(() => {
      run.settled = true;
    });
    try {
      const answer = await settleWithin({
        promise: lifecycle,
        timeoutMs: this.#configuration.reviewer.timeoutMs,
        signal,
      });
      return parseVerdict(answer, check);
    } finally {
      run.abandoned = true;
      if (run.sessionID !== undefined || run.settled) {
        await Promise.race([this.#finish(run), delay(this.#cleanupWaitMs)]);
      } else {
        // Nothing runs yet: what is still being made is removed once made.
        void lifecycle.then(
          () => this.#finish(run),
          () => this.#finish(run),
        );
      }
    }
  }

  /** Makes the private directory and the session, runs the review, and returns the answer. */
  async #run(input: { text: string; run: ReviewRun }): Promise<string> {
    const { run } = input;
    const proceed = <T>(value: T): T => {
      if (run.abandoned) throw new Error("The review stopped before its session finished.");
      return value;
    };
    const scratch = await mkdtemp(join(this.#scratchRoot, "opencode-sandbox-review-"));
    run.scratch = scratch;
    proceed(undefined);
    const session = await this.#host.create({
      title: "Sandbox review",
      agent: reviewerAgentID,
      model: this.#configuration.reviewer.model,
      location: { directory: this.#directory },
      metadata: { [reviewerSessionMarker]: true },
      permissions: reviewerPermissions,
    });
    const sessionID = session.id;
    run.sessionID = sessionID;
    this.#sessions.add(sessionID, { scratch });
    proceed(undefined);
    proceed(await this.#host.update({ sessionID, archived: true }));
    proceed(await this.#host.prompt({ sessionID, text: input.text }));
    proceed(await this.#host.wait({ sessionID }));
    return reviewerAnswer(proceed(await this.#host.context({ sessionID })));
  }

  /**
   * Stops and removes the review's session, then its private directory. Until
   * the removal is confirmed the session stays registered, so whatever it
   * still does is held to the reviewer's limits rather than an agent's, and a
   * failed removal is tried again later.
   */
  async #finish(run: ReviewRun): Promise<void> {
    const scratch =
      run.scratch === undefined
        ? undefined
        : rm(run.scratch, { recursive: true, force: true }).catch(() => undefined);
    const sessionID = run.sessionID;
    if (sessionID !== undefined) {
      if (!run.settled) {
        await this.#bounded(this.#host.interrupt({ sessionID })).catch(() => undefined);
      }
      await this.#remove({ sessionID, retries: this.#retryDelaysMs });
    }
    await scratch;
  }

  /** A cleanup call that fails when it takes longer than `cleanupWaitMs`. */
  #bounded<T>(promise: Promise<T>): Promise<T> {
    return withTimeout({ promise, ms: this.#cleanupWaitMs, message: "timed out" });
  }

  async #remove(input: { sessionID: string; retries: readonly number[] }): Promise<void> {
    const { sessionID } = input;
    // Already removed by an attempt that finished after its time ran out.
    if (this.#sessions.get(sessionID) === undefined) return;
    // A removal confirmed late still ends the registration.
    const removal = this.#host.remove({ sessionID }).then(() => {
      this.#sessions.delete(sessionID);
    });
    try {
      await this.#bounded(removal);
    } catch (error) {
      const [next, ...later] = input.retries;
      process.stderr.write(
        `opencode-sandbox-reviewer: reviewer session ${sessionID} was not removed${next === undefined ? "" : `, trying again in ${Math.round(next / 1_000)} s`}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (next === undefined) return;
      void delay(next).then(() => this.#remove({ sessionID, retries: later }));
    }
  }
}

/** A reviewer session this long untouched is a leftover: no review runs that long. */
const orphanAgeMs = 20 * 60 * 1_000;

/** A session time as milliseconds, whether OpenCode sends a number, a Date or an Effect DateTime. */
function epochMillis(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (isRecord(value) && typeof value.epochMillis === "number") return value.epochMillis;
  return undefined;
}

function isOrphan(input: { session: unknown; sessions: ReviewerSessions; now: number }): boolean {
  const { session } = input;
  if (!isRecord(session) || typeof session.id !== "string") return false;
  if (!isRecord(session.metadata) || session.metadata[reviewerSessionMarker] !== true) return false;
  if (input.sessions.get(session.id) !== undefined) return false;
  const updated = isRecord(session.time) ? epochMillis(session.time.updated) : undefined;
  return updated !== undefined && input.now - updated > orphanAgeMs;
}

/**
 * Removes the reviewer sessions of `directory` that a crash or restart left
 * behind mid-review, archived or not (a crash can come before the archiving).
 * A session another server process may still be running is left alone until
 * it has been untouched longer than any review lasts.
 */
export async function removeOrphanedReviewerSessions(input: {
  host: Pick<ReviewerHost, "list" | "remove">;
  directory: string;
  sessions: ReviewerSessions;
  now?: () => number;
}): Promise<number> {
  const now = (input.now ?? Date.now)();
  let removed = 0;
  for (const archived of [true, false]) {
    const seen = new Set<string>();
    let cursor: unknown;
    for (;;) {
      const result = await input.host.list(
        cursor === undefined
          ? { directory: input.directory, archived, limit: 100 }
          : { cursor, limit: 100 },
      );
      for (const session of result.data) {
        if (!isOrphan({ session, sessions: input.sessions, now })) continue;
        await input.host.remove({ sessionID: (session as { id: string }).id });
        removed++;
      }
      cursor = result.cursor.next;
      // A cursor seen before would page forever.
      const key = JSON.stringify(cursor);
      if (cursor === undefined || seen.has(key)) break;
      seen.add(key);
    }
  }
  return removed;
}
