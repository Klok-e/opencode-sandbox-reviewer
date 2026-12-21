import { AuditingReviewer, createAuditLogger } from "./audit.js";
import { ConcurrencyLimitedReviewer } from "./concurrency-limit.js";
import { createPlugin, createSharedReviewCounter, type SharedReviewCounter } from "./plugin.js";
import { RedactingReviewer } from "./redaction.js";
import { RetryingReviewer } from "./retrying-reviewer.js";
import { createReviewerSessions, type ReviewerSessions } from "./reviewer-sessions.js";
import type { Reviewer } from "./reviewer.js";
import { createSandboxDriver } from "./sandbox.js";
import { SessionReviewer } from "./session-reviewer.js";
import type { PluginDependencies } from "./shared.js";

/**
 * The reviewer session behind, from the inside out: retries, credential
 * redaction, a cap on reviews in flight, and the audit log.
 */
const createReviewer: PluginDependencies["createReviewer"] = (input) => {
  const { reviewer: options, auditLog } = input.configuration;
  const session = new SessionReviewer(input);
  const retried: Reviewer =
    options.maxReviewAttempts > 1
      ? new RetryingReviewer({ reviewer: session, maxAttempts: options.maxReviewAttempts })
      : session;
  const redacted = options.redact.enabled
    ? new RedactingReviewer({
        reviewer: retried,
        patterns: options.redact.patterns.map((source) => new RegExp(source, "g")),
      })
    : retried;
  const limited = new ConcurrencyLimitedReviewer({
    reviewer: redacted,
    maxConcurrent: options.maxConcurrentReviews,
    waitMs: options.timeoutMs,
  });
  if (!auditLog.enabled || auditLog.path === undefined) return limited;
  return new AuditingReviewer({
    reviewer: limited,
    configuration: input.configuration,
    logger: createAuditLogger({ path: auditLog.path }),
  });
};

/** One value of the whole server process, which may load this module once per project. */
function processSingleton<T>(input: { name: string; create: () => T }): T {
  const key = Symbol.for(`opencode-sandbox-reviewer.${input.name}`);
  const holder = globalThis as { [key]?: T };
  holder[key] ??= input.create();
  return holder[key];
}

/** The review counter of the whole process, so a session's counts keep one owner. */
function processReviewCounter(): SharedReviewCounter {
  return processSingleton({ name: "review-counter", create: createSharedReviewCounter });
}

/** The reviewer sessions of the whole process, so every project's instance knows each one. */
function processReviewerSessions(): ReviewerSessions {
  return processSingleton({ name: "reviewer-sessions", create: createReviewerSessions });
}

/**
 * The OpenCode `id` + `setup` plugin definition. `Plugin.define()` from
 * `@opencode/plugin` is an identity function, so the definition is spelled out
 * here to keep the package free of that runtime import.
 */
export function createSandboxReviewerPlugin(
  input: { dependencies?: Partial<Parameters<typeof createPlugin>[0]> } = {},
) {
  return createPlugin({
    createReviewer,
    sandbox: createSandboxDriver(),
    reviewCounts: processReviewCounter(),
    reviewerSessions: processReviewerSessions(),
    ...input.dependencies,
  });
}

export default createSandboxReviewerPlugin();
