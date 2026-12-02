import * as z from "zod/mini";

import { HISTORY_TIMEOUT_MS } from "./conversation.js";
import { parentIdentifier } from "./session-root.js";
import { withTimeout } from "./shared.js";

/** Senders followed for one review, those of senders included. */
export const MAX_SENDERS = 8;

export type Senders = {
  /** Sessions whose person authorized messages an agent sent from them. */
  senders: { sessionID: string }[];
  /** A sender was left out or could not be read. */
  incomplete: boolean;
};

const metadataSchema = z.object({
  sessions: z.optional(z.object({ senders: z.optional(z.array(z.string())) })),
});

const sessionSchema = z.object({ metadata: z.optional(z.nullable(metadataSchema)) });

function recordedSenders(session: unknown): string[] {
  return sessionSchema.parse(session).metadata?.sessions?.senders ?? [];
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
  let incomplete = false;
  const read = (sessionID: string) =>
    withTimeout({
      promise: input.session(sessionID),
      ms: HISTORY_TIMEOUT_MS,
      message: "Session lookup timed out.",
    });
  const follow = async (session: unknown): Promise<void> => {
    let senders: string[];
    try {
      senders = recordedSenders(session);
    } catch {
      incomplete = true;
      return;
    }
    for (const sessionID of senders) {
      if (sessionID === input.rootSessionID || found.has(sessionID)) continue;
      if (found.size === MAX_SENDERS) {
        incomplete = true;
        return;
      }
      try {
        const next = await read(sessionID);
        if (parentIdentifier(next) !== undefined) throw new Error("The sender is a subagent.");
        found.add(sessionID);
        await follow(next);
      } catch {
        incomplete = true;
      }
    }
  };
  try {
    await follow(await read(input.rootSessionID));
  } catch {
    incomplete = true;
  }
  return { senders: [...found].map((sessionID) => ({ sessionID })), incomplete };
}
