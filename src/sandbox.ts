import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

import type { PluginConfiguration } from "./config.js";
import { isRecord } from "./shared.js";

/** Package and toolchain caches builds write to, relative to the home directory. */
const defaultWritableCaches = [
  ".cargo",
  ".rustup",
  ".cache",
  ".npm",
  join(".local", "share", "pnpm"),
  join(".local", "share", "uv"),
];

/**
 * Workspace files that change what OpenCode, git or the shell run outside the
 * sandbox, relative to the workspace. A sandboxed command could otherwise grant
 * itself permissions, add a plugin or plant a git hook.
 */
const protectedWorkspacePaths = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
  "AGENTS.md",
  ".envrc",
  join(".git", "hooks"),
  join(".git", "config"),
];

/** The same kind of files in the home directory, protected when a writable path covers them. */
const protectedHomePaths = [
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  join(".config", "fish"),
  join(".config", "opencode"),
  join(".config", "git"),
  ".gitconfig",
  ".ssh",
];

/** `~` and `~/…` are the home directory; a relative path is the workspace's. */
export function expandPath(input: { path: string; home: string; directory: string }): string {
  if (input.path === "~") return input.home;
  if (input.path.startsWith("~/")) return join(input.home, input.path.slice(2));
  return isAbsolute(input.path) ? resolve(input.path) : resolve(input.directory, input.path);
}

function within(input: { path: string; root: string }): boolean {
  const rest = relative(input.root, input.path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

export type SandboxPaths = { allowWrite: string[]; denyWrite: string[] };

/**
 * The writable and the protected paths for one command, read when it starts so
 * a cache or a repository created since is covered. Only existing writable
 * paths are bound. A protected path counts only inside a writable one, and the
 * `.git` entries only when `.git` is a directory: protecting a missing path
 * creates a placeholder for it while the command runs, and a placeholder
 * `.git` would hide the repository around the workspace.
 */
export async function sandboxPaths(input: {
  configuration: PluginConfiguration["sandbox"];
  directory: string;
  home: string;
  /** The plugin's own files, such as the wrapper scripts, protected wherever they are. */
  privatePaths?: string[];
}): Promise<SandboxPaths> {
  const { configuration, directory, home } = input;
  const expand = (path: string) => expandPath({ path, home, directory });
  const writable = writablePaths(input);
  const allowWrite = (
    await Promise.all(writable.map(async (path) => ((await exists(path)) ? [path] : [])))
  ).flat();
  const gitDirectory = await isDirectory(join(directory, ".git"));
  const candidates = [
    ...protectedWorkspacePaths
      .filter((path) => gitDirectory || path.split(sep)[0] !== ".git")
      .map((path) => join(directory, path)),
    ...protectedHomePaths.map((path) => join(home, path)),
    ...configuration.denyWrite.map(expand),
    ...(input.privatePaths ?? []),
  ];
  const denyWrite = candidates.filter((path) => allowWrite.some((root) => within({ path, root })));
  return { allowWrite: [...new Set(allowWrite)], denyWrite: [...new Set(denyWrite)] };
}

/** The workspace, the default caches and the configured writable paths. */
function writablePaths(input: {
  configuration: PluginConfiguration["sandbox"];
  directory: string;
  home: string;
}): string[] {
  const { configuration, directory, home } = input;
  return [
    directory,
    ...defaultWritableCaches.map((path) => join(home, path)),
    ...configuration.allowWrite.map((path) => expandPath({ path, home, directory })),
  ];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** A string as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The script OpenCode starts in place of the shell. OpenCode runs it as
 * `<script> -c <command>`, so it checks it was given the command it was made
 * for, then runs the sandboxed command line built for that command.
 */
export function wrapperScript(input: {
  command: string;
  argv: readonly string[];
  /** Where the script writes its process ID, which the sandboxed command keeps through `exec`. */
  pidFile: string;
}): string {
  return [
    "#!/bin/sh",
    "# Generated by opencode-sandbox-reviewer: runs one agent command in the sandbox.",
    `if [ "$#" -ne 2 ] || [ "$1" != -c ] || [ "$2" != ${shellQuote(input.command)} ]; then`,
    `  echo "opencode-sandbox-reviewer: the command changed after it was sandboxed, so it was not run." >&2`,
    "  exit 126",
    "fi",
    `echo "$$" > ${shellQuote(input.pidFile)}`,
    `exec ${input.argv.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

type WrappedShell = {
  /** The script to start instead of the shell. */
  shell: string;
  /** Says the tool call is over; a background command may still run. */
  callEnded(): void;
};

/**
 * Every wrapped command must be cleaned up exactly once, after it exited:
 * the sandbox runtime counts wraps, and removes the placeholders of protected
 * missing paths when the count drops to zero. Removed while a sandbox still
 * runs, a placeholder would stop protecting that path inside it. A command
 * whose script never wrote its process ID never started; it is cleaned up
 * once its call ended and the script had time to start, or after a while.
 */
export function createCommandTracker(input: {
  cleanup(): void;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  intervalMs?: number;
}): {
  track(entry: { directory: string; pidFile: string }): { callEnded(): void };
  /** Cleans up after every tracked command that is over. */
  sweep(): Promise<void>;
} {
  const isAlive = input.isAlive ?? processAlive;
  const now = input.now ?? Date.now;
  type Entry = { directory: string; pidFile: string; created: number; ended?: number };
  const entries = new Set<Entry>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let sweeping: Promise<void> | undefined;

  const over = async (entry: Entry): Promise<boolean> => {
    let pid: number | undefined;
    try {
      pid = Number.parseInt(await readFile(entry.pidFile, "utf8"), 10);
    } catch {
      pid = undefined;
    }
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) return !isAlive(pid);
    const time = now();
    return (
      (entry.ended !== undefined && time - entry.ended > neverStartedAfterCallMs) ||
      time - entry.created > neverStartedMs
    );
  };

  const sweepOnce = async () => {
    for (const entry of entries) {
      if (!(await over(entry))) continue;
      entries.delete(entry);
      input.cleanup();
      await rm(entry.directory, { recursive: true, force: true }).catch(() => undefined);
    }
    if (entries.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const sweep = () => {
    sweeping ??= sweepOnce().finally(() => {
      sweeping = undefined;
    });
    return sweeping;
  };

  return {
    track: (entry) => {
      const tracked: Entry = { ...entry, created: now() };
      entries.add(tracked);
      if (timer === undefined) {
        timer = setInterval(() => void sweep(), input.intervalMs ?? 1_000);
        timer.unref();
      }
      return {
        callEnded: () => {
          tracked.ended ??= now();
        },
      };
    },
    sweep,
  };
}

const neverStartedAfterCallMs = 30_000;
const neverStartedMs = 10 * 60 * 1_000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What the plugin needs from the sandbox, so tests can stand in for it. */
export type SandboxDriver = {
  start(input: { configuration: PluginConfiguration["sandbox"] }): Promise<void>;
  wrap(input: {
    command: string;
    cwd: string;
    shell: string;
    directory: string;
    configuration: PluginConfiguration["sandbox"];
  }): Promise<WrappedShell>;
};

function notStarted(): never {
  throw new Error("The sandbox was not started.");
}

/**
 * Runs `true` in the sandbox, so a host where bubblewrap is installed but
 * cannot run (no user namespaces, say) fails at startup, not on every command.
 */
async function probe(): Promise<void> {
  const { argv } = await SandboxManager.wrapWithSandboxArgv(
    "true",
    "/bin/sh",
    { filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } },
    undefined,
    tmpdir(),
  );
  try {
    await promisify(execFile)(argv[0] ?? "", argv.slice(1), { cwd: tmpdir(), timeout: 30_000 });
  } catch (error) {
    const detail = isRecord(error) && typeof error.stderr === "string" ? error.stderr.trim() : "";
    throw new Error(
      `opencode-sandbox-reviewer cannot run commands in the sandbox${detail ? `: ${detail}` : "."}`,
      { cause: error },
    );
  } finally {
    SandboxManager.cleanupAfterCommand();
  }
}

function runtimeConfig(input: {
  configuration: PluginConfiguration["sandbox"];
  paths: SandboxPaths;
}): SandboxRuntimeConfig {
  return {
    network: { allowedDomains: [...input.configuration.allowedDomains], deniedDomains: [] },
    filesystem: {
      denyRead: [],
      allowWrite: input.paths.allowWrite,
      denyWrite: input.paths.denyWrite,
    },
  };
}

/**
 * The sandbox on `@anthropic-ai/sandbox-runtime`: bubblewrap with a seccomp
 * filter, and network access only through its proxy, which runs in this
 * process. Linux only.
 */
export function createSandboxDriver(): SandboxDriver {
  let scripts: Promise<string> | undefined;
  const commands = createCommandTracker({ cleanup: () => SandboxManager.cleanupAfterCommand() });
  return {
    start: async ({ configuration }) => {
      if (process.platform !== "linux") {
        throw new Error("opencode-sandbox-reviewer supports Linux only.");
      }
      const dependencies = SandboxManager.checkDependencies();
      if (dependencies.errors.length > 0) {
        throw new Error(
          `opencode-sandbox-reviewer cannot start the sandbox: ${dependencies.errors.join("; ")}`,
        );
      }
      const config = runtimeConfig({ configuration, paths: { allowWrite: [], denyWrite: [] } });
      // A plugin set up again (another project, a reload) reuses the running
      // proxy; its allowed hosts are the latest configuration's.
      await SandboxManager.initialize(config);
      SandboxManager.updateConfig(config);
      await probe();
      // The user's private runtime directory when there is one, which no
      // other user can write to.
      if (scripts === undefined) {
        scripts = mkdtemp(
          join(process.env.XDG_RUNTIME_DIR || tmpdir(), "opencode-sandbox-reviewer-"),
        );
        const root = await scripts;
        process.once("exit", () => rmSync(root, { recursive: true, force: true }));
      }
      await scripts;
    },
    wrap: async (input) => {
      const root = await (scripts ?? notStarted());
      const home = homedir();
      // A cache that does not exist yet could not be created from inside.
      await Promise.all(
        writablePaths({ configuration: input.configuration, directory: input.directory, home }).map(
          (path) => mkdir(path, { recursive: true }).catch(() => undefined),
        ),
      );
      const paths = await sandboxPaths({
        configuration: input.configuration,
        directory: input.directory,
        home,
        privatePaths: [root],
      });
      const { argv } = await SandboxManager.wrapWithSandboxArgv(
        input.command,
        input.shell,
        { filesystem: runtimeConfig({ configuration: input.configuration, paths }).filesystem },
        undefined,
        input.cwd,
      );
      // From here on the wrap counts, so it must reach the tracker.
      let directory: string;
      try {
        directory = await mkdtemp(join(root, "call-"));
      } catch (error) {
        SandboxManager.cleanupAfterCommand();
        throw error;
      }
      const pidFile = join(directory, "pid");
      const tracked = commands.track({ directory, pidFile });
      // Named `bash` because OpenCode picks the shell's arguments by its name.
      const shell = join(directory, "bash");
      try {
        await writeFile(shell, wrapperScript({ command: input.command, argv, pidFile }), {
          mode: 0o700,
        });
      } catch (error) {
        tracked.callEnded();
        throw error;
      }
      return { shell, callEnded: tracked.callEnded };
    },
  };
}
