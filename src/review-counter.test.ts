import { describe, expect, it, vi } from "vite-plus/test";

import { createReviewCounter } from "./review-counter.js";

describe("createReviewCounter", () => {
  it("adds to stored counts, once per distinct session, and emits each new total", async () => {
    const stored = new Map<string, unknown>([["review-counts/root", { reviewed: 4, denied: 1 }]]);
    const emit = vi.fn(async () => {});
    const counter = createReviewCounter({
      storage: {
        get: async (key) => stored.get(key),
        set: async (key, value) => void stored.set(key, value),
      },
      emit,
    });
    await counter.record({ sessionIDs: ["child", "root", "root"], denied: true });
    expect(await counter.get("root")).toEqual({ reviewed: 5, denied: 2 });
    expect(await counter.get("child")).toEqual({ reviewed: 1, denied: 1 });
    expect(stored.get("review-counts/root")).toEqual({ reviewed: 5, denied: 2 });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("starts from zero on unreadable storage and ignores write failures", async () => {
    const counter = createReviewCounter({
      storage: {
        get: async () => {
          throw new Error("storage unavailable");
        },
        set: async () => {
          throw new Error("disk full");
        },
      },
      emit: async () => {
        throw new Error("no subscribers");
      },
    });
    await counter.record({ sessionIDs: ["s"], denied: false });
    expect(await counter.get("s")).toEqual({ reviewed: 1, denied: 0 });
  });

  it("stores and emits the latest total last even when an earlier write is slow", async () => {
    const stored: unknown[] = [];
    const emitted: number[] = [];
    let first = true;
    const counter = createReviewCounter({
      storage: {
        get: async () => undefined,
        set: async (_key, value) => {
          if (first) {
            first = false;
            await new Promise((done) => setTimeout(done, 20));
          }
          stored.push(value);
        },
      },
      emit: async (event) => void emitted.push(event.reviewed),
    });
    await Promise.all([
      counter.record({ sessionIDs: ["s"], denied: false }),
      counter.record({ sessionIDs: ["s"], denied: false }),
    ]);
    expect(stored.at(-1)).toEqual({ reviewed: 2, denied: 0 });
    expect(emitted.at(-1)).toBe(2);
  });
});
