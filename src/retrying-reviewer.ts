import type { Reviewer, ReviewOptions, ReviewRequest, ReviewVerdict } from "./reviewer.js";
import { OversizeError } from "./reviewer.js";

/**
 * Runs a failed review again, up to `maxAttempts` times in total. Every review
 * starts a fresh reviewer session, so a retry is never a nudge of one that
 * already failed: an aborted, timed-out or unreadable reply is retried from
 * scratch instead of settling the ask on a transient failure.
 *
 * An `OversizeError` is not retried: the operation is too large whatever the
 * attempt. Neither is a review whose signal was aborted: its answer is unused.
 */
export class RetryingReviewer implements Reviewer {
  readonly #reviewer: Reviewer;
  readonly #maxAttempts: number;

  constructor(input: { reviewer: Reviewer; maxAttempts: number }) {
    this.#reviewer = input.reviewer;
    this.#maxAttempts = input.maxAttempts;
  }

  async review(input: ReviewRequest, options?: ReviewOptions): Promise<ReviewVerdict> {
    let failure: unknown;
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      try {
        return await this.#reviewer.review(input, options);
      } catch (error) {
        if (error instanceof OversizeError || options?.signal?.aborted) throw error;
        failure = error;
      }
    }
    // The last attempt's error, so the caller reports the failure reason it
    // would have seen without the retries.
    throw failure;
  }
}
