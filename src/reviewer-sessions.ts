import { isRecord } from "./shared.js";

/**
 * What the reviewer's own sessions may do, and the record of the sessions
 * running a review. A reviewer session reads, searches and runs commands in a
 * read-only sandbox; nothing it does is reviewed, so everything else is denied.
 */

/** The hidden agent every reviewer session runs. */
export const reviewerAgentID = "sandbox-reviewer";

/** The session metadata key that marks a reviewer session, so a leftover one can be removed. */
export const reviewerSessionMarker = "opencodeSandboxReviewer";

/** The tools a reviewer session is given. */
const reviewerTools: readonly string[] = ["read", "grep", "glob", "shell"];

/** Permission actions a reviewer session's tools raise, allowed without a review. */
const allowedActions = new Set(["read", "grep", "glob", "external_directory"]);

/**
 * The reviewer agent's and sessions' rules: everything denied but the
 * reviewer's tools. The plugin's own permission hook decides the same way, and
 * a shell command only once it runs in the read-only sandbox.
 */
export const reviewerPermissions = [
  { action: "*", resource: "*", effect: "deny" as const },
  ...[...allowedActions, "shell"].map((action) => ({
    action,
    resource: "*",
    effect: "allow" as const,
  })),
];

export type ReviewerSession = {
  /** The one directory the reviewer's commands may write, removed after the review. */
  scratch: string;
};

/**
 * The reviewer sessions in progress. One registry serves the whole server
 * process: every project's plugin instance must recognize every reviewer
 * session, whichever instance started it.
 */
export type ReviewerSessions = {
  add(sessionID: string, session: ReviewerSession): void;
  get(sessionID: string): ReviewerSession | undefined;
  /** Whether the session runs a review or ran one, also after its `delete`. */
  known(sessionID: string): boolean;
  delete(sessionID: string): void;
};

export function createReviewerSessions(): ReviewerSessions {
  const sessions = new Map<string, ReviewerSession>();
  // Never pruned: one short ID per review, for the life of the server process.
  const everAdded = new Set<string>();
  return {
    add: (sessionID, session) => {
      everAdded.add(sessionID);
      sessions.set(sessionID, session);
    },
    get: (sessionID) => sessions.get(sessionID),
    known: (sessionID) => everAdded.has(sessionID),
    delete: (sessionID) => sessions.delete(sessionID),
  };
}

/** How a reviewer session's permission request settles; it is never reviewed. */
export function reviewerPermission(input: { action: string; sandboxed: boolean }): {
  effect: "allow" | "deny";
  message: string;
} {
  if (allowedActions.has(input.action)) return { effect: "allow", message: "The reviewer reads." };
  if (input.action === "shell" && input.sandboxed) {
    return { effect: "allow", message: "Runs in the reviewer's read-only sandbox." };
  }
  return {
    effect: "deny",
    message: `The reviewer may only read files and run commands in its read-only sandbox, so "${input.action}" was denied.`,
  };
}

/**
 * Why a reviewer session's tool call is refused before it runs, or
 * `undefined` when it may run.
 */
export function refusedReviewerCall(input: { tool: string; input: unknown }): string | undefined {
  if (!reviewerTools.includes(input.tool)) {
    return `The reviewer may only use ${reviewerTools.join(", ")}.`;
  }
  if (input.tool !== "shell") return undefined;
  if (!isRecord(input.input) || typeof input.input.command !== "string") {
    return "The shell call has no command.";
  }
  if (input.input.unsandboxed === true || input.input.background === true) {
    return "The reviewer's commands run in the foreground, in its read-only sandbox.";
  }
  return undefined;
}

const reviewerShellDescription =
  "Run a read-only shell command to inspect the system. Commands run in a sandbox: they can read files, but nothing is writable except the private directory in TMPDIR, network access is blocked, and a command that tries to change anything fails.";

/** The shell tool's parameters a reviewer must not use. */
const shellEscapes = ["unsandboxed", "background"];

/** The shell tool's JSON schema without `unsandboxed` and `background`. */
export function withoutShellEscapes(schema: unknown): unknown {
  if (!isRecord(schema) || !isRecord(schema.properties)) return schema;
  const properties = Object.fromEntries(
    Object.entries(schema.properties).filter(([name]) => !shellEscapes.includes(name)),
  );
  return {
    ...schema,
    properties,
    ...(Array.isArray(schema.required)
      ? { required: schema.required.filter((name) => !shellEscapes.includes(name as string)) }
      : {}),
  };
}

type ToolDefinitions = Record<string, { description: string; input: unknown }>;

/**
 * Shapes a model request of a reviewer session: the reviewer's own
 * instructions in place of OpenCode's, only the reviewer's tools, and the
 * configured reasoning effort.
 */
export function shapeReviewerRequest(input: {
  event: {
    system: unknown[];
    tools: ToolDefinitions;
    options: Record<string, unknown>;
  };
  system: string;
  reasoningEffort: string;
}): void {
  const { event } = input;
  event.system.splice(0, event.system.length, { type: "text", text: input.system });
  for (const name of Object.keys(event.tools)) {
    if (!reviewerTools.includes(name)) delete event.tools[name];
  }
  const shell = event.tools.shell;
  if (shell !== undefined) {
    event.tools.shell = {
      ...shell,
      description: reviewerShellDescription,
      input: withoutShellEscapes(shell.input),
    };
  }
  event.options.reasoningEffort = input.reasoningEffort;
}
