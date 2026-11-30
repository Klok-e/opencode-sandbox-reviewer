import type { Reviewer, ReviewRequest, ReviewVerdict } from "./reviewer.js";

/**
 * Caps how many reviews run at once, so a burst of parallel tool calls cannot
 * start an unbounded number of reviews. A review waits for a free slot at most
 * `waitMs`; past that it fails.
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

  async review(input: ReviewRequest): Promise<ReviewVerdict> {
    if (!(await this.#acquire())) {
      throw new Error(`All ${this.#maxConcurrent} review slots stayed busy.`);
    }
    try {
      return await this.#reviewer.review(input);
    } finally {
      this.#release();
    }
  }

  async #acquire(): Promise<boolean> {
    if (this.#running < this.#maxConcurrent) {
      this.#running++;
      return true;
    }
    return new Promise((resolve) => {
      const admit = () => {
        clearTimeout(timer);
        this.#running++;
        resolve(true);
      };
      const timer = setTimeout(() => {
        const index = this.#waiting.indexOf(admit);
        if (index !== -1) this.#waiting.splice(index, 1);
        resolve(false);
      }, this.#waitMs);
      this.#waiting.push(admit);
    });
  }

  #release(): void {
    this.#running--;
    this.#waiting.shift()?.();
  }
}
