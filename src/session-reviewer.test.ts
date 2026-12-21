import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { parsePluginConfiguration } from "./config.js";
import { createReviewerSessions } from "./reviewer-sessions.js";
import { OversizeError } from "./reviewer.js";
import {
  removeOrphanedReviewerSessions,
  reviewerAnswer,
  type ReviewerHost,
  SessionReviewer,
} from "./session-reviewer.js";
import { testProjectDirectory } from "./test-directory.js";

const request = { sessionID: "session-1", action: "shell", resource: { resources: ["ls"] } };

function verdictReply(prompt: string, verdict = "allow"): unknown[] {
  const check = /Review check: "([^"]+)"/.exec(prompt)?.[1];
  return [
    { type: "user", text: prompt },
    { type: "assistant", content: [{ type: "tool", name: "read" }] },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "Looks fine." },
        { type: "text", text: JSON.stringify({ verdict, reason: "routine", check }) },
      ],
    },
  ];
}

function fixture(
  input: {
    options?: Record<string, unknown>;
    removalRetryDelaysMs?: number[];
    cleanupWaitMs?: number;
  } = {},
) {
  const directory = testProjectDirectory();
  const scratchRoot = join(directory, "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const sessions = createReviewerSessions();
  let prompt = "";
  const seen: { scratch?: string; registered?: boolean } = {};
  const host = {
    create: vi.fn(async () => ({ id: "review-1" })),
    update: vi.fn(async () => undefined),
    prompt: vi.fn(async (call: { sessionID: string; text: string }) => {
      prompt = call.text;
      const session = sessions.get(call.sessionID);
      seen.registered = session !== undefined;
      seen.scratch = session?.scratch;
    }),
    wait: vi.fn(async () => undefined),
    context: vi.fn(async () => verdictReply(prompt)),
    interrupt: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    list: vi.fn(async () => ({ data: [], cursor: {} })),
  } satisfies ReviewerHost;
  const configuration = parsePluginConfiguration({ options: input.options ?? {} });
  const reviewer = new SessionReviewer({
    configuration,
    directory,
    host,
    sessions,
    scratchRoot,
    ...(input.removalRetryDelaysMs === undefined
      ? {}
      : { removalRetryDelaysMs: input.removalRetryDelaysMs }),
    ...(input.cleanupWaitMs === undefined ? {} : { cleanupWaitMs: input.cleanupWaitMs }),
  });
  return { host, sessions, reviewer, directory, seen, prompt: () => prompt };
}

describe("SessionReviewer", () => {
  it("reviews in a new archived reviewer session and removes it afterwards", async () => {
    const { host, sessions, reviewer, directory, seen } = fixture({
      options: { reviewer: { model: "openai/codex-auto-review#fast" } },
    });
    await expect(reviewer.review(request)).resolves.toEqual({
      verdict: "allow",
      reason: "routine",
    });
    expect(host.create).toHaveBeenCalledExactlyOnceWith({
      title: "Sandbox review",
      agent: "sandbox-reviewer",
      model: { providerID: "openai", id: "codex-auto-review", variant: "fast" },
      location: { directory },
      metadata: { opencodeSandboxReviewer: true },
      permissions: expect.arrayContaining([{ action: "*", resource: "*", effect: "deny" }]),
    });
    expect(host.update).toHaveBeenCalledWith({ sessionID: "review-1", archived: true });
    expect(host.update).toHaveBeenCalledBefore(host.prompt);
    expect(host.prompt).toHaveBeenCalledWith({
      sessionID: "review-1",
      text: expect.stringContaining('"action":"shell"'),
    });
    expect(seen.registered).toBe(true);
    expect(seen.scratch).toMatch(/opencode-sandbox-review-/);
    expect(existsSync(seen.scratch ?? "")).toBe(false);
    expect(host.interrupt).not.toHaveBeenCalled();
    expect(host.remove).toHaveBeenCalledExactlyOnceWith({ sessionID: "review-1" });
    expect(sessions.get("review-1")).toBeUndefined();
  });

  it("fails on the model's error and still removes the session", async () => {
    const { host, reviewer } = fixture();
    host.context.mockResolvedValue([
      { type: "assistant", content: [], error: { type: "provider.no-route", message: "gone" } },
    ]);
    await expect(reviewer.review(request)).rejects.toThrow(
      "The reviewer's model failed: provider.no-route: gone.",
    );
    expect(host.remove).toHaveBeenCalledOnce();
  });

  it("times out, interrupts and removes a review that does not finish", async () => {
    const { host, reviewer } = fixture({ options: { reviewer: { timeoutMs: 20 } } });
    host.wait.mockImplementation(() => new Promise(() => {}));
    await expect(reviewer.review(request)).rejects.toThrow("Reviewer timed out.");
    expect(host.interrupt).toHaveBeenCalledExactlyOnceWith({ sessionID: "review-1" });
    expect(host.remove).toHaveBeenCalledExactlyOnceWith({ sessionID: "review-1" });
  });

  it("abandons a review whose signal aborts", async () => {
    const { host, reviewer } = fixture();
    const controller = new AbortController();
    host.wait.mockImplementation(() => {
      controller.abort();
      return new Promise(() => {});
    });
    await expect(reviewer.review(request, { signal: controller.signal })).rejects.toThrow(
      "abandoned",
    );
    expect(host.interrupt).toHaveBeenCalledOnce();
    expect(host.remove).toHaveBeenCalledOnce();
  });

  it("times out a stalled session creation and removes the session once it appears", async () => {
    const { host, sessions, reviewer } = fixture({ options: { reviewer: { timeoutMs: 20 } } });
    const created = Promise.withResolvers<{ id: string }>();
    host.create.mockReturnValue(created.promise);
    await expect(reviewer.review(request)).rejects.toThrow("Reviewer timed out.");
    expect(host.remove).not.toHaveBeenCalled();
    created.resolve({ id: "late" });
    await vi.waitFor(() => expect(host.remove).toHaveBeenCalledWith({ sessionID: "late" }));
    expect(host.update).not.toHaveBeenCalled();
    expect(host.prompt).not.toHaveBeenCalled();
    expect(sessions.get("late")).toBeUndefined();
  });

  it("times out a stalled answer read", async () => {
    const { host, reviewer } = fixture({ options: { reviewer: { timeoutMs: 20 } } });
    host.context.mockImplementation(() => new Promise(() => {}));
    await expect(reviewer.review(request)).rejects.toThrow("Reviewer timed out.");
    expect(host.interrupt).toHaveBeenCalledOnce();
    expect(host.remove).toHaveBeenCalledOnce();
  });

  it("keeps a session it could not remove registered until a retry removes it", async () => {
    const { host, sessions, reviewer } = fixture({ removalRetryDelaysMs: [10] });
    host.remove.mockRejectedValueOnce(new Error("locked"));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => stderr.mockRestore());
    await expect(reviewer.review(request)).resolves.toMatchObject({ verdict: "allow" });
    expect(sessions.get("review-1")).toEqual({ scratch: expect.any(String) });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("trying again in 0 s: locked"));
    await vi.waitFor(() => expect(host.remove).toHaveBeenCalledTimes(2));
    expect(sessions.get("review-1")).toBeUndefined();
  });

  it("retries a session removal that stalls, and returns the verdict meanwhile", async () => {
    const { host, sessions, reviewer } = fixture({ cleanupWaitMs: 20, removalRetryDelaysMs: [10] });
    host.remove.mockImplementationOnce(() => new Promise(() => {}));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => stderr.mockRestore());
    await expect(reviewer.review(request)).resolves.toMatchObject({ verdict: "allow" });
    expect(sessions.get("review-1")).toBeDefined();
    await vi.waitFor(() => expect(host.remove).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(sessions.get("review-1")).toBeUndefined());
  });

  it("counts a removal that succeeds after its time ran out, and stops retrying", async () => {
    const { host, sessions, reviewer } = fixture({ cleanupWaitMs: 10, removalRetryDelaysMs: [60] });
    host.remove.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(undefined), 30)),
    );
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => stderr.mockRestore());
    await expect(reviewer.review(request)).resolves.toMatchObject({ verdict: "allow" });
    await vi.waitFor(() => expect(sessions.get("review-1")).toBeUndefined());
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host.remove).toHaveBeenCalledOnce();
  });

  it("removes the session and its directory even when interrupting it stalls", async () => {
    const { host, sessions, reviewer, seen } = fixture({
      options: { reviewer: { timeoutMs: 20 } },
      cleanupWaitMs: 20,
    });
    host.wait.mockImplementation(() => new Promise(() => {}));
    host.interrupt.mockImplementation(() => new Promise(() => {}));
    await expect(reviewer.review(request)).rejects.toThrow("Reviewer timed out.");
    await vi.waitFor(() => expect(host.remove).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sessions.get("review-1")).toBeUndefined());
    expect(existsSync(seen.scratch ?? "")).toBe(false);
  });

  it("starts no session for an operation too large to review", async () => {
    const { host, reviewer } = fixture({ options: { reviewer: { maxInputBytes: 1_000 } } });
    await expect(
      reviewer.review({ ...request, resource: { resources: ["x".repeat(2_000)] } }),
    ).rejects.toBeInstanceOf(OversizeError);
    expect(host.create).not.toHaveBeenCalled();
  });

  it("rejects an answer without the prompt's check", async () => {
    const { host, reviewer } = fixture();
    host.context.mockResolvedValue([
      {
        type: "assistant",
        content: [{ type: "text", text: '{"verdict":"allow","reason":"ok","check":"guess"}' }],
      },
    ]);
    await expect(reviewer.review(request)).rejects.toBeInstanceOf(OversizeError);
  });
});

describe("reviewerAnswer", () => {
  it.each<[string, unknown[], string]>([
    ["no assistant message", [{ type: "user", text: "x" }], "without an answer"],
    ["no text", [{ type: "assistant", content: [{ type: "reasoning", text: "hm" }] }], "no text"],
    ["an error without detail", [{ type: "assistant", content: [], error: {} }], "unknown error"],
  ])("fails for %s", (_name, messages, error) => {
    expect(() => reviewerAnswer(messages)).toThrow(error);
  });
});

describe("removeOrphanedReviewerSessions", () => {
  const now = 100 * 60 * 1_000;
  const session = (id: string, input: { marked?: boolean; minutesAgo: number }) => ({
    id,
    metadata: input.marked === false ? {} : { opencodeSandboxReviewer: true },
    time: { updated: now - input.minutesAgo * 60 * 1_000 },
  });

  it("removes only stale marked sessions that no review here runs, archived or not, across pages", async () => {
    const sessions = createReviewerSessions();
    sessions.add("live", { scratch: "/tmp/x" });
    const list = vi
      .fn<ReviewerHost["list"]>()
      .mockResolvedValueOnce({
        data: [
          session("old", { minutesAgo: 30 }),
          session("recent", { minutesAgo: 5 }),
          session("unmarked", { marked: false, minutesAgo: 30 }),
          session("live", { minutesAgo: 30 }),
        ],
        cursor: { next: "page-2" },
      })
      .mockResolvedValueOnce({
        data: [{ ...session("dated", { minutesAgo: 0 }), time: { updated: new Date(0) } }],
        cursor: { next: "page-2" },
      })
      .mockResolvedValueOnce({ data: [session("not-archived", { minutesAgo: 30 })], cursor: {} });
    const remove = vi.fn(async () => undefined);
    await expect(
      removeOrphanedReviewerSessions({
        host: { list, remove },
        directory: "/work",
        sessions,
        now: () => now,
      }),
    ).resolves.toBe(3);
    expect(list.mock.calls).toEqual([
      [{ directory: "/work", archived: true, limit: 100 }],
      [{ cursor: "page-2", limit: 100 }],
      [{ directory: "/work", archived: false, limit: 100 }],
    ]);
    expect(remove.mock.calls).toEqual([
      [{ sessionID: "old" }],
      [{ sessionID: "dated" }],
      [{ sessionID: "not-archived" }],
    ]);
  });
});
