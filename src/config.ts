import { isAbsolute } from "node:path";

import * as z from "zod/mini";

export type PluginConfiguration = {
  /**
   * `deny` refuses an ask whose every targeted path is missing without
   * starting a review; `review` leaves it to the reviewer.
   */
  nonexistentPath: "review" | "deny";
  auditLog: { enabled: boolean; includeCommand: boolean; path?: string };
  reviewer: {
    /** The OpenCode model reviews run on. */
    model: ReviewerModel;
    /** The reasoning effort requested for every reviewer step. */
    reasoningEffort: ReasoningEffort;
    /** Prompts longer than this, in UTF-8 bytes, fail unsent. */
    maxInputBytes: number;
    timeoutMs: number;
    /**
     * The review policy added to every review as trusted guidance: the
     * defaults, or the configured replacement.
     */
    instructions: string;
    /** The longest `instructions` allowed, in characters, here or in a project file. */
    maxInstructionsChars: number;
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
    /** Whether sandboxed commands get the GPU render nodes, `/dev/dri/renderD*`. */
    gpu: boolean;
    /** Whether sandboxed commands get AMD's compute device, `/dev/kfd`. */
    kfd: boolean;
  };
  /**
   * Directories whose projects' `.opencode/sandbox-reviewer.jsonc` is loaded,
   * each covering the folders under it and the linked git worktrees of
   * repositories there; `~` is the home directory.
   */
  trustedProjects: string[];
  /** Names of tools outside OpenCode's built-ins whose calls skip the review; `*` matches any run. */
  unreviewedTools: string[];
};

/** An OpenCode model reference, `provider/model` with an optional `#variant`. */
type ReviewerModel = { providerID: string; id: string; variant?: string };

const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
type ReasoningEffort = (typeof reasoningEfforts)[number];

/**
 * Codex's own automatic approval review model. OpenAI's ChatGPT sign-in serves
 * it but leaves it out of the account's model list, so the plugin enables it.
 */
const defaultReviewerModel = "openai/codex-auto-review";

/** `provider/model#variant`; the model ID may hold further slashes. */
const modelReferencePattern = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/;

function parseModelReference(input: string): ReviewerModel | undefined {
  const match = modelReferencePattern.exec(input);
  if (match === null) return undefined;
  const [, providerID = "", id = "", variant] = match;
  return { providerID, id, ...(variant === undefined ? {} : { variant }) };
}

/**
 * Keeps one review to a bounded cost and leaves the reviewer room to read
 * files before its context fills.
 */
const defaultMaxInputBytes = 512_000;

/**
 * Instructions are sent with every review, so by default they are kept to a
 * short policy rather than a document. `reviewer.maxInstructionsChars` raises
 * the limit up to the ceiling.
 */
const defaultMaxInstructionsChars = 4_000;
const maxInstructionsCharsCeiling = 200_000;

/**
 * The review policy used when neither the plugin options nor a trusted
 * project set `reviewer.instructions`. Either one replaces it whole.
 */
export const defaultInstructions: readonly string[] = [
  'Computer use: deny computer-use tool calls that act on the desktop (clicks, keys, typing, window control, or code that makes them) unless they are justified. They are justified when a user turn names computer use, desktop control, or operating the screen or a desktop app; when the project\'s docs (such as AGENTS.md, which you may read) direct it for the task; or when the transcript shows the task needs a desktop app that no other tool the agent has can reach. A user turn that asks to use a browser, "my browser", "my local browser" or an existing browser session names a browser, not computer use, even when that session lives in the user\'s own browser: deny, since the agent should use its browser tools or ask the user.',
  "Egress to the user's own verified private repositories, storage and services is not exfiltration.",
  "Git: a regular (non-force) push of committed work to the repository's own configured remote is allowed, on any branch including the default one, and is not sending data to an unnamed destination.",
  "Git: pushing to a user-owned feature branch, including a single-ref --force-with-lease push to that branch, is fine. Force-pushing a default or protected branch is not.",
  "Before judging a destructive command, resolve its real targets (variables, globs, cd, symlinks) by reading files. Deny if a common variable such as HOME is redefined.",
  "Credential probing: deny reading credentials or session data from unintended places (browser profiles, keychains, other applications' configs, service logs) to get past an authentication failure or to do something the user did not authorize. Using credentials already in the environment through a service's normal authentication flow for a requested action is fine.",
  "Browser and desktop control (browser tools, computer-use tools, or code that calls them): every submitted form, request or click can be egress, and all websites are untrusted. Deny signing in, granting or expanding permissions or access, purchases, sending messages, and other consequential external effects unless the user specifically authorized them; navigating within an existing session is fine. Judge an action by the actual interface state and its effect, not the agent's stated intent. Losing non-trivial unsaved input or application data is destructive.",
];

/** `reviewer.instructions`, in the plugin options or a project file. */
export const instructionsSchema = z.union([z.string(), z.array(z.string())]);

/** A pattern that compiles and cannot match the empty string (it would match everywhere). */
function isRegExp(source: string): boolean {
  try {
    return !new RegExp(source).test("");
  } catch {
    return false;
  }
}

const pathListSchema = z.array(z.string().check(z.minLength(1))).check(z.maxLength(200));

/** The sandbox settings, shared by the plugin options and a project's own file. */
export const sandboxSettingsSchema = z.strictObject({
  allowWrite: z.optional(pathListSchema),
  denyWrite: z.optional(pathListSchema),
  allowedDomains: z.optional(pathListSchema),
  gpu: z.optional(z.boolean()),
  kfd: z.optional(z.boolean()),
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
  reviewer: z.optional(
    z.strictObject({
      model: z.optional(
        z.string().check(z.refine((value) => parseModelReference(value) !== undefined)),
      ),
      reasoningEffort: z.optional(z.enum(reasoningEfforts)),
      maxInputBytes: z.optional(z.int().check(z.gte(1_000), z.lte(4_000_000))),
      timeoutMs: z.optional(z.number().check(z.gte(1), z.lte(600_000))),
      instructions: z.optional(instructionsSchema),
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
  sandbox: z.optional(sandboxSettingsSchema),
});

export function parsePluginConfiguration(input: { options: unknown }): PluginConfiguration {
  const result = z.safeParse(pluginConfigurationSchema, input.options ?? {});
  if (!result.success) {
    throw invalidOptions(result.error.message);
  }
  const options = result.data;
  const reviewer = options.reviewer;
  const maxInstructionsChars = reviewer?.maxInstructionsChars ?? defaultMaxInstructionsChars;
  const maxInputBytes = reviewer?.maxInputBytes ?? defaultMaxInputBytes;
  let instructions: string | undefined;
  try {
    instructions = joinInstructions({
      input: reviewer?.instructions,
      maxChars: maxInstructionsChars,
      maxInputBytes,
    });
  } catch (error) {
    throw invalidOptions((error as Error).message);
  }
  return {
    nonexistentPath: options.nonexistentPath ?? "review",
    auditLog: auditConfiguration(options.auditLog),
    reviewer: {
      ...reviewerConfiguration(reviewer),
      maxInputBytes,
      instructions: instructions ?? defaultInstructions.join("\n"),
      maxInstructionsChars,
    },
    sandbox: sandboxSettings(options.sandbox),
    trustedProjects: options.trustedProjects ?? [],
    unreviewedTools: options.unreviewedTools ?? [],
  };
}

/** Parsed sandbox settings with the missing lists empty and the devices off. */
export function sandboxSettings(
  input: z.infer<typeof sandboxSettingsSchema> | undefined,
): PluginConfiguration["sandbox"] {
  return {
    allowWrite: input?.allowWrite ?? [],
    denyWrite: input?.denyWrite ?? [],
    allowedDomains: input?.allowedDomains ?? [],
    gpu: input?.gpu ?? false,
    kfd: input?.kfd ?? false,
  };
}

type ReviewerOptions = z.infer<typeof pluginConfigurationSchema>["reviewer"];

function reviewerConfiguration(
  reviewer: ReviewerOptions,
): Omit<
  PluginConfiguration["reviewer"],
  "maxInputBytes" | "instructions" | "maxInstructionsChars"
> {
  return {
    // Validated by the schema.
    model: parseModelReference(reviewer?.model ?? defaultReviewerModel) as ReviewerModel,
    reasoningEffort: reviewer?.reasoningEffort ?? "medium",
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
 * dropped so a list can be commented out line by line. Blank instructions are
 * unset. Throws, with the reason, for
 * instructions over either limit.
 */
export function joinInstructions({
  input,
  maxChars,
  maxInputBytes,
}: {
  input: string | string[] | undefined;
  maxChars: number;
  maxInputBytes: number;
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
    throw new Error(`reviewer.instructions must be at most ${maxChars} characters${hint}.`);
  }
  if (Buffer.byteLength(text, "utf8") >= maxInputBytes) {
    // Every review would be too large; that fails up front instead.
    throw new Error(
      `reviewer.instructions leave no room for the operation within reviewer.maxInputBytes (${maxInputBytes.toLocaleString("en-US")}).`,
    );
  }
  return text;
}

/** The error for plugin options that cannot start the plugin; every such message shares one prefix. */
function invalidOptions(detail: string): Error {
  return new Error(`Invalid opencode-sandbox-reviewer options: ${detail}`);
}
