import { AuditingReviewer, createAuditLogger } from "./audit.js";
import { CodexReviewer } from "./codex-reviewer.js";
import { ConcurrencyLimitedReviewer } from "./concurrency-limit.js";
import {
  createPlugin,
  createSharedPrompts,
  createSharedReviewCounter,
  type SharedPrompts,
  type SharedReviewCounter,
} from "./plugin.js";
import { RedactingReviewer } from "./redaction.js";
import { RetryingReviewer } from "./retrying-reviewer.js";
import type { Reviewer } from "./reviewer.js";
import { createSandboxDriver } from "./sandbox.js";
import type { PluginDependencies } from "./shared.js";

/**
 * Codex behind, from the inside out: retries, credential redaction, a cap on
 * reviews in flight, and the audit log.
 */
const createReviewer: PluginDependencies["createReviewer"] = (input) => {
  const { reviewer: options, auditLog } = input.configuration;
  const codex = new CodexReviewer(input);
  const retried: Reviewer =
    options.maxReviewAttempts > 1
      ? new RetryingReviewer({ reviewer: codex, maxAttempts: options.maxReviewAttempts })
      : codex;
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

/**
 * The review counter of the whole server process, which may load this module
 * once per project, so a session's counts keep one owner.
 */
function processReviewCounter(): SharedReviewCounter {
  const key = Symbol.for("opencode-sandbox-reviewer.review-counter");
  const holder = globalThis as { [key]?: SharedReviewCounter };
  holder[key] ??= createSharedReviewCounter();
  return holder[key];
}

/** The prompts of the whole server process, for the same reason. */
function processPrompts(): SharedPrompts {
  const key = Symbol.for("opencode-sandbox-reviewer.prompts");
  const holder = globalThis as { [key]?: SharedPrompts };
  holder[key] ??= createSharedPrompts();
  return holder[key];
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
    prompts: processPrompts(),
    ...input.dependencies,
  });
}

export default createSandboxReviewerPlugin();
