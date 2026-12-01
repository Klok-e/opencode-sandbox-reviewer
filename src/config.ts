import { isAbsolute } from "node:path";

import * as z from "zod/mini";

export type PluginConfiguration = {
  /**
   * `deny` refuses an ask whose every targeted path is missing without
   * starting a review; `review` leaves it to the reviewer.
   */
  nonexistentPath: "review" | "deny";
  auditLog: { enabled: boolean; includeCommand: boolean; path?: string };
  conversation: { includeAssistant: boolean };
  reviewer: {
    /** A Codex model name; Codex's own default when unset. */
    model?: string;
    /** The installed `@openai/codex-sdk` directory, used instead of the plugin's own copy. */
    sdkPath?: string;
    /** Prompts longer than this, in UTF-8 bytes, fail unsent. */
    maxInputBytes: number;
    timeoutMs: number;
    /** The user's own review policy, added to every review as trusted guidance. */
    instructions?: string;
    /** Reviews running at once; more wait for a slot, then fail. */
    maxConcurrentReviews: number;
    /** Attempts per review before its failure settles the ask; 1 disables retries. */
    maxReviewAttempts: number;
    /** Credentials replaced before anything reaches the reviewer. */
    redact: { enabled: boolean; patterns: string[] };
  };
  sandbox: {
    /** Writable paths besides the workspace and the default caches. */
    allowWrite: string[];
    /** Read-only paths besides the default protected files. */
    denyWrite: string[];
    /** Hosts sandboxed commands may reach; none by default. */
    allowedDomains: string[];
  };
  /**
   * Directories whose projects' `.opencode/sandbox-reviewer.jsonc` is loaded,
   * each covering the folders under it; `~` is the home directory.
   */
  trustedProjects: string[];
  /** Names of tools outside OpenCode's built-ins whose calls skip the review; `*` matches any run. */
  unreviewedTools: string[];
};

/**
 * Keeps one review to a bounded cost and leaves Codex room to read files
 * before its context fills.
 */
const defaultMaxInputBytes = 200_000;

/**
 * Instructions are sent with every review, so by default they are kept to a
 * short policy rather than a document. `reviewer.maxInstructionsChars` raises
 * the limit up to the ceiling.
 */
const defaultMaxInstructionsChars = 4_000;
const maxInstructionsCharsCeiling = 200_000;

/** A pattern that compiles and cannot match the empty string (it would match everywhere). */
function isRegExp(source: string): boolean {
  try {
    return !new RegExp(source).test("");
  } catch {
    return false;
  }
}

const pathListSchema = z.array(z.string().check(z.minLength(1))).check(z.maxLength(200));

/** The sandbox lists, shared by the plugin options and a project's own file. */
export const sandboxListsSchema = z.strictObject({
  allowWrite: z.optional(pathListSchema),
  denyWrite: z.optional(pathListSchema),
  allowedDomains: z.optional(pathListSchema),
});

const pluginConfigurationSchema = z.strictObject({
  unreviewedTools: z.optional(
    z.array(z.string().check(z.regex(/^[\w.*-]+$/))).check(z.maxLength(200)),
  ),
  trustedProjects: z.optional(
    z
      .array(
        z
          .string()
          .check(z.refine((path) => isAbsolute(path) || path === "~" || path.startsWith("~/"))),
      )
      .check(z.maxLength(200)),
  ),
  nonexistentPath: z.optional(z.enum(["review", "deny"] as const)),
  auditLog: z.optional(
    z.strictObject({
      enabled: z.optional(z.boolean()),
      includeCommand: z.optional(z.boolean()),
      path: z.optional(z.string().check(z.refine(isAbsolute))),
    }),
  ),
  conversation: z.optional(z.strictObject({ includeAssistant: z.optional(z.boolean()) })),
  reviewer: z.optional(
    z.strictObject({
      model: z.optional(z.string().check(z.minLength(1))),
      sdkPath: z.optional(z.string().check(z.refine(isAbsolute))),
      maxInputBytes: z.optional(z.int().check(z.gte(1_000), z.lte(4_000_000))),
      timeoutMs: z.optional(z.number().check(z.gte(1), z.lte(600_000))),
      instructions: z.optional(z.union([z.string(), z.array(z.string())])),
      maxInstructionsChars: z.optional(
        z.int().check(z.gte(defaultMaxInstructionsChars), z.lte(maxInstructionsCharsCeiling)),
      ),
      maxConcurrentReviews: z.optional(z.int().check(z.gte(1), z.lte(32))),
      maxReviewAttempts: z.optional(z.int().check(z.gte(1), z.lte(5))),
      redact: z.optional(
        z.strictObject({
          enabled: z.optional(z.boolean()),
          patterns: z.optional(
            z
              .array(z.string().check(z.minLength(1), z.maxLength(500), z.refine(isRegExp)))
              .check(z.maxLength(50)),
          ),
        }),
      ),
    }),
  ),
  sandbox: z.optional(sandboxListsSchema),
});

export function parsePluginConfiguration(input: { options: unknown }): PluginConfiguration {
  const result = z.safeParse(pluginConfigurationSchema, input.options ?? {});
  if (!result.success) {
    throw invalidOptions(result.error.message);
  }
  const options = result.data;
  const reviewer = options.reviewer;
  const instructions = reviewerInstructions({
    input: reviewer?.instructions,
    maxChars: reviewer?.maxInstructionsChars ?? defaultMaxInstructionsChars,
  });
  const maxInputBytes = reviewer?.maxInputBytes ?? defaultMaxInputBytes;
  if (instructions !== undefined && Buffer.byteLength(instructions, "utf8") >= maxInputBytes) {
    // Every review would be too large; that fails at startup instead.
    throw invalidOptions(
      `reviewer.instructions leave no room for the operation within reviewer.maxInputBytes (${maxInputBytes.toLocaleString("en-US")}).`,
    );
  }
  return {
    nonexistentPath: options.nonexistentPath ?? "review",
    auditLog: auditConfiguration(options.auditLog),
    conversation: { includeAssistant: options.conversation?.includeAssistant ?? false },
    reviewer: {
      ...reviewerConfiguration(reviewer),
      maxInputBytes,
      ...(instructions === undefined ? {} : { instructions }),
    },
    sandbox: sandboxLists(options.sandbox),
    trustedProjects: options.trustedProjects ?? [],
    unreviewedTools: options.unreviewedTools ?? [],
  };
}

/** Parsed sandbox lists with the missing ones empty. */
export function sandboxLists(
  input: z.infer<typeof sandboxListsSchema> | undefined,
): PluginConfiguration["sandbox"] {
  return {
    allowWrite: input?.allowWrite ?? [],
    denyWrite: input?.denyWrite ?? [],
    allowedDomains: input?.allowedDomains ?? [],
  };
}

type ReviewerOptions = z.infer<typeof pluginConfigurationSchema>["reviewer"];

function reviewerConfiguration(
  reviewer: ReviewerOptions,
): Omit<PluginConfiguration["reviewer"], "maxInputBytes" | "instructions"> {
  return {
    ...(reviewer?.model === undefined ? {} : { model: reviewer.model }),
    ...(reviewer?.sdkPath === undefined ? {} : { sdkPath: reviewer.sdkPath }),
    timeoutMs: reviewer?.timeoutMs ?? 120_000,
    maxConcurrentReviews: reviewer?.maxConcurrentReviews ?? 4,
    maxReviewAttempts: reviewer?.maxReviewAttempts ?? 1,
    redact: {
      enabled: reviewer?.redact?.enabled ?? true,
      patterns: reviewer?.redact?.patterns ?? [],
    },
  };
}

function auditConfiguration(
  input: z.infer<typeof pluginConfigurationSchema>["auditLog"],
): PluginConfiguration["auditLog"] {
  const configuration = {
    enabled: input?.enabled ?? false,
    includeCommand: input?.includeCommand ?? false,
    ...(input?.path === undefined ? {} : { path: input.path }),
  };
  if (configuration.enabled && configuration.path === undefined) {
    throw invalidOptions("auditLog.path must be an absolute path when enabled.");
  }
  return configuration;
}

/**
 * Joins the configured instructions into one block. An array is the readable
 * form in JSON, which cannot hold a multi-line string; blank entries are
 * dropped so a list can be commented out line by line.
 */
function reviewerInstructions({
  input,
  maxChars,
}: {
  input: string | string[] | undefined;
  maxChars: number;
}): string | undefined {
  const lines = (typeof input === "string" ? [input] : (input ?? []))
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return undefined;
  const text = lines.join("\n");
  if (text.length > maxChars) {
    const hint =
      maxChars < maxInstructionsCharsCeiling
        ? `; raise reviewer.maxInstructionsChars (up to ${maxInstructionsCharsCeiling}) to allow more`
        : "";
    throw invalidOptions(`reviewer.instructions must be at most ${maxChars} characters${hint}.`);
  }
  return text;
}

/** The error for plugin options that cannot start the plugin; every such message shares one prefix. */
function invalidOptions(detail: string): Error {
  return new Error(`Invalid opencode-sandbox-reviewer options: ${detail}`);
}
