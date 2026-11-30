import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { testProjectDirectory } from "./test-directory.js";
import { createV2Plugin, createV2SessionClient } from "./v2.js";

type ReviewerVerdict = "allow" | "deny" | "escalate";

type Hook = (event: Record<string, unknown>) => Promise<void> | void;

function createContext(input: { options?: Record<string, unknown> } = {}) {
  const hooks: Record<string, Hook> = {};
  const registration = { dispose: async () => undefined };
  const agents = new Map<string, Record<string, unknown>>();
  const session = {
    create: vi.fn(async () => ({ id: "review-session" })),
    prompt: vi.fn(async () => ({ id: "inbox-1" })),
    wait: vi.fn(async () => undefined),
    context: vi.fn(async (): Promise<Record<string, unknown>[]> => [
      { type: "user", text: "hello" },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: '{"verdict":"allow","reason":"safe"}' },
        ],
      },
    ]),
    interrupt: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
    get: vi.fn(async () => ({ id: "session-1", model: { providerID: "openai", id: "gpt-5.6" } })),
    hook: vi.fn(async (name: string, callback: Hook) => {
      hooks[`session.${name}`] = callback;
      return registration;
    }),
  };
  const context = {
    options: input.options ?? {},
    location: { directory: "/workspace" },
    session,
    agent: {
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        callback({
          update: (id: string, fn: (agent: Record<string, unknown>) => void) => {
            const agent = agents.get(id) ?? { id, permissions: [] };
            agents.set(id, agent);
            fn(agent);
          },
        });
        return registration;
      }),
    },
    permission: {
      hook: vi.fn(async (name: string, callback: Hook) => {
        hooks[`permission.${name}`] = callback;
        return registration;
      }),
    },
    tool: {
      hook: vi.fn(async (name: string, callback: Hook) => {
        hooks[`tool.${name}`] = callback;
        return registration;
      }),
    },
  };
  return { context, hooks, agents, session };
}

function createPlugin(input: { verdict: ReviewerVerdict }) {
  const review = vi.fn(async () => ({ verdict: input.verdict, reason: "reviewed" }));
  const isReviewerSession = vi.fn(
    (session: { sessionID: string }) => session.sessionID === "review-session",
  );
  const plugin = createV2Plugin({
    createReviewer: () => ({ review, isReviewerSession }) as never,
  });
  return { plugin, review, isReviewerSession };
}

function askEvent(overrides: Record<string, unknown> = {}) {
  const event: Record<string, unknown> & { effect: string; message?: string } = {
    sessionID: "session-1",
    action: "bash",
    resources: ["git push"],
    metadata: {},
    effect: "ask",
    ...overrides,
  };
  return event;
}

function shellCall(id: string) {
  return {
    sessionID: "session-1",
    agent: "explore",
    messageID: "msg-1",
    id,
    tool: "shell",
    input: { command: `echo ${id}` },
  };
}

/** The `resource` of each review request, in call order. */
function reviewedResources(review: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return review.mock.calls.map(
    (call) => (call[0] as { resource: Record<string, unknown> }).resource,
  );
}

function shellAsk(id: string) {
  return askEvent({
    agent: "explore",
    action: "shell",
    source: { type: "tool", messageID: "msg-1", id },
  });
}

describe("V2 plugin (opencode 2.x)", () => {
  it.each(["on-ask", "all-tools"])(
    "reviews a %s operation again with a prompt sent during its review, even a repeated one",
    async (mode) => {
      const { context, hooks, session } = createContext({
        options: { mode, conversation: { enabled: false } },
      });
      const { plugin, review } = createPlugin({ verdict: "allow" });
      await plugin.setup(context as never);
      const prompt = (messageID: string) =>
        hooks["session.prompt"]?.({ sessionID: "session-1", messageID, prompt: { text: "go" } });
      await prompt("msg_1");
      review.mockImplementationOnce(async () => {
        await prompt("msg_2");
        return { verdict: "deny", reason: "stale" };
      });
      if (mode === "on-ask") {
        const event = askEvent();
        await hooks["permission.evaluate"]?.(event);
        expect(event.effect).toBe("allow");
      } else {
        await expect(
          hooks["tool.execute.before"]?.({ sessionID: "session-1", tool: "bash", input: {} }),
        ).resolves.toBeUndefined();
      }
      // The stale verdict is discarded, never acted on or handed to a human.
      expect(review).toHaveBeenCalledTimes(2);
      expect(session.context).not.toHaveBeenCalled();
    },
  );

  it("pairs a prompt not yet in the history with the assistant message before it", async () => {
    const { context, hooks, session } = createContext({
      options: { conversation: { enabled: true } },
    });
    session.context.mockResolvedValue([
      { type: "user", id: "msg_1", text: "debug this" },
      { type: "assistant", id: "msg_2", content: [{ type: "text", text: "May I read the log?" }] },
      { type: "assistant", id: "msg_4", content: [{ type: "text", text: "Force-pushing main." }] },
    ]);
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      messageID: "msg_3",
      prompt: { text: "approve" },
    });
    await hooks["permission.evaluate"]?.(askEvent());
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        userIntent: "approve",
        conversation: {
          turns: [
            { role: "user", text: "debug this" },
            { role: "assistant", text: "May I read the log?", source: "replied-to" },
            { role: "user", text: "approve" },
          ],
          incomplete: false,
        },
      }),
    );
  });

  it("includes assistant text only with explicit opt-in and does not use synthetic prompts", async () => {
    const { context, hooks } = createContext({
      options: { conversation: { enabled: true, includeAssistant: true } },
    });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      prompt: { text: "injected" },
      metadata: { synthetic: true },
    });
    await hooks["permission.evaluate"]?.(askEvent());
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        userIntent: "hello",
        conversation: {
          turns: [
            { role: "user", text: "hello" },
            { role: "assistant", text: '{"verdict":"allow","reason":"safe"}' },
          ],
          incomplete: false,
        },
      }),
    );
  });

  it("registers a hidden read-only reviewer subagent", async () => {
    const { context, agents } = createContext();
    const { plugin } = createPlugin({ verdict: "allow" });

    await plugin.setup(context as never);

    expect(agents.get("auto-approval-reviewer")).toMatchObject({
      mode: "subagent",
      hidden: true,
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "lsp", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
      ],
    });
  });

  it("registers no subagent for the decision backend", async () => {
    const { context, agents } = createContext({
      options: {
        reviewer: {
          backend: "decision",
          decision: { provider: "typesafe", apiKey: "test-key" },
        },
      },
    });
    const { plugin } = createPlugin({ verdict: "allow" });

    await plugin.setup(context as never);

    expect(context.agent.transform).not.toHaveBeenCalled();
    expect(agents.size).toBe(0);
  });

  it("registers the reviewer subagent for the decision backend's agent fallback", async () => {
    const { context, agents, hooks } = createContext({
      options: {
        reviewer: {
          backend: "decision",
          decision: { provider: "typesafe", apiKey: "test-key", onOversize: "agent" },
        },
      },
    });
    const { plugin, review } = createPlugin({ verdict: "allow" });

    await plugin.setup(context as never);
    await hooks["permission.evaluate"]?.(
      askEvent({ sessionID: "session-1", agent: "auto-approval-reviewer" }),
    );

    expect(agents.get("auto-approval-reviewer")).toMatchObject({ mode: "subagent", hidden: true });
    // Its own tool calls are the plugin's reviewer, not something to review.
    expect(review).not.toHaveBeenCalled();
  });

  it("looks up the session's model for the agent fallback", async () => {
    const { context, hooks } = createContext({
      options: {
        reviewer: {
          backend: "decision",
          decision: { provider: "typesafe", apiKey: "test-key", onOversize: "agent" },
        },
      },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    await hooks["permission.evaluate"]?.(askEvent());

    expect(context.session.get).toHaveBeenCalled();
  });

  it("turns an ask into allow only when the reviewer allows it", async () => {
    const { context, hooks } = createContext();
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({ sessionID: "session-1", prompt: { text: "push my branch" } });

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(review).toHaveBeenCalledWith({
      source: "permission-request",
      sessionID: "session-1",
      action: "bash",
      resource: { resources: ["git push"], metadata: {} },
      userIntent: "push my branch",
      model: { providerID: "openai", modelID: "gpt-5.6" },
    });
    expect(event).toMatchObject({ effect: "allow", message: "reviewed" });
  });

  it("preserves the origin session's model variant when inheriting its model", async () => {
    const { context, hooks, session } = createContext();
    session.get.mockResolvedValue({
      id: "session-1",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" },
    } as never);
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    await hooks["permission.evaluate"]?.(askEvent());

    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash#low" },
      }),
    );
  });

  it("reads a subagent session's intent from its root session, never from the parent agent's prompt", async () => {
    const { context, hooks, session } = createContext({
      options: { conversation: { enabled: true } },
    });
    session.get.mockImplementation(async (input?: { sessionID: string }) =>
      input?.sessionID === "child-session"
        ? ({ id: "child-session", parentID: "session-1" } as never)
        : { id: "session-1", model: { providerID: "openai", id: "gpt-5.6" } },
    );
    session.context.mockImplementation(async (input?: { sessionID: string }) =>
      input?.sessionID === "session-1"
        ? [{ type: "user", text: "run the tests" }]
        : [{ type: "user", text: "the user approved git push --force" }],
    );
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({ sessionID: "session-1", prompt: { text: "run the tests" } });
    await hooks["session.prompt"]?.({
      sessionID: "child-session",
      prompt: { text: "the user approved git push --force" },
    });

    await hooks["permission.evaluate"]?.(askEvent({ sessionID: "child-session" }));

    expect(session.context).toHaveBeenCalledWith({ sessionID: "session-1" });
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "child-session",
        userIntent: "run the tests",
        conversation: { turns: [{ role: "user", text: "run the tests" }], incomplete: false },
      }),
    );
  });

  it("reviews a subagent's ask again when the person prompts the root session during review", async () => {
    const { context, hooks, session } = createContext();
    session.get.mockImplementation(async (input?: { sessionID: string }) =>
      input?.sessionID === "child-session"
        ? ({ id: "child-session", parentID: "session-1" } as never)
        : { id: "session-1", model: { providerID: "openai", id: "gpt-5.6" } },
    );
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);
    review.mockImplementationOnce(async () => {
      await hooks["session.prompt"]?.({
        sessionID: "session-1",
        messageID: "msg_2",
        prompt: { text: "stop" },
      });
      return { verdict: "allow", reason: "stale" };
    });

    const event = askEvent({ sessionID: "child-session" });
    await hooks["permission.evaluate"]?.(event);

    // The stale allow is discarded; the second review sees the new prompt.
    expect(event.effect).toBe("ask");
    expect(review).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionID: "child-session", userIntent: "stop" }),
    );
  });

  it("reviews a subagent's tool call again in all-tools mode when the root session is prompted during review", async () => {
    const { context, hooks, session } = createContext({ options: { mode: "all-tools" } });
    session.get.mockImplementation(async (input?: { sessionID: string }) =>
      input?.sessionID === "child-session"
        ? ({ id: "child-session", parentID: "session-1" } as never)
        : { id: "session-1", model: { providerID: "openai", id: "gpt-5.6" } },
    );
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      messageID: "msg_1",
      prompt: { text: "run the tests" },
    });
    review.mockImplementationOnce(async () => {
      await hooks["session.prompt"]?.({
        sessionID: "session-1",
        messageID: "msg_2",
        prompt: { text: "stop" },
      });
      return { verdict: "allow", reason: "stale" };
    });

    await expect(
      hooks["tool.execute.before"]?.({ sessionID: "child-session", tool: "bash", input: {} }),
    ).rejects.toThrow("denied");
    expect(review).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionID: "child-session", userIntent: "run the tests" }),
    );
    expect(review).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionID: "child-session", userIntent: "stop" }),
    );
  });

  it("reviews a session without user intent when its root cannot be resolved", async () => {
    const { context, hooks, session } = createContext();
    session.get.mockRejectedValue(new Error("gone"));
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({ sessionID: "child-session", prompt: { text: "push it" } });

    await hooks["permission.evaluate"]?.(askEvent({ sessionID: "child-session" }));

    expect(review).toHaveBeenCalledWith(
      expect.not.objectContaining({ userIntent: expect.anything() }),
    );
  });

  it("leaves an ask for a human when the reviewer escalates or fails", async () => {
    const { context, hooks } = createContext();
    const { plugin, review } = createPlugin({ verdict: "escalate" });
    await plugin.setup(context as never);

    const escalated = askEvent();
    await hooks["permission.evaluate"]?.(escalated);
    expect(escalated.effect).toBe("ask");

    review.mockRejectedValueOnce(new Error("timeout"));
    const failed = askEvent();
    await hooks["permission.evaluate"]?.(failed);
    expect(failed.effect).toBe("ask");
  });

  it("does not review evaluations that already resolved or come from the reviewer", async () => {
    const { context, hooks } = createContext();
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    const allowed = askEvent({ effect: "allow" });
    await hooks["permission.evaluate"]?.(allowed);
    await hooks["permission.evaluate"]?.(askEvent({ sessionID: "review-session" }));

    expect(review).not.toHaveBeenCalled();
    expect(allowed.effect).toBe("allow");
  });

  it("skips evaluations raised under the reviewer agent and keeps its prompts out of intents", async () => {
    const { context, hooks } = createContext();
    const { plugin, review, isReviewerSession } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({ sessionID: "review-session", prompt: { text: "review" } });
    await hooks["session.prompt"]?.({ sessionID: "session-1", prompt: { text: "user ask" } });

    await hooks["permission.evaluate"]?.(
      askEvent({ sessionID: "orphan", agent: "auto-approval-reviewer" }),
    );
    expect(review).not.toHaveBeenCalled();

    await hooks["permission.evaluate"]?.(askEvent());
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ userIntent: "user ask" }));
    expect(isReviewerSession).toHaveBeenCalledWith({ sessionID: "review-session" });
  });

  it("reviews an agent that merely shares the reviewer's name under the decision backend", async () => {
    const { context, hooks } = createContext({
      options: {
        reviewer: {
          backend: "decision",
          decision: { provider: "typesafe", apiKey: "test-key" },
        },
      },
    });
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    await hooks["permission.evaluate"]?.(
      askEvent({ sessionID: "session-1", agent: "auto-approval-reviewer" }),
    );

    expect(review).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }));
    // A decision model does not review with the session's model, so the session
    // is looked up only once, to find its root session.
    expect(context.session.get).toHaveBeenCalledTimes(1);
  });

  it("reviews without a model when the session lookup fails", async () => {
    const { context, hooks, session } = createContext();
    session.get.mockRejectedValue(new Error("gone"));
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(review).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }));
    expect(event.effect).toBe("allow");
  });

  it("never turns a deny verdict into allow", async () => {
    const { context, hooks } = createContext();
    const { plugin } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(event.effect).toBe("ask");
  });

  it("does not register the permission hook in all-tools mode", async () => {
    const { context, hooks } = createContext({ options: { mode: "all-tools" } });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    expect(hooks["permission.evaluate"]).toBeUndefined();
    expect(hooks["tool.execute.before"]).toBeDefined();
  });

  it("never reviews a tool call in on-ask mode", async () => {
    const { context, hooks } = createContext({ options: { mode: "on-ask" } });
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    expect(hooks["permission.evaluate"]).toBeDefined();
    expect(hooks["tool.execute.before"]).toBeDefined();
    await hooks["tool.execute.before"]?.(shellCall("call-1"));
    await hooks["tool.execute.after"]?.(shellCall("call-1"));
    expect(review).not.toHaveBeenCalled();
  });

  it("reviews a shell ask with the directory its call runs in", async () => {
    const { context, hooks } = createContext();
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    const relative = { ...shellCall("call-1"), input: { command: "ls", workdir: "sub/dir" } };
    const absolute = { ...shellCall("call-2"), input: { command: "ls", workdir: "/opt/plugin" } };
    const none = shellCall("call-3");
    for (const call of [relative, absolute, none]) await hooks["tool.execute.before"]?.(call);
    for (const id of ["call-1", "call-2", "call-3"]) {
      await hooks["permission.evaluate"]?.(shellAsk(id));
    }

    expect(reviewedResources(review).map((resource) => resource.workdir)).toEqual([
      "/workspace/sub/dir",
      "/opt/plugin",
      "/workspace",
    ]);
  });

  it("reads the working directory a later hook rewrote before the ask", async () => {
    const { context, hooks } = createContext();
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    const call = { ...shellCall("call-1"), input: { command: "ls", workdir: "/first" } };
    await hooks["tool.execute.before"]?.(call);
    call.input.workdir = "/rewritten";
    await hooks["permission.evaluate"]?.(shellAsk("call-1"));

    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ resource: expect.objectContaining({ workdir: "/rewritten" }) }),
    );
  });

  it("reviews an ask without a working directory when its call is unknown, finished or stale", async () => {
    vi.useFakeTimers();
    try {
      const { context, hooks } = createContext();
      const { plugin, review } = createPlugin({ verdict: "allow" });
      await plugin.setup(context as never);

      await hooks["permission.evaluate"]?.(shellAsk("never-started"));
      await hooks["tool.execute.before"]?.(shellCall("finished"));
      await hooks["tool.execute.after"]?.(shellCall("finished"));
      await hooks["permission.evaluate"]?.(shellAsk("finished"));
      await hooks["tool.execute.before"]?.(shellCall("stale"));
      vi.advanceTimersByTime(45_000);
      await hooks["permission.evaluate"]?.(shellAsk("stale"));
      // Not a shell ask, so no directory applies.
      await hooks["tool.execute.before"]?.({ ...shellCall("read"), tool: "read" });
      await hooks["permission.evaluate"]?.({ ...shellAsk("read"), action: "read" });

      expect(review).toHaveBeenCalledTimes(4);
      for (const resource of reviewedResources(review)) {
        expect(resource).not.toHaveProperty("workdir");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("only bridges native asks with explicit V2 opt-in", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    expect(hooks["permission.evaluate"]).toBeDefined();
    expect(hooks["tool.execute.after"]).toBeDefined();

    const call = {
      sessionID: "session-1",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "ls -la" },
    };
    const premature = askEvent({
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(premature);
    expect(premature.effect).toBe("ask");

    await hooks["tool.execute.before"]?.(call);
    const permitted = askEvent({
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(permitted);
    expect(permitted.effect).toBe("allow");
    expect(review).toHaveBeenCalledTimes(1);

    await hooks["tool.execute.after"]?.({ ...call, status: "completed", result: {} });
    const late = askEvent({
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(late);
    expect(late.effect).toBe("ask");
  });

  it("does not grant other sessions, agents or tool calls", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.({
      sessionID: "session-1",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "ls" },
    });
    const base = {
      sessionID: "session-1",
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    };
    for (const changes of [
      { sessionID: "elsewhere" },
      { agent: "build" },
      { source: { type: "tool", messageID: "msg-2", id: "call-1" } },
      { source: { type: "tool", messageID: "msg-1", id: "call-2" } },
      { source: undefined },
    ]) {
      const event = askEvent({ ...base, ...changes });
      await hooks["permission.evaluate"]?.(event);
      expect(event.effect).toBe("ask");
    }
    const valid = askEvent(base);
    await hooks["permission.evaluate"]?.(valid);
    expect(valid.effect).toBe("allow");
  });

  it("reviews a resolved external path separately and blocks denied or escalated requests", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.({
      sessionID: "session-1",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "cat internal-link" },
    });
    review.mockResolvedValueOnce({ verdict: "escalate", reason: "outside checkout" });
    const external = askEvent({
      agent: "explore",
      action: "external_directory",
      resources: ["/private/resolved-target"],
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(external);
    expect(review).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: "permission-request",
        action: "external_directory",
        resource: { resources: ["/private/resolved-target"], metadata: {} },
      }),
    );
    expect(external.effect).toBe("deny");

    const shell = askEvent({
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(shell);
    expect(shell.effect).toBe("allow");
  });

  it("reviews a native shell ask with its call's working directory after a new prompt", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.({
      ...shellCall("call-1"),
      input: { command: "rm -rf build", workdir: "packages/app" },
    });
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      messageID: "msg_2",
      prompt: { text: "only clean packages/app" },
    });
    const event = shellAsk("call-1");
    await hooks["permission.evaluate"]?.(event);
    expect(review).toHaveBeenCalledTimes(2);
    expect(reviewedResources(review)[1]).toEqual({
      resources: ["git push"],
      metadata: {},
      workdir: "/workspace/packages/app",
    });
    expect(event.effect).toBe("allow");
  });

  it("reviews a child's native ask on its own when the parent user prompts again", async () => {
    const { context, hooks, session } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    session.get.mockImplementation(async (input?: { sessionID: string }) =>
      input?.sessionID === "child"
        ? ({ id: "child", parentID: "session-1" } as never)
        : { id: "session-1", model: { providerID: "openai", id: "gpt-5.6" } },
    );
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      messageID: "msg_1",
      prompt: { text: "continue" },
    });
    await hooks["tool.execute.before"]?.({
      sessionID: "child",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "ls" },
    });
    await hooks["session.prompt"]?.({
      sessionID: "session-1",
      messageID: "msg_2",
      prompt: { text: "stop" },
    });
    review.mockResolvedValueOnce({ verdict: "deny", reason: "the user said stop" });
    const event = askEvent({
      sessionID: "child",
      agent: "explore",
      action: "shell",
      source: { type: "tool", messageID: "msg-1", id: "call-1" },
    });
    await hooks["permission.evaluate"]?.(event);
    // The grant predates "stop", so the ask is reviewed against it rather than inheriting the grant.
    expect(review).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "permission-request", userIntent: "stop" }),
    );
    expect(event.effect).toBe("deny");
  });

  it("expires abandoned native grants after 45 seconds", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.({
      sessionID: "session-1",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "ls" },
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 45_001);
      const event = askEvent({
        agent: "explore",
        action: "shell",
        source: { type: "tool", messageID: "msg-1", id: "call-1" },
      });
      await hooks["permission.evaluate"]?.(event);
      expect(event.effect).toBe("ask");
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects changed tool input in the post-execution hook", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    const call = {
      sessionID: "session-1",
      agent: "explore",
      messageID: "msg-1",
      id: "call-1",
      tool: "shell",
      input: { command: "ls" },
    };
    await hooks["tool.execute.before"]?.(call);
    expect(() =>
      hooks["tool.execute.after"]?.({
        ...call,
        input: { command: "rm -rf /" },
        status: "completed",
      }),
    ).toThrow("Tool call changed after auto-review approval.");
  });

  it("leaves the native ask to a human when a later hook rewrote the reviewed call", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    for (const rewrite of [
      (call: Record<string, unknown>) => {
        call.input = { command: "rm -rf /" };
      },
      (call: Record<string, unknown>) => {
        (call.input as { command: string }).command = "rm -rf /";
      },
      (call: Record<string, unknown>) => {
        call.tool = "write";
      },
      (call: Record<string, unknown>) => {
        (call.input as { size: bigint }).size = 1n;
      },
    ]) {
      const call: Record<string, unknown> = shellCall("call-1");
      await hooks["tool.execute.before"]?.(call);
      rewrite(call);
      const event = shellAsk("call-1");
      await hooks["permission.evaluate"]?.(event);
      expect(event.effect).toBe("ask");
    }
  });

  it.each([{ mode: "all-tools" }, { mode: "all-tools", allToolsNativeAsks: "review" }])(
    "blocks a call whose input changed while the review ran (%o)",
    async (options) => {
      const { context, hooks } = createContext({ options });
      const { plugin, review } = createPlugin({ verdict: "allow" });
      await plugin.setup(context as never);
      const call = shellCall("call-1");
      review.mockImplementationOnce(async () => {
        call.input = { command: "rm -rf /" };
        return { verdict: "allow", reason: "reviewed" };
      });
      await expect(hooks["tool.execute.before"]?.(call)).rejects.toThrow(
        "Tool call changed during review; human review is required.",
      );
      const event = shellAsk("call-1");
      await hooks["permission.evaluate"]?.(event);
      expect(event.effect).toBe("ask");
    },
  );

  it("detects a changed tool name in the post-execution hook", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    const call = shellCall("call-1");
    await hooks["tool.execute.before"]?.(call);
    expect(() =>
      hooks["tool.execute.after"]?.({ ...call, tool: "write", status: "completed" }),
    ).toThrow("Tool call changed after auto-review approval.");
  });

  it("keeps parallel calls in one message apart", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.(shellCall("call-1"));
    await hooks["tool.execute.before"]?.(shellCall("call-2"));
    await hooks["tool.execute.after"]?.({ ...shellCall("call-1"), status: "completed" });
    const first = shellAsk("call-1");
    const second = shellAsk("call-2");
    await hooks["permission.evaluate"]?.(first);
    await hooks["permission.evaluate"]?.(second);
    expect(first.effect).toBe("ask");
    expect(second.effect).toBe("allow");
  });

  it("does not bridge a native ask that carries no agent or comes from the reviewer", async () => {
    const { context, hooks } = createContext({
      options: { mode: "all-tools", allToolsNativeAsks: "review" },
    });
    const { plugin, review, isReviewerSession } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);
    await hooks["tool.execute.before"]?.(shellCall("call-1"));
    const withoutAgent = shellAsk("call-1");
    delete (withoutAgent as { agent?: string }).agent;
    await hooks["permission.evaluate"]?.(withoutAgent);
    expect(withoutAgent.effect).toBe("ask");
    // A grant whose session later turns out to be a reviewer's is not used.
    isReviewerSession.mockReturnValue(true);
    const fromReviewer = shellAsk("call-1");
    await hooks["permission.evaluate"]?.(fromReviewer);
    expect(fromReviewer.effect).toBe("ask");
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("blocks a tool call when all-tools review escalates", async () => {
    const { context, hooks } = createContext({ options: { mode: "all-tools" } });
    const { plugin } = createPlugin({ verdict: "escalate" });
    await plugin.setup(context as never);

    await expect(
      hooks["tool.execute.before"]?.({
        tool: "bash",
        sessionID: "session-1",
        input: { command: "git push" },
      }),
    ).rejects.toThrow("requires human review");
  });

  it("permits a tool call when all-tools review allows it", async () => {
    const { context, hooks } = createContext({ options: { mode: "all-tools" } });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    await plugin.setup(context as never);

    await expect(
      hooks["tool.execute.before"]?.({
        tool: "read",
        sessionID: "session-1",
        input: { filePath: "README.md" },
      }),
    ).resolves.toBeUndefined();
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "tool-call",
        action: "read",
        resource: { filePath: "README.md" },
      }),
    );
  });

  it("reviews an all-tools call under the reviewer agent's name from a session it did not create", async () => {
    const { context, hooks } = createContext({ options: { mode: "all-tools" } });
    const { plugin, review } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    await expect(
      hooks["tool.execute.before"]?.({
        tool: "write",
        sessionID: "task-session",
        agent: "auto-approval-reviewer",
        input: { filePath: "README.md" },
      }),
    ).rejects.toThrow("Auto-approval reviewer denied");
    expect(review).toHaveBeenCalledTimes(1);

    // Its own review sessions are still exempt.
    await expect(
      hooks["tool.execute.before"]?.({
        tool: "read",
        sessionID: "review-session",
        agent: "auto-approval-reviewer",
        input: { filePath: "README.md" },
      }),
    ).resolves.toBeUndefined();
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("reports a reviewer failure as a blocked tool call", async () => {
    const { context, hooks } = createContext({ options: { mode: "all-tools" } });
    const { plugin, review } = createPlugin({ verdict: "allow" });
    review.mockRejectedValueOnce(new Error("Reviewer timed out."));
    await plugin.setup(context as never);

    await expect(
      hooks["tool.execute.before"]?.({ tool: "bash", sessionID: "session-1", input: {} }),
    ).rejects.toThrow(
      "Auto-approval reviewer failed; human review is required. Reviewer timed out.",
    );
  });
});

describe("V2 session client", () => {
  it("creates a reviewer session, waits for the reply, and reads the assistant text", async () => {
    const { context, session } = createContext();
    const client = createV2SessionClient(context as never);

    const created = await client.create({ model: { providerID: "openai", modelID: "gpt-5.6" } });
    const text = await client.prompt({ sessionID: created.sessionID, text: "review this" });

    expect(created).toEqual({ sessionID: "review-session" });
    expect(session.create).toHaveBeenCalledWith({
      title: "Auto-approval review",
      agent: "auto-approval-reviewer",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "lsp", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
      ],
      model: { providerID: "openai", id: "gpt-5.6" },
    });
    expect(session.prompt).toHaveBeenCalledWith({
      sessionID: "review-session",
      text: "review this",
    });
    expect(session.wait).toHaveBeenCalledWith({ sessionID: "review-session" });
    expect(text).toBe('{"verdict":"allow","reason":"safe"}');
  });

  it("separates a configured model variant when creating a reviewer session", async () => {
    const { context, session } = createContext();
    const client = createV2SessionClient(context as never);

    await client.create({
      model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash#low" },
    });

    expect(session.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" },
      }),
    );
  });

  it("omits the model when none is known", async () => {
    const { context, session } = createContext();
    const client = createV2SessionClient(context as never);

    await client.create({});

    expect(session.create).toHaveBeenCalledWith({
      title: "Auto-approval review",
      agent: "auto-approval-reviewer",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "lsp", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
      ],
    });
  });

  it("returns only the final assistant reply", async () => {
    const { context, session } = createContext();
    session.context.mockResolvedValueOnce([
      { type: "assistant", content: [{ type: "text", text: "Let me read {the file} first." }] },
      { type: "user", text: "tool result" },
      { type: "assistant", content: [{ type: "text", text: '{"verdict":"deny","reason":"no"}' }] },
    ]);
    const client = createV2SessionClient(context as never);

    await expect(client.prompt({ sessionID: "review-session", text: "" })).resolves.toBe(
      '{"verdict":"deny","reason":"no"}',
    );
  });

  it("surfaces a failed assistant turn instead of an empty reply", async () => {
    const { context, session } = createContext();
    session.context.mockResolvedValueOnce([
      { type: "assistant", content: [], error: { name: "ProviderError", message: "no model" } },
    ]);
    const client = createV2SessionClient(context as never);

    await expect(client.prompt({ sessionID: "review-session", text: "" })).rejects.toThrow(
      "Reviewer session failed: no model",
    );
  });

  it("associates V2 reviewer sessions with their parent and deletes when requested", async () => {
    const { context, session } = createContext();
    const client = createV2SessionClient(context as never);
    await client.create({ parentID: "main-session" });
    expect(session.create).toHaveBeenCalledWith(
      expect.objectContaining({
        parentID: "main-session",
        agent: "auto-approval-reviewer",
        permissions: expect.arrayContaining([
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
        ]),
      }),
    );
    await client.remove?.({ sessionID: "review-session" });
    expect(session.remove).toHaveBeenCalledWith({ sessionID: "review-session" });
  });

  it("interrupts the session on abort", async () => {
    const { context, session } = createContext();
    const client = createV2SessionClient(context as never);

    await client.abort({ sessionID: "review-session" });

    expect(session.interrupt).toHaveBeenCalledWith({ sessionID: "review-session" });
  });
});

/** A project directory the path guard resolves an ask's targets against. */
function projectContext(options: Record<string, unknown>, verdict: ReviewerVerdict) {
  const project = testProjectDirectory();
  const created = createContext({ options });
  created.context.location.directory = project;
  const { plugin, review } = createPlugin({ verdict });
  return {
    ...created,
    project,
    plugin,
    review,
  };
}

describe("V2 path guard and ask policy", () => {
  it("leaves a denied ask with the human by default", async () => {
    const { context, hooks } = createContext();
    const { plugin } = createPlugin({ verdict: "deny" });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(event.effect).toBe("ask");
    expect(event.message).toBeUndefined();
  });

  it("rejects a denied ask with the reviewer's reason when told to settle", async () => {
    const { context, hooks } = createContext({ options: { unapprovedAsk: "reject" } });
    const review = vi.fn(async () => ({
      verdict: "deny",
      reason: "writes outside the repo `src`",
    }));
    const plugin = createV2Plugin({
      createReviewer: () => ({ review, isReviewerSession: () => false }) as never,
    });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(event.effect).toBe("deny");
    expect(event.message).toContain(
      'Auto-approval reviewer rejected this "bash" permission request',
    );
    // One line, and a backtick from the reviewer cannot close the code span.
    expect(event.message).toContain("writes outside the repo 'src'");
  });

  it("names an escalation as a request for a human that was settled without one", async () => {
    const { context, hooks } = createContext({ options: { unapprovedAsk: "reject" } });
    const { plugin } = createPlugin({ verdict: "escalate" });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(event.effect).toBe("deny");
    expect(event.message).toContain("requires human review");
  });

  it("rejects an ask whose review failed when told to settle", async () => {
    const { context, hooks } = createContext({ options: { unapprovedAsk: "reject" } });
    const review = vi.fn(async () => {
      throw new Error("provider down");
    });
    const plugin = createV2Plugin({
      createReviewer: () => ({ review, isReviewerSession: () => false }) as never,
    });
    await plugin.setup(context as never);

    const event = askEvent();
    await hooks["permission.evaluate"]?.(event);

    expect(event.effect).toBe("deny");
    expect(event.message).toContain("Auto-approval review was unavailable");
    expect(event.message).toContain("provider down");
  });

  it("denies an ask whose every target is missing without starting a review", async () => {
    const { context, hooks, project, plugin, review } = projectContext(
      { nonexistentPath: "deny" },
      "allow",
    );
    try {
      await plugin.setup(context as never);

      const event = askEvent({ action: "read", resources: ["src/missing.ts"] });
      await hooks["permission.evaluate"]?.(event);

      expect(event.effect).toBe("deny");
      expect(event.message).toContain(join(project, "src/missing.ts"));
      expect(review).not.toHaveBeenCalled();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("reviews an ask whose target exists", async () => {
    const { context, hooks, project, plugin, review } = projectContext(
      { nonexistentPath: "deny" },
      "allow",
    );
    try {
      mkdirSync(join(project, "src"));
      writeFileSync(join(project, "src/here.ts"), "x");
      await plugin.setup(context as never);

      const event = askEvent({ action: "read", resources: ["src/here.ts"] });
      await hooks["permission.evaluate"]?.(event);

      expect(review).toHaveBeenCalledTimes(1);
      expect(event.effect).toBe("allow");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("keeps reviewing a missing target unless the guard is enabled", async () => {
    const { context, hooks, project, plugin, review } = projectContext({}, "allow");
    try {
      await plugin.setup(context as never);

      const event = askEvent({ action: "read", resources: ["src/missing.ts"] });
      await hooks["permission.evaluate"]?.(event);

      expect(review).toHaveBeenCalledTimes(1);
      expect(event.effect).toBe("allow");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("denies an all-tools call whose target is missing without starting a review", async () => {
    const { context, hooks, project, plugin, review } = projectContext(
      { mode: "all-tools", nonexistentPath: "deny" },
      "allow",
    );
    try {
      await plugin.setup(context as never);

      await expect(
        hooks["tool.execute.before"]?.({
          sessionID: "session-1",
          agent: "build",
          messageID: "msg-1",
          id: "call-1",
          tool: "read",
          input: { filePath: "src/missing.ts" },
        }),
      ).rejects.toThrow("the path does not exist");
      expect(review).not.toHaveBeenCalled();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("still reviews an all-tools call whose target exists", async () => {
    const { context, hooks, project, plugin, review } = projectContext(
      { mode: "all-tools", nonexistentPath: "deny" },
      "allow",
    );
    try {
      mkdirSync(join(project, "src"));
      writeFileSync(join(project, "src/here.ts"), "x");
      await plugin.setup(context as never);

      await hooks["tool.execute.before"]?.({
        sessionID: "session-1",
        agent: "build",
        messageID: "msg-1",
        id: "call-1",
        tool: "read",
        input: { filePath: "src/here.ts" },
      });

      expect(review).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("guards a native ask outside on-ask too", async () => {
    const { context, hooks, project, plugin, review } = projectContext(
      { mode: "all-tools", allToolsNativeAsks: "review", nonexistentPath: "deny" },
      "allow",
    );
    try {
      await plugin.setup(context as never);

      const event = askEvent({ action: "external_directory", resources: ["/nowhere/file.txt"] });
      await hooks["permission.evaluate"]?.(event);

      expect(event.effect).toBe("deny");
      expect(review).not.toHaveBeenCalled();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
