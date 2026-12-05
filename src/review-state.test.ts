import { describe, expect, it } from "vite-plus/test";

import { reviewState, withoutOldestEntries } from "./review-state.js";
import type { ReviewRequest } from "./reviewer.js";
import { TRANSCRIPT_LIMITS, type TranscriptEntry } from "./transcript.js";

const user = (text: string): TranscriptEntry => ({ kind: "user", text });
const assistant = (text: string): TranscriptEntry => ({ kind: "assistant", text });
const omitted: TranscriptEntry = { kind: "omitted" };

describe("reviewState", () => {
  it("keeps the whole operation and bounds each transcript", () => {
    const resource = { command: "x".repeat(25_000) };
    const many = Array.from({ length: TRANSCRIPT_LIMITS.nonUserEntries + 2 }, (_, index) =>
      assistant(`turn ${index}`),
    );
    const agentTranscript = {
      entries: [{ kind: "delegated-task" as const, text: "go" }],
      incomplete: true,
    };
    expect(
      reviewState({
        sessionID: "session",
        action: "shell",
        resource,
        userIntent: "  run the tests ",
        transcript: { entries: many, incomplete: false },
        agentTranscript,
      }),
    ).toEqual({
      action: "shell",
      resource,
      userIntent: "run the tests",
      transcript: { entries: [{ kind: "omitted" }, ...many.slice(2)], incomplete: true },
      agentTranscript,
    });
  });

  it("passes sender messages through beside the transcript", () => {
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

describe("withoutOldestEntries", () => {
  const request: ReviewRequest = {
    sessionID: "session",
    action: "shell",
    resource: null,
    transcript: {
      entries: [user("u1"), assistant("a1"), user("u2"), assistant("a2")],
      incomplete: false,
    },
    agentTranscript: {
      entries: [assistant("b1"), user("answer")],
      incomplete: false,
    },
  };

  it("drops the root's oldest other entries first, at least the bytes asked for", () => {
    expect(withoutOldestEntries({ request, bytes: 1 })).toMatchObject({
      transcript: {
        entries: [user("u1"), omitted, user("u2"), assistant("a2")],
        incomplete: true,
      },
      agentTranscript: request.agentTranscript,
    });
    const size = JSON.stringify(assistant("a1")).length;
    expect(withoutOldestEntries({ request, bytes: size + 1 })?.transcript?.entries).toEqual([
      user("u1"),
      omitted,
      user("u2"),
      omitted,
    ]);
  });

  it("then the subagent's other entries, then user turns", () => {
    const shrunk = withoutOldestEntries({ request, bytes: 10_000 });
    expect(shrunk).toMatchObject({
      transcript: { entries: [omitted], incomplete: true },
      agentTranscript: { entries: [omitted], incomplete: true },
    });
    expect(withoutOldestEntries({ request: shrunk as ReviewRequest, bytes: 1 })).toBeUndefined();
  });
});
