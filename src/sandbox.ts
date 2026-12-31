import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

import type { PluginConfiguration } from "./config.js";
import { repositoryOf } from "./git-worktree.js";
import { isRecord } from "./shared.js";

/**
 * Package and toolchain caches builds write to, and the log every `opencode`
 * command opens at start, relative to the home directory.
 */
const defaultWritableCaches = [
  ".cargo",
  ".rustup",
  ".cache",
  ".npm",
  join(".local", "share", "pnpm"),
  join(".local", "share", "uv"),
  join(".local", "share", "opencode", "log"),
];

/**
 * What in a git directory makes git run commands. `commondir`, which no main
 * git directory has, would name another directory to take the rest from.
 */
const gitConfiguration = ["hooks", "config", "config.worktree", "commondir"];

/**
 * Workspace files that change what OpenCode, git or the shell run outside the
 * sandbox, relative to the workspace. A sandboxed command could otherwise grant
 * itself permissions, add a plugin or plant a git hook.
 */
export const protectedWorkspacePaths = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
  "AGENTS.md",
  ".envrc",
  ...gitConfiguration.map((name) => join(".git", name)),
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

/**
 * Shell start-up files, and the file names the sandbox runtime protects by
 * itself near the server's working directory. A file tool's edit of one is
 * reviewed wherever a writable path covers it, such as in a dotfiles repository.
 */
const reviewedNames = new Set([
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
]);

/** The other paths the sandbox runtime protects by itself near the server's working directory. */
const runtimeProtectedPaths = [
  [".git", "hooks"],
  [".git", "config"],
  [".vscode"],
  [".idea"],
  [".claude", "commands"],
  [".claude", "agents"],
];

/** Whether `path` is or lies in one of `runtimeProtectedPaths`, as deep as the runtime looks. */
function inRuntimeProtectedPath(path: string): boolean {
  const root = canonical(process.cwd());
  if (!within({ path, root })) return false;
  const segments = relative(root, path).toLowerCase().split(sep);
  return [0, 1].some((at) =>
    runtimeProtectedPaths.some((names) =>
      names.every((name, offset) => segments[at + offset] === name),
    ),
  );
}

/**
 * OpenCode's credential files, which no agent may read: the server's password
 * lets its holder run commands outside the sandbox without a review.
 */
export function hiddenFiles(home: string): string[] {
  return [
    join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "opencode", "service.json"),
    join(process.env.XDG_STATE_HOME || join(home, ".local", "state"), "opencode", "service.json"),
    join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json"),
  ];
}

/** `~` and `~/…` are the home directory; a relative path is the workspace's. */
export function expandPath(input: { path: string; home: string; directory: string }): string {
  if (input.path === "~") return input.home;
  if (input.path.startsWith("~/")) return join(input.home, input.path.slice(2));
  return isAbsolute(input.path) ? resolve(input.path) : resolve(input.directory, input.path);
}

export function within(input: { path: string; root: string }): boolean {
  const rest = relative(input.root, input.path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

export type SandboxPaths = {
  allowWrite: string[];
  /** Existing protected paths, bound read-only. */
  denyWrite: string[];
  /** Missing protected paths, checked after the command instead (see `quarantineCreated`). */
  missing: string[];
};

/**
 * The writable and the protected paths for one command, read when it starts so
 * a cache or a repository created since is covered. Only existing writable
 * paths are bound. A protected path counts only inside a writable one, and the
 * `.git` entries only when `.git` is a directory, so a sandboxed `git init`
 * keeps its hooks and config. Only existing protected paths are bound: the
 * sandbox holds a missing one with a `/dev/null` placeholder in the workspace
 * while the command runs, which breaks tools that scan the workspace.
 *
 * The workspace's repository is writable as a whole: a linked worktree's shared
 * git directory, which commits write to, and the repository's other linked
 * worktrees, each with the same protected files.
 */
export async function sandboxPaths(input: {
  configuration: PluginConfiguration["sandbox"];
  directory: string;
  home: string;
  /** The plugin's own files, such as the wrapper scripts, protected wherever they are. */
  privatePaths?: string[];
  /** Directories in the shared temp directory, writable only while they are the user's own. */
  ownedScratch?: string[];
}): Promise<SandboxPaths> {
  const { configuration, directory, home } = input;
  const expand = (path: string) => expandPath({ path, home, directory });
  const configuredDeny = configuration.denyWrite.map(expand);
  const writable = writablePaths(input);
  const configured = [
    ...(
      await Promise.all(writable.map(async (path) => ((await exists(path)) ? [path] : [])))
    ).flat(),
    ...(
      await Promise.all(
        notDenied({ paths: input.ownedScratch ?? [], deny: configuredDeny }).map(async (path) =>
          (await ownDirectory(path)) ? [path] : [],
        ),
      )
    ).flat(),
  ];
  const repository = await repositoryPaths({
    directory,
    home,
    writable: configured,
    deny: configuredDeny,
  });
  const allowWrite = [...configured, ...repository.allowWrite];
  const gitDirectory = await isDirectory(join(directory, ".git"));
  const candidates = [
    ...protectedWorkspacePaths
      .filter((path) => gitDirectory || path.split(sep)[0] !== ".git")
      .map((path) => join(directory, path)),
    ...repository.protect,
    ...protectedHomePaths.map((path) => join(home, path)),
    ...configuredDeny,
    ...(input.privatePaths ?? []),
  ];
  // The repository's paths are real ones, whatever link the workspace was opened through.
  const roots = [
    ...allowWrite,
    ...(await Promise.all(allowWrite.map((path) => realOrNearest(path)))),
  ];
  const covered = [
    ...new Set(candidates.filter((path) => roots.some((root) => within({ path, root })))),
  ];
  const present = await Promise.all(covered.map((path) => linkExists(path)));
  return {
    allowWrite: [...new Set(allowWrite)],
    denyWrite: covered.filter((_path, index) => present[index]),
    missing: covered.filter((_path, index) => !present[index]),
  };
}

/**
 * What the workspace's repository adds to its writable and protected paths.
 *
 * A path already inside a writable one, the runtime's own included, is not added
 * again: a sandboxed command could swap it for a symlink before it is bound. For
 * the same reason a worktree is considered before those nested in it. A worktree
 * that holds the home directory is never added.
 *
 * The files that say which git directory a worktree uses are protected in the
 * workspace and in every added worktree, so they cannot be pointed at a
 * configuration the command wrote.
 */
async function repositoryPaths(input: {
  directory: string;
  home: string;
  writable: readonly string[];
  deny: readonly string[];
}): Promise<{ allowWrite: string[]; protect: string[] }> {
  const repository = await repositoryOf(input.directory);
  if (repository === undefined) return { allowWrite: [], protect: [] };
  const { common, worktrees } = repository;
  const [workspace, home, ...roots] = await Promise.all(
    [
      input.directory,
      input.home,
      ...input.writable,
      ...runtimeWritablePaths(input.home),
      harnessScratch(),
    ].map((path) => realOrNearest(path)),
  );
  const deny = await Promise.all(input.deny.map((path) => realOrNearest(path)));
  const allowWrite: string[] = [];
  const covered = (path: string) =>
    [...roots, ...allowWrite].some((root) => within({ path, root }));
  const add = (path: string) => {
    const refused =
      within({ path: home as string, root: path }) || deny.some((root) => within({ path, root }));
    if (!refused && !covered(path)) allowWrite.push(path);
  };
  add(common);
  const protect = [
    ...gitConfiguration.map((name) => join(common, name)),
    ...worktrees.map(({ gitDirectory }) => join(gitDirectory, "config.worktree")),
  ];
  const outermostFirst = worktrees.toSorted((a, b) => a.directory.length - b.directory.length);
  for (const worktree of outermostFirst) {
    add(worktree.directory);
    // Opened here, by itself or with the one it is nested in.
    const added = allowWrite.some((root) => within({ path: worktree.directory, root }));
    if (!added && worktree.directory !== workspace) continue;
    protect.push(
      join(worktree.directory, ".git"),
      join(worktree.gitDirectory, "commondir"),
      join(worktree.gitDirectory, "gitdir"),
    );
    if (added) {
      protect.push(
        ...protectedWorkspacePaths
          .filter((path) => path.split(sep)[0] !== ".git")
          .map((path) => join(worktree.directory, path)),
      );
    }
  }
  return { allowWrite, protect };
}

/** More links than Linux follows in one path. */
const maxLinks = 40;

/**
 * Where writing `path` would land: its real path, or that of its nearest
 * existing ancestor with the rest appended. A symlink to a missing file counts
 * as its target, which a write through it creates.
 */
export async function realOrNearest(path: string, links = 0): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const real = join(await realOrNearest(parent, links), basename(path));
    const target = links < maxLinks ? await readlink(real).catch(() => undefined) : undefined;
    return target === undefined ? real : realOrNearest(resolve(dirname(real), target), links + 1);
  }
}

/**
 * The paths an agent's sandboxed command could write now, for judging a file
 * tool's edit by the same rule.
 */
export function agentPaths(input: {
  configuration: PluginConfiguration["sandbox"];
  directory: string;
  home: string;
}): Promise<SandboxPaths> {
  return sandboxPaths({
    ...input,
    privatePaths: [scriptRoot()],
    ownedScratch: [harnessScratch(), sandboxTmp()],
  });
}

/**
 * What the sandbox says about writing `path`, symlinks followed: `writable`,
 * `protected` (read-only inside a writable path), or `outside` them all.
 */
export async function writeAccess(input: {
  path: string;
  paths: SandboxPaths;
}): Promise<"writable" | "protected" | "outside"> {
  const real = await realOrNearest(input.path);
  const covers = async (roots: readonly string[]) =>
    (await Promise.all(roots.map((root) => realOrNearest(root)))).some((root) =>
      within({ path: real, root }),
    );
  if (!(await covers(input.paths.allowWrite))) return "outside";
  const locked =
    reviewedNames.has(basename(real)) ||
    inRuntimeProtectedPath(real) ||
    (await covers([...input.paths.denyWrite, ...input.paths.missing]));
  return locked ? "protected" : "writable";
}

/** Whether anything, a dangling symlink included, is at `path`. */
async function linkExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The `paths` that none of `binds`, which are real paths, is mounted on. */
async function withoutBinds(input: {
  paths: readonly string[];
  binds: ReadonlySet<string>;
}): Promise<string[]> {
  const real = await Promise.all(input.paths.map((path) => realOrNearest(path)));
  return input.paths.filter(
    (path, index) => !input.binds.has(path) && !input.binds.has(real[index] as string),
  );
}

/**
 * Renames aside each of `paths` that exists now: protected paths that were
 * missing when a sandboxed command started, so whatever that command created
 * there is never loaded by OpenCode, git or direnv. Renaming keeps it for the
 * user to inspect. Returns the paths that were moved.
 */
export async function quarantineCreated(input: {
  paths: readonly string[];
  now?: () => number;
}): Promise<string[]> {
  const moved: string[] = [];
  for (const path of input.paths) {
    if (!(await linkExists(path))) continue;
    try {
      await rename(path, `${path}.sandbox-created-${(input.now ?? Date.now)()}`);
      moved.push(path);
    } catch {
      // Gone again, or not ours to move; nothing is loaded from a path that is not there.
    }
  }
  return moved;
}

/**
 * The workspace, the default caches and the configured writable paths, less
 * those inside a configured `denyWrite` path.
 */
function writablePaths(input: {
  configuration: PluginConfiguration["sandbox"];
  directory: string;
  home: string;
}): string[] {
  const { configuration, directory, home } = input;
  const expand = (path: string) => expandPath({ path, home, directory });
  return notDenied({
    paths: [
      directory,
      ...defaultWritableCaches.map((path) => join(home, path)),
      ...configuration.allowWrite.map(expand),
    ],
    deny: configuration.denyWrite.map(expand),
  });
}

/** A writable path under a denied one would be bound writable over it, so it is dropped. */
function notDenied(input: { paths: readonly string[]; deny: readonly string[] }): string[] {
  return input.paths.filter((path) => !input.deny.some((root) => within({ path, root })));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function existing(paths: readonly string[]): Promise<string[]> {
  return (
    await Promise.all(paths.map(async (path) => ((await exists(path)) ? [path] : [])))
  ).flat();
}

/** A real directory, not a symlink, owned by this process's user. */
async function ownDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && info.uid === process.getuid?.();
  } catch {
    return false;
  }
}

/**
 * The per-user temp directory of Claude Code harnesses (`claude-agent` models),
 * which holds the scratchpad the agent is told to write to.
 */
function harnessScratch(): string {
  return join(tmpdir(), `claude-${process.getuid?.() ?? ""}`);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The host's GPU render nodes. They allow rendering and compute, but not
 * display control, which needs the primary `card*` nodes.
 */
async function gpuRenderNodes(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory))
      .filter((name) => /^renderD\d+$/.test(name))
      .toSorted()
      .map((name) => join(directory, name));
  } catch {
    return [];
  }
}

/** The host devices the settings give sandboxed commands; a missing one is left out. */
export async function sandboxDevices(input: {
  configuration: { gpu: boolean; kfd: boolean };
  directory?: string;
}): Promise<string[]> {
  const { configuration, directory = "/dev" } = input;
  const devices = configuration.gpu ? await gpuRenderNodes(join(directory, "dri")) : [];
  const kfd = join(directory, "kfd");
  if (configuration.kfd && (await exists(kfd))) devices.push(kfd);
  return devices;
}

/**
 * The words of a POSIX shell command line with the offset each ends at, for
 * the quoting srt emits: single quotes, double quotes and backslashes.
 */
function shellWords(line: string): { word: string; end: number }[] {
  const words: { word: string; end: number }[] = [];
  let word: string | undefined;
  let index = 0;
  const finish = () => {
    if (word !== undefined) words.push({ word, end: index });
    word = undefined;
  };
  while (index < line.length) {
    const character = line[index] ?? "";
    if (/\s/.test(character)) {
      finish();
      index += 1;
    } else if (character === "'") {
      const close = line.indexOf("'", index + 1);
      if (close === -1) throw new SyntaxError("Unterminated single quote.");
      word = (word ?? "") + line.slice(index + 1, close);
      index = close + 1;
    } else if (character === '"') {
      let text = "";
      index += 1;
      while (index < line.length && line[index] !== '"') {
        if (line[index] === "\\" && index + 1 < line.length) index += 1;
        text += line[index];
        index += 1;
      }
      if (index >= line.length) throw new SyntaxError("Unterminated double quote.");
      word = (word ?? "") + text;
      index += 1;
    } else if (character === "\\" && index + 1 < line.length) {
      word = (word ?? "") + (line[index + 1] ?? "");
      index += 2;
    } else {
      word = (word ?? "") + character;
      index += 1;
    }
  }
  finish();
  return words;
}

/** For `withDevices`: srt's command line is not shaped as the plugin expects. */
function unexpectedSandboxCommandLine(): never {
  throw new Error(
    "opencode-sandbox-reviewer: the command cannot get its devices (sandbox.gpu, sandbox.kfd), because the sandbox runtime's command line no longer mounts `--dev /dev` where the plugin expects it. Turn those settings off, or update the plugin for this sandbox runtime.",
  );
}

/**
 * bwrap's own options in srt's `<shell> -c <line>`: the words before the `--`
 * that starts the command. `undefined` when it does not have that shape.
 */
function bwrapOptions(
  argv: readonly string[],
): { line: string; options: { word: string; end: number }[] } | undefined {
  const [, flag, line] = argv;
  if (argv.length !== 3 || flag !== "-c" || line === undefined) return undefined;
  try {
    const words = shellWords(line);
    const separator = words.findIndex(({ word }) => word === "--");
    return separator === -1 ? undefined : { line, options: words.slice(0, separator) };
  } catch {
    return undefined;
  }
}

/**
 * The paths srt's command line binds read-only, so its command cannot have
 * created them: a file there is the empty placeholder srt keeps for a missing
 * path it protects, until no sandbox runs. srt passes a long list of mounts
 * through a file it names after `srt-args`. An unknown shape gives none.
 */
export async function readOnlyBinds(argv: readonly string[]): Promise<Set<string>> {
  const words = bwrapOptions(argv)?.options.map(({ word }) => word) ?? [];
  const named = words.indexOf("srt-args");
  const file = named === -1 ? undefined : words[named + 1];
  const mounts =
    file === undefined ? [] : (await readFile(file, "utf8").catch(() => "")).split("\0");
  const binds = new Set<string>();
  for (const list of [words, mounts]) {
    for (const [index, word] of list.entries()) {
      const destination = list[index + 2];
      if (word === "--ro-bind" && destination) binds.add(destination);
    }
  }
  return binds;
}

/**
 * The sandboxed command line with `devices` bound into the sandbox's `/dev`.
 * srt mounts a minimal `/dev` and has no setting for devices, so the binds go
 * into its bwrap command line, `<shell> -c <line>`, right after its
 * `--dev /dev --unshare-pid`, found as words among bwrap's own options,
 * before the `--` that starts the command. Throws when the command line no
 * longer has that shape, rather than running the command without the devices.
 */
export function withDevices(input: {
  argv: readonly string[];
  devices: readonly string[];
}): string[] {
  if (input.devices.length === 0) return [...input.argv];
  const [shell] = input.argv;
  const parsed = bwrapOptions(input.argv);
  if (shell === undefined || parsed === undefined) return unexpectedSandboxCommandLine();
  const { line, options } = parsed;
  const at = options.findIndex(
    ({ word }, index) =>
      word === "--dev" &&
      options[index + 1]?.word === "/dev" &&
      options[index + 2]?.word === "--unshare-pid",
  );
  const mount = options[at + 1];
  if (at === -1 || mount === undefined) return unexpectedSandboxCommandLine();
  const binds = input.devices
    .map((device) => ` --dev-bind ${shellQuote(device)} ${shellQuote(device)}`)
    .join("");
  return [shell, "-c", `${line.slice(0, mount.end)}${binds}${line.slice(mount.end)}`];
}

/** A string as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The script OpenCode starts in place of the shell. OpenCode runs it as
 * `<script> -c <command>`, so it checks it was given the command it was made
 * for, then runs the sandboxed command line built for that command.
 *
 * The command line runs as a child of the script, never through `exec`:
 * bwrap's `--die-with-parent` fires when the parent *thread* exits, and
 * OpenCode's pty daemon can spawn the script from a short-lived thread, which
 * would kill a sandbox that is still running. The script lives exactly as
 * long as the sandbox, and exits with its status (128 + n when signal n
 * killed it).
 */
export function wrapperScript(input: {
  command: string;
  argv: readonly string[];
  /** Where the script writes its process ID, alive until the sandboxed command exits. */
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
    input.argv.map(shellQuote).join(" "),
    'exit "$?"',
    "",
  ].join("\n");
}

type WrappedShell = {
  /** The script to start instead of the shell. */
  shell: string;
  /**
   * Says the tool call is over (a background command may still run), and
   * resolves to the protected paths the command created, which were moved aside.
   */
  callEnded(): Promise<string[]>;
};

/**
 * Every wrapped command must be cleaned up exactly once, after it exited:
 * the sandbox runtime counts wraps, and removes the placeholders it made when
 * the count drops to zero. Removed while a sandbox still runs, a placeholder
 * would stop protecting that path inside it. A command whose script never
 * wrote its process ID never started; it is cleaned up once its call ended and
 * the script had time to start, or after a while. `over` runs once a command is.
 */
export function createCommandTracker(input: {
  cleanup(): void;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  intervalMs?: number;
}): {
  track(entry: { directory: string; pidFile: string; over?: () => Promise<void> }): {
    callEnded(): void;
  };
  /** Cleans up after every tracked command that is over. */
  sweep(): Promise<void>;
} {
  const isAlive = input.isAlive ?? processAlive;
  const now = input.now ?? Date.now;
  type Entry = {
    directory: string;
    pidFile: string;
    over?: () => Promise<void>;
    created: number;
    ended?: number;
  };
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
      await entry.over?.().catch(() => undefined);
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
  /** Throws, with the reason, for a per-command network entry the sandbox would refuse. */
  checkDomains(domains: string[]): void;
  wrap(input: {
    command: string;
    cwd: string;
    shell: string;
    directory: string;
    configuration: PluginConfiguration["sandbox"];
    /** Hosts this command alone may reach, on top of the configured ones. */
    commandDomains: string[];
    /**
     * Runs the command with nothing writable but `scratch`, its TMPDIR, and
     * without secret-looking environment variables, instead of with the
     * workspace's access. The configured writable paths, devices and
     * per-command hosts are not used.
     */
    readOnly?: { scratch: string };
  }): Promise<WrappedShell>;
};

/** The paths of a command with the workspace's access. */
async function workspacePaths(input: {
  input: { directory: string; configuration: PluginConfiguration["sandbox"] };
  home: string;
  root: string;
}): Promise<SandboxPaths> {
  const { directory, configuration } = input.input;
  // A cache that does not exist yet could not be created from inside.
  await Promise.all(
    writablePaths({ configuration, directory, home: input.home }).map((path) =>
      mkdir(path, { recursive: true }).catch(() => undefined),
    ),
  );
  return sandboxPaths({
    configuration,
    directory,
    home: input.home,
    privatePaths: [input.root],
    ownedScratch: [harnessScratch()],
  });
}

/** An unguessable proxy username: the only thing binding a connection to a per-command list. */
function networkListID(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * The TMPDIR the sandbox runtime hands every command and keeps writable,
 * which it leaves to its caller to create. It is in the shared `/tmp`, so one
 * that is a symlink or belongs to another user is refused.
 */
export async function ensureSandboxTmp(path = sandboxTmp()): Promise<void> {
  await ensurePrivateDirectory(path);
}

function sandboxTmp(): string {
  return process.env.CLAUDE_CODE_TMPDIR || process.env.CLAUDE_TMPDIR || "/tmp/claude";
}

/** The paths the sandbox runtime keeps writable for every command, besides stdio. */
function runtimeWritablePaths(home: string): string[] {
  return [sandboxTmp(), join(home, ".npm", "_logs"), join(home, ".claude", "debug")];
}

/**
 * The paths of a read-only command: only `scratch` is writable. The existing
 * paths among those the runtime keeps writable are bound read-only.
 */
export async function readOnlyPaths(input: {
  scratch: string;
  home: string;
  runtimeWritable?: readonly string[];
}): Promise<SandboxPaths> {
  const runtimeWritable = input.runtimeWritable ?? runtimeWritablePaths(input.home);
  const present = await Promise.all(runtimeWritable.map((path) => exists(path)));
  return {
    allowWrite: [input.scratch],
    denyWrite: runtimeWritable.filter((_path, index) => present[index]),
    missing: [],
  };
}

/**
 * Where read-only commands' private directories go: the temp directory,
 * unless it lies in a path the read-only sandbox binds read-only.
 */
export function reviewerScratchRoot(input: { temp?: string; home?: string } = {}): string {
  const temp = canonical(input.temp ?? tmpdir());
  const covered = runtimeWritablePaths(input.home ?? homedir()).some(
    (root) => within({ path: temp, root }) || within({ path: temp, root: canonical(root) }),
  );
  return covered ? "/tmp" : temp;
}

/** The path with symlinks resolved as far as it exists. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Variable names that look like they hold a credential. */
const secretVariables = "KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL";

/**
 * The read-only command's line for the sandbox runtime, a POSIX shell script.
 * It moves TMPDIR, which the runtime points at its own directory, to
 * `scratch`, and clears every secret-looking variable, the runtime's own
 * included, before the command runs. The tools that find them run from the
 * system directories, whatever PATH holds, and a variable left over stops the
 * command instead of running it.
 */
export function readOnlyCommand(input: { command: string; scratch: string }): string {
  const secrets = `env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | grep -iE '${secretVariables}'`;
  // Any name, a shell cannot unset one that is no identifier.
  const left = `env | grep -iqE '^[^=]*(${secretVariables})[^=]*='`;
  return [
    `export TMPDIR=${shellQuote(input.scratch)}`,
    "opencode_sandbox_reviewer_path=$PATH",
    "PATH=/usr/bin:/bin",
    `for name in $(${secrets}); do unset "$name" 2>/dev/null; done`,
    `if ! command -v env >/dev/null || ! command -v sed >/dev/null || ! command -v grep >/dev/null || ${left}; then`,
    `  echo "opencode-sandbox-reviewer: secret-looking environment variables could not be cleared, so the command was not run." >&2`,
    "  exit 126",
    "fi",
    "PATH=$opencode_sandbox_reviewer_path",
    "unset opencode_sandbox_reviewer_path",
    input.command,
  ].join("\n");
}

/**
 * Creates `path` with mode 0700, or accepts it when it is already a real
 * directory of the user's own. The mode of an existing one is not checked:
 * a `/tmp/claude` another tool created may be readable by others.
 */
async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) {
    throw new Error(`opencode-sandbox-reviewer: ${path} is not a directory of your own.`);
  }
}

/** Where this process keeps the scripts that start sandboxed commands. */
function scriptRoot(): string {
  return join(process.env.XDG_RUNTIME_DIR || tmpdir(), `opencode-sandbox-reviewer-${process.pid}`);
}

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

/** What a command may not read: the other commands' scripts and OpenCode's credentials. */
export async function unreadablePaths(input: { root: string; home: string }): Promise<string[]> {
  return [input.root, ...(await existing(hiddenFiles(input.home)))];
}

function runtimeConfig(input: {
  configuration: PluginConfiguration["sandbox"];
  paths: SandboxPaths;
  denyRead?: string[];
}): SandboxRuntimeConfig {
  return {
    network: { allowedDomains: [...input.configuration.allowedDomains], deniedDomains: [] },
    filesystem: {
      denyRead: input.denyRead ?? [],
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
      const config = runtimeConfig({
        configuration,
        paths: { allowWrite: [], denyWrite: [], missing: [] },
      });
      // A plugin set up again (another project, a reload) reuses the running
      // proxy; its allowed hosts are the latest configuration's.
      await SandboxManager.initialize(config);
      SandboxManager.updateConfig(config);
      await ensureSandboxTmp();
      await probe();
      // The user's private runtime directory when there is one, which no
      // other user can write to.
      // One per process, whatever creates the driver: every wrap hides it
      // from its command, and it holds every command's network list ID, so
      // a second driver (another instance, a reload) must use the same one.
      if (scripts === undefined) {
        const root = scriptRoot();
        scripts = ensurePrivateDirectory(root).then(() => root);
        await scripts;
        process.once("exit", () => rmSync(root, { recursive: true, force: true }));
      }
      await scripts;
    },
    checkDomains: (domains) => {
      const id = networkListID();
      SandboxManager.registerCommandNetworkLists(id, { allowedDomains: domains });
      SandboxManager.unregisterCommandNetworkLists(id);
    },
    wrap: async (input) => {
      const root = await (scripts ?? notStarted());
      // Cleaned from /tmp since startup, every command using it would fail.
      await ensureSandboxTmp();
      const home = homedir();
      const { readOnly } = input;
      const paths =
        readOnly === undefined
          ? await workspacePaths({ input, home, root })
          : await readOnlyPaths({ scratch: readOnly.scratch, home });
      const networkID =
        readOnly === undefined && input.commandDomains.length > 0 ? networkListID() : undefined;
      const { argv } = await SandboxManager.wrapWithSandboxArgv(
        readOnly === undefined
          ? input.command
          : readOnlyCommand({ command: input.command, scratch: readOnly.scratch }),
        // The read-only line is POSIX shell, whatever shell OpenCode uses.
        readOnly === undefined ? input.shell : "/bin/sh",
        {
          // Other commands' wrappers hold their network list IDs.
          filesystem: runtimeConfig({
            configuration: input.configuration,
            paths,
            denyRead: await unreadablePaths({ root, home }),
          }).filesystem,
        },
        undefined,
        input.cwd,
        networkID === undefined ? undefined : { commandId: networkID },
      );
      // From here on the wrap counts, so it must reach the tracker.
      let directory: string;
      let sandboxed: string[];
      let creatable: string[];
      try {
        creatable = await withoutBinds({ paths: paths.missing, binds: await readOnlyBinds(argv) });
        const devices =
          readOnly === undefined
            ? await sandboxDevices({ configuration: input.configuration })
            : [];
        sandboxed = withDevices({ argv, devices });
        directory = await mkdtemp(join(root, "call-"));
        if (networkID !== undefined) {
          SandboxManager.registerCommandNetworkLists(networkID, {
            allowedDomains: input.commandDomains,
          });
        }
      } catch (error) {
        SandboxManager.cleanupAfterCommand();
        throw error;
      }
      const pidFile = join(directory, "pid");
      const quarantine = () => quarantineCreated({ paths: creatable });
      const tracked = commands.track({
        directory,
        pidFile,
        // A background command can create a protected path after its call ended.
        over: async () => {
          if (networkID !== undefined) SandboxManager.unregisterCommandNetworkLists(networkID);
          const moved = await quarantine();
          if (moved.length > 0) {
            process.stderr.write(
              `opencode-sandbox-reviewer: a sandboxed command created ${moved.join(", ")}; moved aside as *.sandbox-created-*\n`,
            );
          }
        },
      });
      // Named `bash` because OpenCode picks the shell's arguments by its name.
      const shell = join(directory, "bash");
      try {
        await writeFile(
          shell,
          wrapperScript({ command: input.command, argv: sandboxed, pidFile }),
          {
            mode: 0o700,
          },
        );
      } catch (error) {
        tracked.callEnded();
        throw error;
      }
      return {
        shell,
        callEnded: () => {
          tracked.callEnded();
          return quarantine();
        },
      };
    },
  };
}
