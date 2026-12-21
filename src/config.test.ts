import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { defaultInstructions, parsePluginConfiguration } from "./config.js";

describe("parsePluginConfiguration", () => {
  it("defaults to reviewing missing paths with no additional sandbox access", () => {
    expect(parsePluginConfiguration({ options: undefined })).toEqual({
      nonexistentPath: "review",
      auditLog: { enabled: false, includeCommand: false },
      reviewer: {
        model: { providerID: "openai", id: "codex-auto-review" },
        reasoningEffort: "medium",
        maxInputBytes: 512_000,
        instructions: defaultInstructions.join("\n"),
        maxInstructionsChars: 4_000,
        timeoutMs: 120_000,
        maxConcurrentReviews: 4,
        maxReviewAttempts: 1,
        redact: { enabled: true, patterns: [] },
      },
      sandbox: { allowWrite: [], denyWrite: [], allowedDomains: [], gpu: false, kfd: false },
      trustedProjects: [],
      unreviewedTools: [],
    });
  });

  it("reads all sections from flat options and joins non-blank instructions", () => {
    const path = join(process.cwd(), "audit.jsonl");
    const options = {
      nonexistentPath: "deny",
      auditLog: { enabled: true, includeCommand: true, path },
      reviewer: {
        model: "openrouter/anthropic/claude-sonnet-5.5#high",
        reasoningEffort: "low",
        maxInputBytes: 4_000_000,
        timeoutMs: 600_000,
        instructions: [" Check tests. ", "", "  Check docs.  "],
        maxInstructionsChars: 200_000,
        maxConcurrentReviews: 32,
        maxReviewAttempts: 5,
        redact: { enabled: false, patterns: ["internal:[a-z]+"] },
      },
      sandbox: {
        allowWrite: ["~/cache"],
        denyWrite: ["settings.json"],
        allowedDomains: ["example.org"],
        gpu: true,
        kfd: true,
      },
      trustedProjects: ["~", "~/work", "/srv/repo"],
      unreviewedTools: ["deepwiki_*", "context-7.resolve"],
    };
    expect(parsePluginConfiguration({ options })).toEqual({
      ...options,
      reviewer: {
        model: { providerID: "openrouter", id: "anthropic/claude-sonnet-5.5", variant: "high" },
        reasoningEffort: "low",
        maxInputBytes: 4_000_000,
        timeoutMs: 600_000,
        instructions: "Check tests.\nCheck docs.",
        maxInstructionsChars: 200_000,
        maxConcurrentReviews: 32,
        maxReviewAttempts: 5,
        redact: options.reviewer.redact,
      },
    });
  });

  it.each<[string, unknown]>([
    ["nonexistentPath", { nonexistentPath: "allow" }],
    ["auditLog.enabled", { auditLog: { enabled: 1 } }],
    ["auditLog.includeCommand", { auditLog: { includeCommand: "yes" } }],
    ["auditLog.path", { auditLog: { path: "relative.jsonl" } }],
    ...["", "codex-auto-review", "openai/", "/codex", "openai/a#", "openai/a b"].map<
      [string, unknown]
    >((model) => ["model", { reviewer: { model } }]),
    ["reasoningEffort", { reviewer: { reasoningEffort: "maximum" } }],
    ["sdkPath", { reviewer: { sdkPath: "/opt/codex-sdk" } }],
    ...[999, 4_000_001, 1_000.5].map<[string, unknown]>((maxInputBytes) => [
      "maxInputBytes",
      { reviewer: { maxInputBytes } },
    ]),
    ...[0, 600_001].map<[string, unknown]>((timeoutMs) => [
      "timeoutMs",
      { reviewer: { timeoutMs } },
    ]),
    ["instructions", { reviewer: { instructions: ["ok", 42] } }],
    ...[3_999, 200_001, 4_000.5].map<[string, unknown]>((maxInstructionsChars) => [
      "maxInstructionsChars",
      { reviewer: { maxInstructionsChars } },
    ]),
    ...[0, 33, 2.5].map<[string, unknown]>((maxConcurrentReviews) => [
      "maxConcurrentReviews",
      { reviewer: { maxConcurrentReviews } },
    ]),
    ...[0, 6, 2.5].map<[string, unknown]>((maxReviewAttempts) => [
      "maxReviewAttempts",
      { reviewer: { maxReviewAttempts } },
    ]),
    ["redact.enabled", { reviewer: { redact: { enabled: "yes" } } }],
    ...[[""], ["["], ["a*"], ["x".repeat(501)], Array<string>(51).fill("x"), [42]].map<
      [string, unknown]
    >((patterns) => ["patterns", { reviewer: { redact: { patterns } } }]),
    ["allowWrite", { sandbox: { allowWrite: "cache" } }],
    ["denyWrite", { sandbox: { denyWrite: [""] } }],
    ["allowedDomains", { sandbox: { allowedDomains: Array<string>(201).fill("example.org") } }],
    ...["relative", "~user", ""].map<[string, unknown]>((path) => [
      "trustedProjects",
      { trustedProjects: [path] },
    ]),
    ...["", "a b", "x/y"].map<[string, unknown]>((name) => [
      "unreviewedTools",
      { unreviewedTools: [name] },
    ]),
  ])("rejects invalid %s", (field, options) => {
    expect(() => parsePluginConfiguration({ options })).toThrow(`"${field.split(".").at(-1)}"`);
  });

  it.each([
    { mode: "all-tools" },
    { auditLog: { extra: true } },
    { conversation: { includeAssistant: true } },
    { reviewer: { backend: "agent" } },
    { reviewer: { redact: { apiKeys: [] } } },
    { sandbox: { extra: true } },
  ])("rejects unknown keys in %j", (options) => {
    expect(() => parsePluginConfiguration({ options })).toThrow(/unrecognized_keys/);
  });

  it("requires an absolute audit log path when enabled", () => {
    expect(() => parsePluginConfiguration({ options: { auditLog: { enabled: true } } })).toThrow(
      /auditLog\.path must be an absolute path when enabled/,
    );
  });

  it("keeps the default instructions when the configured ones are blank", () => {
    for (const instructions of [" \n ", ["", "  "]]) {
      expect(
        parsePluginConfiguration({ options: { reviewer: { instructions } } }).reviewer.instructions,
      ).toBe(defaultInstructions.join("\n"));
    }
  });

  it("replaces the default instructions whole with configured ones", () => {
    expect(
      parsePluginConfiguration({ options: { reviewer: { instructions: ["Allow builds."] } } })
        .reviewer.instructions,
    ).toBe("Allow builds.");
  });

  it("checks the joined instruction length against the default and configured limits", () => {
    const instructions = ["x".repeat(4_000), "y"];
    expect(() => parsePluginConfiguration({ options: { reviewer: { instructions } } })).toThrow(
      /reviewer\.instructions must be at most 4000 characters/,
    );
    expect(
      parsePluginConfiguration({
        options: { reviewer: { instructions, maxInstructionsChars: 4_002 } },
      }).reviewer.instructions,
    ).toBe(instructions.join("\n"));
  });

  it("rejects instructions that alone consume the UTF-8 input budget", () => {
    const instructions = "é".repeat(500);
    expect(() =>
      parsePluginConfiguration({ options: { reviewer: { instructions, maxInputBytes: 1_000 } } }),
    ).toThrow(/instructions leave no room.*reviewer\.maxInputBytes/);
    expect(
      parsePluginConfiguration({ options: { reviewer: { instructions, maxInputBytes: 1_001 } } })
        .reviewer.instructions,
    ).toBe(instructions);
  });
});
