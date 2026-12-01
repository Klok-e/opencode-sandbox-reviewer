import { Rpc } from "@opencode/plugin/rpc";

const count = { type: "integer", minimum: 0 } as const;

/** How many of a session's permission requests the reviewer judged, and how many it denied. */
export type ReviewCounts = { reviewed: number; denied: number };

/**
 * The server part's review counts per session, for the desktop app's GUI part.
 * A session's counts include those of its subagent sessions.
 */
export const ReviewCountsRpc = Rpc.define({
  id: "opencode-sandbox-reviewer",
  methods: {
    counts: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { reviewed: count, denied: count },
        required: ["reviewed", "denied"],
        additionalProperties: false,
      },
    },
  },
  events: {
    counted: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, reviewed: count, denied: count },
        required: ["sessionID", "reviewed", "denied"],
        additionalProperties: false,
      },
    },
  },
});
