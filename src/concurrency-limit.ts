import type { Reviewer, ReviewOptions, ReviewRequest, ReviewVerdict } from "./reviewer.js";

/**
 * Caps how many reviews run at once, so a burst of parallel tool calls cannot
 * start an unbounded number of reviews. A review waits for a free slot at most
 * `waitMs`; past that it fails. A review whose signal aborts stops waiting.
 */
export class ConcurrencyLimitedReviewer implements Reviewer {
  readonly #reviewer: Reviewer;
  readonly #maxConcurrent: number;
  readonly #waitMs: number;
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(input: { reviewer: Reviewer; maxConcurrent: number; waitMs: number }) {
    this.#reviewer = input.reviewer;
    this.#maxConcurrent = input.maxConcurrent;
    this.#waitMs = input.waitMs;
  }

  async review(input: ReviewRequest, options?: ReviewOptions): Promise<ReviewVerdict> {
    const slot = await this.#acquire(options?.signal);
    if (slot === "aborted") {
      throw new Error("The review was abandoned before a review slot freed up.");
    }
    if (slot === "timeout") {
      throw new Error(`All ${this.#maxConcurrent} review slots stayed busy.`);
    }
    try {
      return await this.#reviewer.review(input, options);
    } finally {
      this.#release();
    }
  }

  async #acquire(signal: AbortSignal | undefined): Promise<"acquired" | "timeout" | "aborted"> {
    if (signal?.aborted) return "aborted";
    if (this.#running < this.#maxConcurrent) {
      this.#running++;
      return "acquired";
    }
    return new Promise((resolve) => {
      const leave = (outcome: "timeout" | "aborted") => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = this.#waiting.indexOf(admit);
        if (index !== -1) this.#waiting.splice(index, 1);
        resolve(outcome);
      };
      const onAbort = () => leave("aborted");
      const admit = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#running++;
        resolve("acquired");
      };
      const timer = setTimeout(() => leave("timeout"), this.#waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(admit);
    });
  }

  #release(): void {
    this.#running--;
    this.#waiting.shift()?.();
  }
}
