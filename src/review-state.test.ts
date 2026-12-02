import { describe, expect, it } from "vite-plus/test";

import { MAX_CONVERSATION_TURNS, type ConversationTurn } from "./conversation.js";
import { reviewState } from "./review-state.js";

describe("reviewState", () => {
  it("keeps the whole operation and tool calls, and bounds conversation by whole turns", () => {
    const turns: ConversationTurn[] = Array.from(
      { length: MAX_CONVERSATION_TURNS + 2 },
      (_, index) => ({ role: "user", text: `turn ${index}` }),
    );
    const resource = { command: "x".repeat(25_000) };
    const toolCalls = {
      calls: [{ tool: "write", status: "completed", input: { filePath: "notes.txt" } }],
      incomplete: true,
    };
    expect(
      reviewState({
        sessionID: "session",
        action: "shell",
        resource,
        userIntent: "  run the tests ",
        conversation: { turns, incomplete: false },
        toolCalls,
      }),
    ).toEqual({
      action: "shell",
      resource,
      userIntent: "run the tests",
      conversation: { turns: turns.slice(2), incomplete: true },
      toolCalls,
    });
  });

  it("passes sender messages through beside the conversation", () => {
    const senderMessages = { note: "partial", exchanges: [{ user: "start" }] };
    expect(
      reviewState({ sessionID: "session", action: "read", resource: 1, senderMessages }),
    ).toEqual({ action: "read", resource: 1, userIntent: null, senderMessages });
  });

  it("uses null for blank intent and omits context it was not given", () => {
    expect(
      reviewState({ sessionID: "session", action: "read", resource: undefined, userIntent: " " }),
    ).toEqual({ action: "read", resource: null, userIntent: null });
  });
});
