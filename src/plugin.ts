import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";

import type { Plugin } from "@opencode/plugin";

import { parsePluginConfiguration, type PluginConfiguration } from "./config.js";
import {
  asksOnlyWritable,
  createToolReviewCheck,
  externalToolAction,
  hiddenTarget,
  protectedEditAction,
  protectedTargets,
  writtenPaths,
} from "./edit-guard.js";
import { discardsWork, gitStatus, type RunGit } from "./git-status.js";
import { missingTarget, targetedPaths } from "./path-guard.js";
import { loadProjectConfiguration, type ProjectConfiguration } from "./project-config.js";
import { createReviewCounter } from "./review-counter.js";
import {
  createReviewerSessions,
  refusedReviewerCall,
  reviewerAgentID,
  reviewerPermission,
  reviewerPermissions,
  type ReviewerSession,
  type ReviewerSessions,
  shapeReviewerRequest,
} from "./reviewer-sessions.js";
import { type ReviewRequest, sanitizeReason } from "./reviewer.js";
import { type ReviewCounts, ReviewCountsRpc } from "./rpc.js";
import { agentPaths, expandPath, hiddenFiles, type SandboxDriver } from "./sandbox.js";
import {
  senderMessagesOf,
  senderSnapshot,
  unavailableSenderMessages,
  withSender,
} from "./sender-messages.js";
import {
  removeOrphanedReviewerSessions,
  type ReviewerHost,
  reviewerSystemPrompt,
} from "./session-reviewer.js";
import {
  createIntentTracker,
  createRootSessionResolver,
  parentIdentifier,
} from "./session-root.js";
import type { PluginDependencies } from "./shared.js";
import { isRecord, reviewAsk, withTimeout } from "./shared.js";
import {
  type CallReference,
  HISTORY_TIMEOUT_MS,
  type LivePrompt,
  readTranscript,
  sessionOrigin,
  transcriptFromMessages,
} from "./transcript.js";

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
  if (input.action === protectedEditAction) {
    return `${message} The file configures the agent's permissions or what runs automatically, is write-protected in the sandbox settings, or is reached through a link that leads out of the writable paths; ask the user to make or authorize this change.`;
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

/** The refusal of a read that would show one of OpenCode's credential files. */
function hiddenFileMessage(path: string): string {
  return `Refused without a review: this would show ${path}, which holds OpenCode credentials. To search around it, name a narrower path or run rg in the sandbox, where the file is unreadable.`;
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
  /** Writable paths beyond the defaults, expanded: the user's and then the project's. */
  allowWrite: string[];
  gpu: boolean;
  kfd: boolean;
  project: ProjectConfiguration;
}): string {
  const domains = [...new Set([...input.allowedDomains, ...input.project.sandbox.allowedDomains])];
  const hosts =
    domains.length === 0
      ? "Network access is blocked."
      : `Network access is limited to ${domains.join(", ")}.`;
  const allowWrite = [...new Set(input.allowWrite)];
  return [
    `Commands run in a sandbox. They can read everything, but write only inside the workspace (${input.directory}), the directory in TMPDIR, a Claude Code scratchpad under /tmp/claude-<uid>, the package caches (~/.cargo, ~/.rustup, ~/.cache, ~/.npm, pnpm and uv), the opencode log directory, and, when the workspace is the root of a git checkout other than a submodule, its shared git directory and the repository's other linked worktrees.`,
    ...(allowWrite.length === 0
      ? []
      : [`Your sandbox settings also make writable: ${allowWrite.join(", ")}.`]),
    "Some files stay read-only even there: opencode.json(c), .opencode/, AGENTS.md, .envrc and .git/hooks, .git/config, .git/config.worktree and .git/commondir, and a command that creates one of them fails. Remove a linked worktree with unsandboxed: true, since these files block its removal.",
    "Everything else is read-only, including the rest of the home directory and the runtime directory in XDG_RUNTIME_DIR (/run/user/<uid>), where tools such as pnpm, gpg or docker keep locks and sockets; connecting to Unix sockets of other programs is blocked too.",
    hosts,
    "opencode commands that talk to its server, such as opencode api, need unsandboxed: true, because OpenCode's credential files are unreadable in the sandbox.",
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
  /** Set for a reviewer session's command, which runs in the read-only sandbox. */
  reviewer?: ReviewerSession;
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

/**
 * Gives a reviewer session's command a unique first line, a no-op, so the
 * shell hook, which sees only the command and its directory, cannot match it
 * to another session's identical command and give that one read-only access,
 * or this one the workspace's.
 */
function markedReviewerCommand(command: string): string {
  return `: opencode-sandbox-reviewer ${randomUUID()}\n${command}`;
}

/**
 * Registers the hidden reviewer agent, enables the reviewer's model (OpenAI's
 * ChatGPT sign-in disables the models its account list leaves out, Codex's
 * review model among them), and shapes every request of a reviewer session.
 */
async function registerReviewer(input: {
  context: Plugin.Context;
  configuration: PluginConfiguration;
  sessions: ReviewerSessions;
}): Promise<void> {
  const { context, configuration, sessions } = input;
  const { model, reasoningEffort } = configuration.reviewer;
  await context.agent.transform((editor) => {
    editor.update(reviewerAgentID, (agent) => {
      agent.description = "Reviews the agents' permission requests for opencode-sandbox-reviewer.";
      agent.mode = "primary";
      agent.hidden = true;
      agent.system = reviewerSystemPrompt;
      agent.permissions = reviewerPermissions as typeof agent.permissions;
    });
  });
  await context.model.transform((editor) => {
    editor.update(model.providerID, model.id, (info) => {
      info.enabled = true;
    });
  });
  await context.session.hook("context", (event) => {
    if (sessions.get(event.sessionID) === undefined) return;
    shapeReviewerRequest({
      event: event as unknown as Parameters<typeof shapeReviewerRequest>[0]["event"],
      system: reviewerSystemPrompt,
      reasoningEffort,
    });
  });
}

/**
 * Keeps reviewer sessions off the user's phones: OpenCode notifies about every
 * top-level session that finishes, archived ones too. The push API is
 * experimental and absent before OpenCode had phone notifications, so a missing
 * or failed hook leaves the notifications on, never the plugin unloaded.
 */
async function silenceReviewerSessions(input: {
  context: Plugin.Context;
  sessions: ReviewerSessions;
}): Promise<void> {
  const { context, sessions } = input;
  const experimental: Partial<Plugin.Context["experimental"]> | undefined = context.experimental;
  try {
    await experimental?.push?.hook("send", (event) => {
      // The hook can run after the finished review's session was removed.
      if (sessions.known(event.sessionID)) event.skip = true;
    });
  } catch (error) {
    process.stderr.write(
      `${pluginID}: reviews may send phone notifications: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** When a failed root lookup is tried again, so the root still gets the count. */
const rootRetryDelaysMs = [5_000, 30_000, 120_000];

export function createPlugin(
  dependencies: PluginDependencies & {
    sandbox: SandboxDriver;
    runGit?: RunGit;
    home?: string;
    reviewCounts?: SharedReviewCounter;
    reviewerSessions?: ReviewerSessions;
  },
): Plugin.Plugin {
  const reviewCounts = dependencies.reviewCounts ?? createSharedReviewCounter();
  const reviewerSessions = dependencies.reviewerSessions ?? createReviewerSessions();
  return {
    id: pluginID,
    setup: async (context) => {
      const configuration = parsePluginConfiguration({ options: context.options });
      const directory = context.location.directory;
      const { sandbox } = dependencies;
      // Refusing to load leaves the user's own permission rules in charge.
      await sandbox.start({ configuration: configuration.sandbox });
      const home = dependencies.home ?? homedir();
      const project = await loadProjectConfiguration({
        directory,
        home,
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
      const denyWrite = sandboxConfiguration.denyWrite.map((path) =>
        expandPath({ path, home, directory }),
      );
      const host = context.session as unknown as ReviewerHost;
      const reviewer = dependencies.createReviewer({
        configuration:
          project.instructions === undefined
            ? configuration
            : {
                ...configuration,
                reviewer: { ...configuration.reviewer, instructions: project.instructions },
              },
        directory,
        host,
        sessions: reviewerSessions,
      });
      await registerReviewer({ context, configuration, sessions: reviewerSessions });
      await silenceReviewerSessions({ context, sessions: reviewerSessions });
      void removeOrphanedReviewerSessions({ host, directory, sessions: reviewerSessions }).catch(
        (error: unknown) => {
          process.stderr.write(
            `${pluginID}: leftover reviewer sessions were not removed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        },
      );

      const intents = new Map<string, LivePrompt>();
      /** `delegated`: a subagent's history, whose prompts come from the parent agent. */
      const transcript = (input: {
        sessionID: string;
        delegated: boolean;
        reviewedCall: CallReference | undefined;
      }) =>
        readTranscript({
          latest: () => intents.get(input.sessionID),
          delegated: input.delegated,
          load: async (live) =>
            transcriptFromMessages({
              messages: await context.session.context({ sessionID: input.sessionID }),
              sessionID: input.sessionID,
              delegated: input.delegated,
              ...(live === undefined ? {} : { live }),
              ...(input.reviewedCall === undefined ? {} : { reviewedCall: input.reviewedCall }),
            }),
        });
      const senderMessages = async (sessionID: string) => {
        try {
          return senderMessagesOf(
            await withTimeout({
              promise: context.session.get({ sessionID }),
              ms: HISTORY_TIMEOUT_MS,
              message: "Session lookup timed out.",
            }),
          );
        } catch {
          return unavailableSenderMessages();
        }
      };
      /**
       * The root session's intent and transcript, and the requester's own
       * transcript when it is not the root: a subagent, or a session whose
       * root is unknown, which then carries no intent.
       */
      const reviewContext = async (input: {
        sessionID: string;
        root: string | undefined;
        reviewedCall: CallReference | undefined;
      }): Promise<Omit<ReviewRequest, "sessionID" | "action" | "resource">> => {
        const { sessionID, root, reviewedCall } = input;
        const [rootContext, sender, agent] = await Promise.all([
          root === undefined
            ? { transcript: { entries: [], incomplete: true } }
            : transcript({ sessionID: root, delegated: false, reviewedCall }),
          root === undefined ? undefined : senderMessages(root),
          root === sessionID ? undefined : transcript({ sessionID, delegated: true, reviewedCall }),
        ]);
        return {
          ...rootContext,
          ...(agent === undefined ? {} : { agentTranscript: agent.transcript }),
          ...(sender === undefined ? {} : { senderMessages: sender }),
        };
      };
      // Subagent (child) sessions are prompted by the parent agent, not by the
      // person, so the person's intent is read from the root session.
      const rootSession = createRootSessionResolver(async (sessionID) =>
        parentIdentifier(await context.session.get({ sessionID })),
      );
      const tracker = createIntentTracker({ rootSession });
      /**
       * Stores what the person recently typed in the session an agent's message
       * came from. A subagent's prompts are its parent agent's, so its root is
       * read instead. A failed read is stored as one, so an earlier sender's
       * snapshot never stands for this message; a failed write fails the delivery.
       */
      const storeSender = async (input: { sessionID: string; origin: string | undefined }) => {
        const root = input.origin === undefined ? undefined : await rootSession(input.origin);
        const sender =
          root === undefined
            ? undefined
            : await withTimeout({
                promise: context.session.context({ sessionID: root }),
                ms: HISTORY_TIMEOUT_MS,
                message: "Sender history timed out.",
              })
                .then((messages) => senderSnapshot({ sessionID: root, messages }))
                .catch(() => undefined);
        const session = await context.session.get({ sessionID: input.sessionID });
        await context.session.update({
          sessionID: input.sessionID,
          metadata: withSender({ session, sender }),
        } as Parameters<typeof context.session.update>[0]);
      };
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

      await context.session.hook("prompt", async (event) => {
        if (event.metadata?.synthetic || event.metadata?.ignored) return;
        if (reviewerSessions.get(event.sessionID) !== undefined) return;
        const origin = sessionOrigin(event.metadata);
        if (origin !== undefined) {
          // Written by an agent, so it is no intent of the person's.
          await storeSender({ sessionID: event.sessionID, origin: origin.sessionID });
          return;
        }
        intents.set(event.sessionID, { id: event.messageID, text: event.prompt.text });
        tracker.prompted(event.sessionID);
      });

      await context.tool.transform((editor) => {
        editor.update("shell", (tool) => {
          tool.input = withUnsandboxedField(tool.input) as typeof tool.input;
          tool.description = `${tool.description} ${sandboxDescription({
            directory,
            allowedDomains: configuration.sandbox.allowedDomains,
            allowWrite: [
              ...configuration.sandbox.allowWrite.map((path) =>
                expandPath({ path, home, directory }),
              ),
              ...project.sandbox.allowWrite,
            ],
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
        const reviewedCall =
          ask.source?.type === "tool"
            ? { messageID: ask.source.messageID, id: ask.source.id }
            : undefined;
        const { result: outcome } = await tracker.review(ask.sessionID, async (intent) =>
          reviewAsk({
            reviewer,
            options: { signal: intent.signal },
            request: {
              sessionID: ask.sessionID,
              action: ask.action,
              resource,
              ...(await reviewContext({
                sessionID: ask.sessionID,
                root: intent.root,
                reviewedCall,
              })),
            },
          }),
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

      const sandboxAccess = () =>
        agentPaths({ configuration: sandboxConfiguration, directory, home });
      const protectedWrites = async (call: { tool: string; input: unknown }) => {
        const paths = writtenPaths(call);
        if (paths.length === 0) return [];
        return protectedTargets({
          directory,
          paths: paths.map((path) => expandPath({ path, home, directory })),
          sandbox: await sandboxAccess(),
          denyWrite,
        });
      };
      const guardsMissingPath = configuration.nonexistentPath === "deny";
      const needsToolReview = createToolReviewCheck({
        unreviewedTools: configuration.unreviewedTools,
        registry: () => context.tool.list(),
      });

      await context.permission.hook("evaluate", async (event) => {
        // The reviewer's own requests are never reviewed: it reads, and runs
        // commands in its read-only sandbox, and nothing else.
        if (reviewerSessions.get(event.sessionID) !== undefined) {
          Object.assign(
            event,
            reviewerPermission({
              action: event.action,
              sandboxed:
                callOf(event)?.reviewer !== undefined && callOf(event)?.state === "sandboxed",
            }),
          );
          return;
        }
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

        // A file tool may write without a review what a sandboxed command may.
        // Protected files are reviewed before the call, whatever a rule says.
        if (
          await asksOnlyWritable({
            action: event.action,
            resources: event.resources,
            sandbox: sandboxAccess,
          })
        ) {
          event.effect = "allow";
          event.message = "Sandboxed commands may write there without a review.";
          return;
        }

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
        const hidden =
          event.tool === "shell"
            ? undefined
            : await hiddenTarget({
                tool: event.tool,
                input: event.input,
                directory,
                home,
                hidden: hiddenFiles(home),
              });
        if (hidden !== undefined) throw new Error(hiddenFileMessage(hidden));
        const reviewing = reviewerSessions.get(event.sessionID);
        if (reviewing !== undefined) {
          const refusal = refusedReviewerCall({ tool: event.tool, input: event.input });
          if (refusal !== undefined) throw new Error(refusal);
          if (event.tool !== "shell") return;
          const input = event.input as { command: string; workdir?: unknown };
          const marked = markedReviewerCommand(input.command);
          event.input = { ...input, command: marked } as typeof event.input;
          calls.set(callKey(event), {
            command: marked,
            cwd: resolve(directory, typeof input.workdir === "string" ? input.workdir : ""),
            state: "waiting",
            reviewer: reviewing,
            expiresAt: now + callLifetimeMs,
          });
          return;
        }
        if (event.tool !== "shell") {
          // File tools write the workspace without asking, and a protected
          // file there changes what runs outside the sandbox.
          // Other tools, MCP tools among them, do not ask by default, so each
          // call is reviewed unless the user listed it.
          const targets = await protectedWrites(event);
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
          ...(call.reviewer === undefined ? {} : { readOnly: { scratch: call.reviewer.scratch } }),
        });
        event.shell = wrapped.shell;
        call.callEnded = wrapped.callEnded;
      });

      await context.tool.hook("execute.after", async (event) => {
        const key = callKey(event);
        const call = calls.get(key);
        calls.delete(key);
        const moved = (await call?.callEnded?.()) ?? [];
        if (moved.length > 0) throw new Error(protectedCreatedMessage(moved));
      });
    },
  };
}
