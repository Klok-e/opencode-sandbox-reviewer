import type { PluginConfiguration } from "./config.js";
import type { Reviewer, ReviewRequest, ReviewVerdict } from "./reviewer.js";

export type PluginDependencies = {
  createReviewer(input: {
    configuration: PluginConfiguration;
    /** The project directory OpenCode loaded the plugin for. */
    directory: string;
  }): Reviewer;
};

/** What a review settled to. A reviewer failure is one outcome, not an absence. */
export type AskOutcome =
  | { kind: "allow"; verdict: ReviewVerdict }
  | { kind: "deny"; verdict: ReviewVerdict }
  | { kind: "failed"; error: unknown };

/** Runs one review and reports what it settled to. */
export async function reviewAsk(input: {
  reviewer: Pick<Reviewer, "review">;
  request: ReviewRequest;
}): Promise<AskOutcome> {
  try {
    const verdict = await input.reviewer.review(input.request);
    return { kind: verdict.verdict, verdict };
  } catch (error) {
    return { kind: "failed", error };
  }
}

/** Stop waiting for `promise` after `ms`; the underlying work is not cancelled. */
export async function withTimeout<T>(input: {
  promise: Promise<T>;
  ms: number;
  message: string;
}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      input.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(input.message)), input.ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}
