import { homedir } from "node:os";
import { resolve } from "node:path";

import type { Plugin } from "@opencode/plugin";

import { parsePluginConfiguration } from "./config.js";
import {
  conversationFromMessages,
  conversationWithSenders,
  HISTORY_TIMEOUT_MS,
  readConversation,
  toolCallsFromMessages,
} from "./conversation.js";
import type { LivePrompt, ToolCallContext } from "./conversation.js";
import {
  createToolReviewCheck,
  externalToolAction,
  protectedEditAction,
  protectedTargets,
  writtenPaths,
} from "./edit-guard.js";
import { discardsWork, gitStatus, type RunGit } from "./git-status.js";
import { missingTarget, targetedPaths } from "./path-guard.js";
import { loadProjectConfiguration, type ProjectConfiguration } from "./project-config.js";
import { createReviewCounter } from "./review-counter.js";
import { sanitizeReason } from "./reviewer.js";
import { type ReviewCounts, ReviewCountsRpc } from "./rpc.js";
import type { SandboxDriver } from "./sandbox.js";
import {
  createIntentTracker,
  createRootSessionResolver,
  parentIdentifier,
  type PromptSequence,
} from "./session-root.js";
import { findSenders, type Senders } from "./session-senders.js";
import type { PluginDependencies } from "./shared.js";
import { isRecord, reviewAsk, withTimeout } from "./shared.js";

const pluginID = "opencode-sandbox-reviewer";

/** The permission action a request to run a command outside the sandbox asks for. */
export const unsandboxedAction = "shell_unsandboxed";

/** Actions the plugin raises itself, reviewed even under an allow rule. */
const alwaysReviewed = new Set([unsandboxedAction, protectedEditAction, externalToolAction]);

/**
 * The reason as an inert quoted span. A reason is model output, so one
 * backtick in it must not close the span and let the rest of the text read as
 * instruction, and a newline must not break the single-line message.
 */
function quotedReason(input: string): string {
  return `\`${sanitizeReason(input).replaceAll("`", "'")}\``;
}

/**
 * The message a rejected ask carries to the requesting session, where it
 * reads as the denied call's feedback instead of a guess at why it failed.
 */
function rejectedAskMessage(input: { action: string; reason: string }): string {
  const message = `The reviewer rejected this "${input.action}" permission request: ${quotedReason(input.reason)}`;
  if (input.action === unsandboxedAction) {
    return `${message} The command can still run in the sandbox, without unsandboxed.`;
  }
  if (input.action === protectedEditAction) {
    return `${message} The file configures the agent's permissions or what runs automatically; ask the user to make or authorize this change.`;
  }
  return message;
}

/** The message a rejected ask carries when the review produced no verdict. */
function failedReviewMessage(input: { action: string; error: unknown }): string {
  const cause = input.error instanceof Error ? input.error.message : String(input.error);
  return `The review was unavailable, so this "${input.action}" permission request was rejected: ${quotedReason(cause)}`;
}

/** The message the path guard denies with; no reviewer ran, and the target is gone. */
function nonexistentPathMessage(input: { action: string; path: string }): string {
  return `Denied the "${input.action}" operation for ${quotedReason(input.path)} without a review: the path does not exist. Check the path and retry with one that exists.`;
}

/** The failure of a sandboxed call that created files OpenCode, git or direnv would load. */
function protectedCreatedMessage(paths: readonly string[]): string {
  return `The command created protected files, which sandboxed commands may not create: ${paths.join(", ")}. Each was renamed to <path>.sandbox-created-<time> and is not used. If it is needed, create it again with an unsandboxed command, which is reviewed.`;
}

const unsandboxedDescription =
  "Run the command outside the sandbox. Only for a command that is needed and failed because of the sandbox: a write outside the writable paths, a protected file, or a network request. The request is reviewed; a denial says why.";

function sandboxDescription(input: {
  directory: string;
  allowedDomains: string[];
  gpu: boolean;
  kfd: boolean;
  project: ProjectConfiguration;
}): string {
  const domains = [...new Set([...input.allowedDomains, ...input.project.sandbox.allowedDomains])];
  const hosts =
    domains.length === 0
      ? "Network access is blocked."
      : `Network access is limited to ${domains.join(", ")}.`;
  const { allowWrite } = input.project.sandbox;
  return [
    `Commands run in a sandbox. They can read everything, but write only inside the workspace (${input.directory}), the directory in TMPDIR, a Claude Code scratchpad under /tmp/claude-<uid>, and the package caches (~/.cargo, ~/.rustup, ~/.cache, ~/.npm, pnpm and uv).`,
    ...(allowWrite.length === 0
      ? []
      : [`This project's sandbox settings also make writable: ${allowWrite.join(", ")}.`]),
    "Some files stay read-only even there: opencode.json(c), .opencode/, AGENTS.md, .envrc and .git/hooks and .git/config, and a command that creates one of them fails.",
    "Everything else is read-only, including the rest of the home directory and the runtime directory in XDG_RUNTIME_DIR (/run/user/<uid>), where tools such as pnpm, gpg or docker keep locks and sockets; connecting to Unix sockets of other programs is blocked too.",
    hosts,
    ...(input.gpu
      ? [
          "The GPU render nodes (/dev/dri/renderD*) are available, so Vulkan and OpenGL can use the GPU.",
        ]
      : []),
    ...(input.kfd ? ["AMD's compute device (/dev/kfd) is available."] : []),
    'When a needed command fails because of the sandbox ("Read-only file system" or "Permission denied" on such a path, a lock or socket error, or a network error), run it again with unsandboxed: true.',
    "If a failure could be the sandbox and the cause is unclear, retry once with unsandboxed: true before investigating it further; do not work around the sandbox by moving files or changing tool settings.",
    ...(input.project.warning === undefined
      ? []
      : [`Tell the user, once: ${input.project.warning}`]),
  ].join(" ");
}

/**
 * The shell tool's input schema with an `unsandboxed` flag. The schema is the
 * host's own Effect struct; the flag reuses its `background` field, an
 * optional boolean, so the plugin needs no Effect of its own.
 */
/** Effect schemas are callable, so they are functions as well as objects. */
function objectLike(value: unknown): value is Record<string, unknown> {
  return isRecord(value) || typeof value === "function";
}

function withUnsandboxedField(input: unknown): unknown {
  const fields = objectLike(input) ? input.fields : undefined;
  const background = objectLike(fields) ? fields.background : undefined;
  if (
    !objectLike(input) ||
    typeof input.mapFields !== "function" ||
    !objectLike(background) ||
    typeof background.annotate !== "function"
  ) {
    throw new Error(
      "opencode-sandbox-reviewer: the shell tool's input schema is not the one it knows, so it cannot add the unsandboxed parameter.",
    );
  }
  return input.mapFields((current: Record<string, unknown>) => ({
    ...current,
    unsandboxed: (background.annotate as (annotations: object) => unknown).call(background, {
      description: unsandboxedDescription,
    }),
  }));
}

/**
 * One agent shell call, from `execute.before` until `execute.after`.
 * - `waiting`: to run in the sandbox, not started yet.
 * - `reviewing`: asked to leave the sandbox, review pending; never matched to a command.
 * - `approved`: a review let it leave the sandbox, not started yet.
 * - `sandboxed` / `unsandboxed`: started, in the sandbox or outside it.
 */
type ShellCall = {
  command: string;
  /** The absolute directory the command runs in. */
  cwd: string;
  state: "waiting" | "reviewing" | "approved" | "sandboxed" | "unsandboxed";
  callEnded?: () => Promise<string[]>;
  expiresAt: number;
};

/** One invocation, never a session-wide or agent-wide one. */
function callKey(input: { sessionID: string; messageID: string; id: string }): string {
  return JSON.stringify([input.sessionID, input.messageID, input.id]);
}

/** A call whose `execute.after` never came is forgotten after this long. */
const callLifetimeMs = 6 * 60 * 60 * 1_000;

type Ask = {
  readonly action: string;
  readonly sessionID: string;
  readonly resources: ReadonlyArray<string>;
  readonly metadata?: Record<string, unknown>;
  readonly source?: { readonly type: string; readonly messageID: string; readonly id: string };
};

type CountedEvent = { sessionID: string } & ReviewCounts;

/**
 * The per-session review counter the GUI part shows, served over RPC. One
 * counter serves every project's instance in the server process, so a
 * session's counts have one owner; each instance registers the RPC, and an
 * event goes out through the first registration that takes it. A failed
 * registration leaves that instance's RPC unserved, never the plugin unloaded.
 */
export type SharedReviewCounter = ReturnType<typeof createSharedReviewCounter>;

export function createSharedReviewCounter() {
  let storage: Plugin.Context["storage"] | undefined;
  const emitters = new Set<(event: CountedEvent) => Promise<void>>();
  const counter = createReviewCounter({
    storage: {
      get: async (key) => storage?.get(key),
      set: async (key, value) => storage?.set(key, value),
    },
    emit: async (event) => {
      // Newest first: an instance that went away may drop events without failing.
      for (const emit of [...emitters].toReversed()) {
        try {
          await emit(event);
          return;
        } catch {
          // A registration of an instance that went away.
          emitters.delete(emit);
        }
      }
    },
  });
  return {
    counter,
    register: async (context: Plugin.Context) => {
      // The newest instance's: an earlier one's may be gone after a reload.
      storage = context.storage;
      try {
        const registration = await context.rpc.register(ReviewCountsRpc, {
          counts: async (input) => counter.get((input as { sessionID: string }).sessionID),
        });
        emitters.add((event) => registration.events.emit("counted", event));
      } catch (error) {
        process.stderr.write(
          `${pluginID}: the review counter is unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    },
  };
}

/** Prompts of every project's sessions: a sender can run in another project. */
export type SharedPrompts = { live: Map<string, LivePrompt>; order: PromptSequence };

export function createSharedPrompts(): SharedPrompts {
  return { live: new Map(), order: { sequence: 0, latest: new Map() } };
}

const lastInputKey = (sessionID: string) => `last-input/${sessionID}`;

/** When a failed root lookup is tried again, so the root still gets the count. */
const rootRetryDelaysMs = [5_000, 30_000, 120_000];

export function createPlugin(
  dependencies: PluginDependencies & {
    sandbox: SandboxDriver;
    runGit?: RunGit;
    home?: string;
    reviewCounts?: SharedReviewCounter;
    prompts?: SharedPrompts;
  },
): Plugin.Plugin {
  const prompts = dependencies.prompts ?? createSharedPrompts();
  const reviewCounts = dependencies.reviewCounts ?? createSharedReviewCounter();
  return {
    id: pluginID,
    setup: async (context) => {
      const configuration = parsePluginConfiguration({ options: context.options });
      const directory = context.location.directory;
      const { sandbox } = dependencies;
      // Refusing to load leaves the user's own permission rules in charge.
      await sandbox.start({ configuration: configuration.sandbox });
      const project = await loadProjectConfiguration({
        directory,
        home: dependencies.home ?? homedir(),
        trustedProjects: configuration.trustedProjects,
        checkDomains: (domains) => sandbox.checkDomains(domains),
        limits: configuration.reviewer,
      });
      if (project.warning !== undefined) process.stderr.write(`${pluginID}: ${project.warning}\n`);
      // The project's hosts are not here: they apply to this project's commands only.
      const sandboxConfiguration = {
        ...configuration.sandbox,
        allowWrite: [...configuration.sandbox.allowWrite, ...project.sandbox.allowWrite],
        denyWrite: [...configuration.sandbox.denyWrite, ...project.sandbox.denyWrite],
        gpu: configuration.sandbox.gpu || project.sandbox.gpu,
        kfd: configuration.sandbox.kfd || project.sandbox.kfd,
      };
      const reviewer = dependencies.createReviewer({
        configuration:
          project.instructions === undefined
            ? configuration
            : {
                ...configuration,
                reviewer: { ...configuration.reviewer, instructions: project.instructions },
              },
        directory,
      });

      const intents = prompts.live;
      // Survives compaction, which removes the person's turns from the history.
      // A prompt whose time cannot be recorded fails: a later review could not
      // tell that compaction removed it.
      const recordInput = (sessionID: string) =>
        context.storage.set(lastInputKey(sessionID), Date.now());
      const lastInput = async (read: { sessionID: string; started: boolean }) => {
        const time = await context.storage.get(lastInputKey(read.sessionID));
        if (typeof time === "number") return { lastInput: time };
        // A session an agent started is newer than these records.
        return read.started ? { lastInput: 0 } : {};
      };
      const history = async (sessionID: string, live: LivePrompt | undefined) => ({
        messages: await context.session.context({ sessionID }),
        sessionID,
        ...(live === undefined ? {} : { live }),
      });
      const conversation = async (input: { rootSessionID: string; senders: Senders }) => {
        const sessionID = input.rootSessionID;
        const { senders, incomplete, unreadable, started } = input.senders;
        if (senders.length > 0 || unreadable) {
          try {
            if (unreadable) throw new Error("A sender could not be read.");
            const merged = async (id: string) => ({
              ...(await history(id, intents.get(id))),
              ...(await lastInput({ sessionID: id, started: started.has(id) })),
            });
            const [own, ...others] = await withTimeout({
              promise: Promise.all([
                merged(sessionID),
                ...senders.map((sender) => merged(sender.sessionID)),
              ] as const),
              ms: HISTORY_TIMEOUT_MS,
              message: "Sender history timed out.",
            });
            const read = conversationWithSenders({ own, senders: others });
            read.conversation.incomplete ||= incomplete;
            return read;
          } catch {
            // What was not read could revoke anything, so nothing counts.
            return { conversation: { turns: [], incomplete: true } };
          }
        }
        const read = await readConversation({
          latest: () => intents.get(sessionID),
          load: async (live) =>
            conversationFromMessages({
              ...(await history(sessionID, live)),
              includeAssistant: configuration.conversation.includeAssistant,
            }),
        });
        read.conversation.incomplete ||= incomplete;
        return read;
      };
      // Subagent (child) sessions are prompted by the parent agent, not by the
      // person, so the person's intent is read from the root session.
      const rootSession = createRootSessionResolver(async (sessionID) =>
        parentIdentifier(await context.session.get({ sessionID })),
      );
      const tracker = createIntentTracker({
        rootSession,
        senders: (rootSessionID) =>
          findSenders({
            rootSessionID,
            session: (sessionID) => context.session.get({ sessionID }),
          }),
        conversation,
        prompts: prompts.order,
      });
      await reviewCounts.register(context);
      // The requesting session is counted at once; its root once the lookup
      // succeeds, which a slow or failing session store can delay.
      const countReview = async (input: { sessionID: string; denied: boolean }) => {
        const { counter } = reviewCounts;
        const root = await rootSession(input.sessionID);
        await counter.record({
          sessionIDs: root === undefined ? [input.sessionID] : [input.sessionID, root],
          denied: input.denied,
        });
        if (root !== undefined) return;
        for (const delay of rootRetryDelaysMs) {
          await new Promise((done) => setTimeout(done, delay).unref());
          const late = await rootSession(input.sessionID);
          if (late === undefined) continue;
          if (late !== input.sessionID)
            await counter.record({ sessionIDs: [late], denied: input.denied });
          return;
        }
      };
      /** What the requesting session itself did, from its own history. */
      const toolCalls = async (sessionID: string): Promise<ToolCallContext> => {
        try {
          const live = intents.get(sessionID);
          return await withTimeout({
            promise: context.session.context({ sessionID }).then((messages) =>
              toolCallsFromMessages({
                messages,
                sessionID,
                ...(live === undefined ? {} : { live }),
              }),
            ),
            ms: 1_000,
            message: "Session history timed out.",
          });
        } catch {
          return { calls: [], incomplete: true };
        }
      };

      await context.session.hook("prompt", async (event) => {
        if (event.metadata?.synthetic || event.metadata?.ignored) return;
        // First: a prompt that fails here must not count.
        await recordInput(event.sessionID);
        intents.set(event.sessionID, {
          id: event.messageID,
          text: event.prompt.text,
          at: Date.now(),
        });
        tracker.prompted(event.sessionID);
      });

      await context.tool.transform((editor) => {
        editor.update("shell", (tool) => {
          tool.input = withUnsandboxedField(tool.input) as typeof tool.input;
          tool.description = `${tool.description} ${sandboxDescription({
            directory,
            allowedDomains: configuration.sandbox.allowedDomains,
            gpu: sandboxConfiguration.gpu,
            kfd: sandboxConfiguration.kfd,
            project,
          })}`;
        });
      });

      const calls = new Map<string, ShellCall>();
      const callOf = (ask: Ask): ShellCall | undefined =>
        ask.source?.type === "tool"
          ? calls.get(
              callKey({
                sessionID: ask.sessionID,
                messageID: ask.source.messageID,
                id: ask.source.id,
              }),
            )
          : undefined;

      /** The review of one ask, settled to an effect and the message the requester reads. */
      const settleAsk = async (
        ask: Ask,
      ): Promise<{ effect: "allow" | "deny"; message: string }> => {
        const workdir = callOf(ask)?.cwd;
        const resource = {
          resources: ask.resources,
          metadata: ask.metadata,
          // Relative paths in the commands resolve against this, not the project root.
          ...(workdir === undefined ? {} : { workdir }),
          ...(ask.action.startsWith("shell") && discardsWork(ask.resources)
            ? {
                gitStatus: await gitStatus({
                  cwd: workdir ?? directory,
                  ...(dependencies.runGit === undefined ? {} : { run: dependencies.runGit }),
                }),
              }
            : {}),
        };
        const reviewed = tracker.review(ask.sessionID, async (intent) =>
          reviewAsk({
            reviewer,
            request: {
              sessionID: ask.sessionID,
              action: ask.action,
              resource,
              ...(await intent.context()),
              toolCalls: await toolCalls(ask.sessionID),
            },
          }),
        );
        const outcome = await reviewed.then(
          ({ result }) => result,
          (error: unknown) => ({ kind: "failed" as const, error }),
        );
        void countReview({ sessionID: ask.sessionID, denied: outcome.kind !== "allow" });
        if (outcome.kind === "allow") return { effect: "allow", message: outcome.verdict.reason };
        return {
          effect: "deny",
          message:
            outcome.kind === "failed"
              ? failedReviewMessage({ action: ask.action, error: outcome.error })
              : rejectedAskMessage({ action: ask.action, reason: outcome.verdict.reason }),
        };
      };

      const guardsMissingPath = configuration.nonexistentPath === "deny";
      const needsToolReview = createToolReviewCheck({
        unreviewedTools: configuration.unreviewedTools,
        registry: () => context.tool.list(),
      });

      await context.permission.hook("evaluate", async (event) => {
        // A request to leave the sandbox, or to edit a protected file, is
        // always reviewed unless a rule denies it.
        if (alwaysReviewed.has(event.action)) {
          if (event.effect === "deny") return;
          Object.assign(event, await settleAsk(event));
          return;
        }
        const state = callOf(event)?.state;
        if (state === "sandboxed" || state === "unsandboxed") {
          // Every ask of a sandboxed command, and of a command a review let
          // out of the sandbox, is settled already.
          if (event.effect !== "ask") return;
          event.effect = "allow";
          event.message =
            state === "sandboxed"
              ? "Runs in the sandbox."
              : "A review allowed this command to run outside the sandbox.";
          return;
        }
        // An agent's shell command that did not start in the sandbox runs
        // outside it, so it is reviewed even when a rule allows it.
        const unsandboxedShell =
          event.action === "shell" && event.source?.type === "tool" && event.effect === "allow";
        if (event.effect !== "ask" && !unsandboxedShell) return;

        // A read, external-directory, grep or glob ask whose every target is
        // missing can only end in a tool error, so it is denied before any
        // review and the requester reads which path is gone.
        if (guardsMissingPath) {
          const missing = await missingTarget({ directory, candidates: targetedPaths(event) });
          if (missing !== undefined) {
            event.effect = "deny";
            event.message = nonexistentPathMessage({ action: event.action, path: missing });
            return;
          }
        }

        Object.assign(event, await settleAsk(event));
      });

      await context.tool.hook("execute.before", async (event) => {
        const now = Date.now();
        for (const [key, call] of calls) {
          if (now >= call.expiresAt) calls.delete(key);
        }
        if (event.tool !== "shell") {
          // File tools write the workspace without asking, and a protected
          // file there changes what runs outside the sandbox.
          // Other tools, MCP tools among them, do not ask by default, so each
          // call is reviewed unless the user listed it.
          const paths = writtenPaths({ tool: event.tool, input: event.input });
          const targets = paths.length === 0 ? [] : await protectedTargets({ directory, paths });
          const external = await needsToolReview(event.tool);
          if (targets.length === 0 && !external) return;
          await context.permission.assert({
            sessionID: event.sessionID,
            agent: event.agent,
            action: targets.length > 0 ? protectedEditAction : externalToolAction,
            resources: targets.length > 0 ? targets : [event.tool],
            // Whole: a change past a cut would go unreviewed. One too large
            // for a review fails it, which denies the call.
            metadata: { tool: event.tool, input: event.input },
            source: { type: "tool", messageID: event.messageID, id: event.id },
          });
          return;
        }
        if (!isRecord(event.input)) return;
        const { command, workdir, unsandboxed } = event.input;
        if (typeof command !== "string") return;
        const key = callKey(event);
        const call: ShellCall = {
          command,
          cwd: resolve(directory, typeof workdir === "string" ? workdir : ""),
          state: unsandboxed === true ? "reviewing" : "waiting",
          expiresAt: now + callLifetimeMs,
        };
        calls.set(key, call);
        if (call.state === "waiting") return;
        try {
          // Raised by the plugin so OpenCode's own rules apply first: a deny
          // rule refuses it unreviewed. A rejection fails the call with its reason.
          await context.permission.assert({
            sessionID: event.sessionID,
            agent: event.agent,
            action: unsandboxedAction,
            resources: [command],
            metadata: { command, workdir: call.cwd },
            source: { type: "tool", messageID: event.messageID, id: event.id },
          });
        } catch (error) {
          calls.delete(key);
          throw error;
        }
        call.state = "approved";
      });

      // The command a shell call starts. The event names neither the session nor
      // the call, so it is matched by command and directory. A command that a
      // call waiting for the sandbox matches is sandboxed, even when an approved
      // call matches too: of two identical commands, at most the approved one
      // runs outside. A command no call matches (one the user runs) is left as
      // it is; an agent's ask for it is reviewed as running outside the sandbox.
      await context.shell.hook("create.before", async (event) => {
        const cwd = resolve(directory, event.cwd);
        const matching = [...calls.values()].filter(
          (candidate) => candidate.command === event.command && candidate.cwd === cwd,
        );
        const call = matching.find((candidate) => candidate.state === "waiting");
        if (call === undefined) {
          const approved = matching.find((candidate) => candidate.state === "approved");
          if (approved !== undefined) approved.state = "unsandboxed";
          return;
        }
        // Claimed before the wrap is awaited, so an identical command started
        // meanwhile cannot be matched to this call too. A failed wrap fails
        // the command, which then never runs.
        call.state = "sandboxed";
        const wrapped = await sandbox.wrap({
          command: event.command,
          cwd,
          shell: event.shell,
          directory,
          configuration: sandboxConfiguration,
          commandDomains: project.sandbox.allowedDomains,
        });
        event.shell = wrapped.shell;
        call.callEnded = wrapped.callEnded;
      });

      await context.tool.hook("execute.after", async (event) => {
        if (event.tool === "question" && event.status === "completed") {
          await recordInput(event.sessionID);
        }
        const key = callKey(event);
        const call = calls.get(key);
        calls.delete(key);
        const moved = (await call?.callEnded?.()) ?? [];
        if (moved.length > 0) throw new Error(protectedCreatedMessage(moved));
      });
    },
  };
}
