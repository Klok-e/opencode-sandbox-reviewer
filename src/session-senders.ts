import * as z from "zod/mini";

import { HISTORY_TIMEOUT_MS } from "./conversation.js";
import { parentIdentifier } from "./session-root.js";
import { isRecord, withTimeout } from "./shared.js";

/** Senders followed for one review, those of senders included. */
export const MAX_SENDERS = 8;

export type Senders = {
  /** Sessions whose person authorized messages an agent sent from them. */
  senders: { sessionID: string }[];
  /** A sender is gone or is a subagent; it adds nothing. */
  incomplete: boolean;
  /** Not every sender could be read, so a revocation could be missing. */
  unreadable: boolean;
  /** The sessions among the root and its senders that an agent started. */
  started: ReadonlySet<string>;
};

const metadataSchema = z.object({
  sessions: z.optional(
    z.object({ senders: z.optional(z.array(z.string())), started: z.optional(z.boolean()) }),
  ),
});

const sessionSchema = z.object({ metadata: z.optional(z.nullable(metadataSchema)) });

function sessionRecord(session: unknown): { senders: string[]; started: boolean } {
  const sessions = sessionSchema.parse(session).metadata?.sessions;
  return { senders: sessions?.senders ?? [], started: sessions?.started ?? false };
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && (error._tag ?? error.name) === "SessionNotFoundError";
}

/**
 * The senders of a root session and, through them, of their own senders.
 *
 * The sessions plugin sends agent-written messages between top-level sessions
 * and records the sender in the target's metadata. Such a message is not the
 * person's, so it carries what the person told the sender. A sender with a
 * parent is a subagent, whose user turns its parent agent wrote: it adds
 * nothing.
 */
export async function findSenders(input: {
  rootSessionID: string;
  session(sessionID: string): Promise<unknown>;
}): Promise<Senders> {
  const found = new Set<string>();
  const started = new Set<string>();
  let incomplete = false;
  const read = (sessionID: string) =>
    withTimeout({
      promise: input.session(sessionID),
      ms: HISTORY_TIMEOUT_MS,
      message: "Session lookup timed out.",
    });
  const follow = async (reached: { sessionID: string; session: unknown }): Promise<void> => {
    const record = sessionRecord(reached.session);
    if (record.started) started.add(reached.sessionID);
    for (const sessionID of record.senders) {
      if (sessionID === input.rootSessionID || found.has(sessionID)) continue;
      if (found.size === MAX_SENDERS) throw new Error("Too many senders.");
      let session: unknown;
      try {
        session = await read(sessionID);
      } catch (error) {
        if (!isNotFound(error)) throw error;
        incomplete = true;
        continue;
      }
      if (parentIdentifier(session) !== undefined) {
        incomplete = true;
        continue;
      }
      found.add(sessionID);
      await follow({ sessionID, session });
    }
  };
  // A failure to learn whether there are senders fails the review: without the
  // conversation the person's restrictions would be missing.
  const root = await read(input.rootSessionID).catch(() => read(input.rootSessionID));
  let unreadable = false;
  try {
    await follow({ sessionID: input.rootSessionID, session: root });
  } catch {
    unreadable = true;
  }
  return {
    senders: [...found].map((sessionID) => ({ sessionID })),
    incomplete,
    unreadable,
    started,
  };
}
