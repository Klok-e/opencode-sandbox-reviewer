import { execFile } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import type { CodexOptions, RunResult, ThreadOptions, TurnOptions } from "@openai/codex-sdk";

import { agentReviewPrompt } from "./agent-reviewer.js";
import type { PluginConfiguration } from "./config.js";
import {
  parseVerdict,
  recordedReview,
  type Reviewer,
  type ReviewRequest,
  type ReviewVerdict,
} from "./reviewer.js";
import { importSdk } from "./sdk-loader.js";
import { isRecord } from "./shared.js";
import type { UsageRecorder } from "./usage.js";

const sdkPackage = "@openai/codex-sdk";
/**
 * The SDK version the project-trust override (`configOverrides`) was verified
 * to keep the project's Codex config out with.
 */
const minimumSdkVersion = "0.163.0";

/** The subset of the SDK's `Codex` class the reviewer uses. */
type CodexClient = {
  startThread(options: ThreadOptions): {
    run(input: string, options: TurnOptions): Promise<Pick<RunResult, "finalResponse" | "usage">>;
  };
};

export type CreateCodex = (options: CodexOptions) => CodexClient;

/** Runs the Codex CLI at `binary` and resolves to its stdout. */
export type RunCodexCli = (input: {
  binary: string;
  args: string[];
  cwd: string;
}) => Promise<string>;

const codexReviewerInstructions =
  "You are a security reviewer. You may inspect the workspace only by reading files and searching them. Never modify files, access the network, use MCP tools, or delegate work.";

/**
 * The agent reviewer on Codex through the Codex SDK. Codex inspects the
 * workspace through shell commands, so the session runs in the read-only
 * sandbox without network access, ignores the project's AGENTS.md and
 * `.codex/config.toml` and the user's MCP servers, plugins, hooks, memories
 * and `notify` command, and never asks for approval: nobody is there to
 * answer, and an approved request could run a command outside the read-only
 * sandbox. A command the sandbox blocks simply fails.
 */
export class CodexReviewer implements Reviewer {
  readonly #configuration: PluginConfiguration;
  readonly #directory: string;
  readonly #model: string | undefined;
  readonly #sdkPath: string | undefined;
  readonly #loadCodex: (input: { sdkPath?: string }) => Promise<CreateCodex>;
  readonly #recordUsage: UsageRecorder | undefined;
  readonly #project: string;
  readonly #findCodexBinary: () => Promise<string>;
  readonly #runCodexCli: RunCodexCli;
  #codex: Promise<CreateCodex> | undefined;

  constructor(input: {
    configuration: PluginConfiguration;
    directory: string;
    loadCodex?: (input: { sdkPath?: string }) => Promise<CreateCodex>;
    findCodexBinary?: () => Promise<string>;
    runCodexCli?: RunCodexCli;
    recordUsage?: UsageRecorder;
    project?: string;
  }) {
    const agent = input.configuration.reviewer.agent;
    if (agent.runtime !== "codex-sdk") {
      throw new Error("The Codex SDK runtime is not configured.");
    }
    this.#configuration = input.configuration;
    this.#directory = input.directory;
    this.#model = agent.model;
    this.#sdkPath = agent.sdkPath;
    this.#loadCodex = input.loadCodex ?? loadCodex;
    this.#findCodexBinary = input.findCodexBinary ?? findCodexOnPath;
    this.#runCodexCli = input.runCodexCli ?? runCodexCli;
    this.#recordUsage = input.recordUsage;
    this.#project = input.project ?? "";
  }

  isReviewerSession(): boolean {
    // Reviews run in Codex, never in an OpenCode session.
    return false;
  }

  review(input: ReviewRequest): Promise<ReviewVerdict> {
    const usage: Usage = { inputTokens: null, outputTokens: null };
    return recordedReview({
      recordUsage: this.#recordUsage,
      review: () => this.#review({ request: input, usage }),
      usage: () => ({
        provider: "codex-sdk",
        model: this.#model ?? "default",
        project: this.#project,
        ...usage,
        // Codex reports no price, and a ChatGPT sign-in has none per call.
        costUSD: null,
      }),
    });
  }

  async #review(input: { request: ReviewRequest; usage: Usage }): Promise<ReviewVerdict> {
    const { text, check } = agentReviewPrompt({
      request: input.request,
      configuration: this.#configuration,
    });
    const createCodex = await this.#createCodex();
    // The listing and the thread share one binary and one set of config
    // layers, so every server the thread would start is one the listing saw.
    const binary = await this.#findCodexBinary();
    const baseOverrides = [
      // The project's `.codex/config.toml` could add MCP servers that run
      // outside the read-only sandbox. See `untrustedProjectsOverride`.
      untrustedProjectsOverride(this.#directory),
      ...userExtensionsOverrides,
    ];
    const servers = parseMcpServerList(
      await this.#runCodexCli({
        binary,
        args: [...baseOverrides.flatMap((override) => ["-c", override]), "mcp", "list", "--json"],
        cwd: this.#directory,
      }),
    );
    const codex = createCodex({
      codexPathOverride: binary,
      config: {
        developer_instructions: codexReviewerInstructions,
        // The project's AGENTS.md is repository content, not the user's policy.
        project_doc_max_bytes: 0,
      },
      configOverrides: [...baseOverrides, ...mcpServerOverrides(servers)],
    });
    const thread = codex.startThread({
      ...(this.#model === undefined ? {} : { model: this.#model }),
      workingDirectory: this.#directory,
      skipGitRepoCheck: true,
      sandboxMode: "read-only",
      // "never": no request may lift the read-only sandbox, not even one an
      // automatic reviewer would approve.
      approvalPolicy: "never",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
    });
    const abortController = new AbortController();
    const timeout = setTimeout(
      () => abortController.abort(),
      this.#configuration.reviewer.timeoutMs,
    );
    try {
      const turn = await thread.run(text, { signal: abortController.signal });
      input.usage.inputTokens = turn.usage?.input_tokens ?? null;
      input.usage.outputTokens = turn.usage?.output_tokens ?? null;
      return parseVerdict(turn.finalResponse, check);
    } catch (error) {
      if (abortController.signal.aborted) throw new Error("Reviewer timed out.", { cause: error });
      throw error;
    } finally {
      clearTimeout(timeout);
      abortController.abort();
    }
  }

  /** Loaded once; a failed load is retried on the next review. */
  #createCodex(): Promise<CreateCodex> {
    this.#codex ??= this.#loadCodex(
      this.#sdkPath === undefined ? {} : { sdkPath: this.#sdkPath },
    ).catch((error: unknown) => {
      this.#codex = undefined;
      throw error;
    });
    return this.#codex;
  }
}

/**
 * A raw `--config` override that marks the reviewed directory and every
 * directory above it as untrusted, so Codex loads no project config layer
 * (`.codex/config.toml`) for the review even when the user trusted the project
 * in Codex. Codex takes a directory's trust from its own `projects` entry
 * before the entry of its repository root (the main checkout for a worktree),
 * so every directory whose `.codex/config.toml` it may load gets an entry. The
 * symlink-resolved path is covered too in case Codex resolves the working
 * directory. The SDK's structured `config` would join a path into a dotted key
 * unquoted, which breaks on a `.` in the path, so the table is written inline
 * with every key quoted. JSON string escapes are TOML basic string escapes,
 * except that TOML also needs DEL escaped; a lone surrogate in a path fails to
 * parse, and Codex then fails to start rather than loading the project config.
 */
function untrustedProjectsOverride(directory: string): string {
  const directories = new Set<string>();
  const add = (start: string) => {
    for (let current = start; ; current = dirname(current)) {
      directories.add(current);
      if (dirname(current) === current) break;
    }
  };
  const absolute = resolve(directory);
  add(absolute);
  try {
    add(realpathSync(absolute));
  } catch {
    // A directory that cannot be resolved has no other path to cover.
  }
  const entries = [...directories].map(
    (path) =>
      `${JSON.stringify(path).replaceAll("\x7f", "\\u007F")} = { trust_level = "untrusted" }`,
  );
  return `projects={ ${entries.join(", ")} }`;
}

/**
 * Overrides that keep the user's own Codex extensions out of the review.
 * Plugins (and the MCP servers they bring) and `notify` commands run outside
 * the read-only sandbox, and with `approvalPolicy: "never"` nothing would stop
 * a reviewer steered by the reviewed operation from using them; hooks and
 * memories act on the user's Codex state. The user's own MCP servers are
 * disabled separately, by name (`mcpServerOverrides`).
 */
export const userExtensionsOverrides: readonly string[] = [
  "features.plugins=false",
  "features.apps=false",
  "features.hooks=false",
  "features.memories=false",
  "notify=[]",
];

/**
 * Disables each listed MCP server. Assigning an empty `mcp_servers` table
 * merges into the user's config instead of replacing it, hence one override
 * per server. `-c` splits keys on `.` without honouring quotes, so a name that
 * is not a bare TOML key cannot be disabled and fails the review instead.
 */
export function mcpServerOverrides(servers: readonly string[]): string[] {
  return servers.map((name) => {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(`Cannot disable Codex MCP server ${JSON.stringify(name)} for the review.`);
    }
    return `mcp_servers.${name}.enabled=false`;
  });
}

const unexpectedMcpList = "Unexpected `codex mcp list --json` output.";

/** The server names in `codex mcp list --json` output. */
export function parseMcpServerList(stdout: string): string[] {
  let servers: unknown;
  try {
    servers = JSON.parse(stdout);
  } catch (error) {
    throw new Error(unexpectedMcpList, { cause: error });
  }
  if (!Array.isArray(servers)) throw new Error(unexpectedMcpList);
  return servers.map((server: unknown) => {
    if (!isRecord(server) || typeof server.name !== "string") throw new Error(unexpectedMcpList);
    return server.name;
  });
}

/**
 * The first executable `codex` on PATH. The reviewer runs it for both the MCP
 * server listing and the review thread (as the SDK's `codexPathOverride`), so
 * the two cannot read different config layers.
 */
async function findCodexOnPath(): Promise<string> {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (directory === "") continue;
    const candidate = join(directory, process.platform === "win32" ? "codex.exe" : "codex");
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  throw new Error("The Codex reviewer needs the `codex` CLI on PATH.");
}

async function runCodexCli(input: {
  binary: string;
  args: string[];
  cwd: string;
}): Promise<string> {
  const { stdout } = await promisify(execFile)(input.binary, input.args, {
    cwd: input.cwd,
    timeout: 10_000,
  });
  return stdout;
}

type Usage = { inputTokens: number | null; outputTokens: number | null };

/** Imports the SDK's `Codex` class; see `importSdk`. */
export async function loadCodex(input: { sdkPath?: string }): Promise<CreateCodex> {
  const module = await importSdk({
    packageName: sdkPackage,
    option: "reviewer.agent.codexSdk.path",
    ...input,
    importInstalled: () => import("@openai/codex-sdk"),
    // The CJS build has no `import.meta`, so resolving throws there and the
    // installed copy is refused; `reviewer.agent.codexSdk.path` still works.
    resolveInstalled: () => import.meta.resolve("@openai/codex-sdk"),
    minimumVersion: minimumSdkVersion,
  });
  const Codex = module.Codex;
  if (typeof Codex !== "function") {
    throw new Error(`The loaded ${sdkPackage} has no Codex class.`);
  }
  return (options) => new (Codex as new (options: CodexOptions) => CodexClient)(options);
}
