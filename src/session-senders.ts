import * as z from "zod/mini";

import { HISTORY_TIMEOUT_MS } from "./conversation.js";
import { parentIdentifier } from "./session-root.js";
import { withTimeout } from "./shared.js";

/** Senders followed for one review, those of senders included. */
export const MAX_SENDERS = 4;

/** A session whose person authorized messages an agent sent from it. */
export type Sender = {
  sessionID: string;
  /** IDs of the sender's messages that sent the first and the latest message, oldest first. */
  sends: string[];
};

export type Senders = {
  senders: Sender[];
  /** A sender was left out or could not be read. */
  incomplete: boolean;
};

const metadataSchema = z.object({
  sessions: z.optional(
    z.object({
      senders: z.optional(
        z.record(z.string(), z.array(z.string()).check(z.minLength(1), z.maxLength(2))),
      ),
    }),
  ),
});

const sessionSchema = z.object({ metadata: z.optional(z.nullable(metadataSchema)) });

function recordedSenders(session: unknown): Sender[] {
  const senders = sessionSchema.parse(session).metadata?.sessions?.senders ?? {};
  return Object.entries(senders).map(([sessionID, sends]) => ({ sessionID, sends }));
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
  const found = new Map<string, Sender>();
  let incomplete = false;
  const read = (sessionID: string) =>
    withTimeout({
      promise: input.session(sessionID),
      ms: HISTORY_TIMEOUT_MS,
      message: "Session lookup timed out.",
    });
  const follow = async (session: unknown): Promise<void> => {
    let senders: Sender[];
    try {
      senders = recordedSenders(session);
    } catch {
      incomplete = true;
      return;
    }
    for (const sender of senders) {
      if (sender.sessionID === input.rootSessionID || found.has(sender.sessionID)) continue;
      if (found.size === MAX_SENDERS) {
        incomplete = true;
        return;
      }
      try {
        const next = await read(sender.sessionID);
        if (parentIdentifier(next) !== undefined) throw new Error("The sender is a subagent.");
        found.set(sender.sessionID, sender);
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
  return { senders: [...found.values()], incomplete };
}
