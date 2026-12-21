import { describe, expect, it } from "vite-plus/test";

import {
  refusedReviewerCall,
  reviewerPermission,
  withoutShellEscapes,
} from "./reviewer-sessions.js";

describe("reviewerPermission", () => {
  it.each(["read", "grep", "glob", "external_directory"])("allows %s", (action) => {
    expect(reviewerPermission({ action, sandboxed: false }).effect).toBe("allow");
  });

  it("allows shell only once the command runs in the read-only sandbox", () => {
    expect(reviewerPermission({ action: "shell", sandboxed: true }).effect).toBe("allow");
    expect(reviewerPermission({ action: "shell", sandboxed: false }).effect).toBe("deny");
  });

  it.each(["edit", "webfetch", "shell_unsandboxed", "external_tool", "question"])(
    "denies %s",
    (action) => {
      expect(reviewerPermission({ action, sandboxed: true })).toEqual({
        effect: "deny",
        message: expect.stringContaining(`"${action}"`),
      });
    },
  );
});

describe("refusedReviewerCall", () => {
  it("lets the reviewer's tools run", () => {
    expect(refusedReviewerCall({ tool: "read", input: {} })).toBeUndefined();
    expect(refusedReviewerCall({ tool: "shell", input: { command: "ls" } })).toBeUndefined();
    expect(
      refusedReviewerCall({ tool: "shell", input: { command: "ls", unsandboxed: false } }),
    ).toBeUndefined();
  });

  it.each<[string, { tool: string; input: unknown }]>([
    ["another tool", { tool: "edit", input: {} }],
    ["a shell call without a command", { tool: "shell", input: {} }],
    ["an unsandboxed command", { tool: "shell", input: { command: "ls", unsandboxed: true } }],
    ["a background command", { tool: "shell", input: { command: "ls", background: true } }],
  ])("refuses %s", (_name, call) => {
    expect(refusedReviewerCall(call)).toEqual(expect.any(String));
  });
});

describe("withoutShellEscapes", () => {
  it("drops the escape parameters and their required entries", () => {
    expect(
      withoutShellEscapes({
        type: "object",
        properties: { command: { type: "string" }, unsandboxed: {}, background: {} },
        required: ["command", "background"],
      }),
    ).toEqual({
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    });
  });

  it("leaves a schema without properties alone", () => {
    expect(withoutShellEscapes({ type: "object" })).toEqual({ type: "object" });
  });
});
