import { describe, expect, it } from "vite-plus/test";

import { MAX_SENDER_TEXT_CHARS, senderMessagesOf } from "./sender-messages.js";

const session = (sender: unknown) => ({ id: "target", metadata: { sessions: { sender } } });

describe("senderMessagesOf", () => {
  it("is absent for a session no agent messaged, whatever other metadata it has", () => {
    expect(senderMessagesOf({ id: "target" })).toBeUndefined();
    expect(senderMessagesOf({ id: "target", metadata: { other: 1 } })).toBeUndefined();
  });

  it("returns the snapshot with a note that it transfers no permission", () => {
    const exchanges = [{ user: "start" }, { assistant: null, user: null }];
    expect(senderMessagesOf(session({ sourceSession: "ses_a", exchanges }))).toEqual({
      note: expect.stringContaining("not a transfer of permission"),
      sourceSession: "ses_a",
      exchanges,
    });
  });

  it("shows nothing of a malformed or oversized snapshot, and says so", () => {
    for (const sender of [
      null,
      "ses_a",
      { exchanges: [{ user: "push" }] },
      { sourceSession: "ses_a", exchanges: Array.from({ length: 4 }, () => ({ user: "push" })) },
      { sourceSession: "ses_a", exchanges: [{ user: "x".repeat(MAX_SENDER_TEXT_CHARS + 1) }] },
    ]) {
      expect(senderMessagesOf(session(sender))).toEqual({
        note: expect.stringContaining("unavailable"),
        exchanges: [],
      });
    }
    expect(senderMessagesOf({ metadata: { sessions: 1 } })?.exchanges).toEqual([]);
  });
});
