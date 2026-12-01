import type { ReviewCounts } from "./rpc.js";

type Storage = {
  get(key: string): Promise<unknown>;
  set(key: string, value: ReviewCounts): Promise<void>;
};

function storageKey(sessionID: string): string {
  return `review-counts/${sessionID}`;
}

function countOrZero(field: unknown): number {
  return typeof field === "number" && Number.isInteger(field) && field >= 0 ? field : 0;
}

function parseCounts(value: unknown): ReviewCounts {
  const record = (value ?? {}) as Partial<Record<keyof ReviewCounts, unknown>>;
  return { reviewed: countOrZero(record.reviewed), denied: countOrZero(record.denied) };
}

export type ReviewCounter = {
  get(sessionID: string): Promise<ReviewCounts>;
  /** Counts one review for each of `sessionIDs`. */
  record(entry: { sessionIDs: readonly string[]; denied: boolean }): Promise<void>;
};

/**
 * Review counts per session, kept in storage so they outlive a restart. One
 * counter must own a session's counts: each session's writes and events run in
 * order, and each writes the latest total, so an older total never lands last.
 * Counting never fails a review: storage and event errors are dropped.
 */
export function createReviewCounter(input: {
  storage: Storage;
  emit(event: { sessionID: string } & ReviewCounts): Promise<void>;
}): ReviewCounter {
  const loaded = new Map<string, Promise<ReviewCounts>>();
  const writes = new Map<string, Promise<void>>();
  const load = (sessionID: string) => {
    let counts = loaded.get(sessionID);
    if (counts === undefined) {
      counts = input.storage
        .get(storageKey(sessionID))
        .then(parseCounts)
        .catch(() => parseCounts(undefined));
      loaded.set(sessionID, counts);
    }
    return counts;
  };
  const publish = (sessionID: string, counts: ReviewCounts) => {
    const write = (writes.get(sessionID) ?? Promise.resolve()).then(async () => {
      const latest = { ...counts };
      await input.storage.set(storageKey(sessionID), latest).catch(() => undefined);
      await input.emit({ sessionID, ...latest }).catch(() => undefined);
    });
    writes.set(sessionID, write);
    return write;
  };
  return {
    get: async (sessionID) => ({ ...(await load(sessionID)) }),
    record: async ({ sessionIDs, denied }) => {
      await Promise.all(
        [...new Set(sessionIDs)].map(async (sessionID) => {
          const counts = await load(sessionID);
          counts.reviewed += 1;
          if (denied) counts.denied += 1;
          await publish(sessionID, counts);
        }),
      );
    },
  };
}
