import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Commands that can throw away uncommitted work. Output redirection is left out: nearly every command has one. */
const discardingCommands = [
  /\bgit(?:\s+-[cC]\s+\S+)*\s+(?:reset|checkout|restore|clean|stash|switch|rm)\b/,
  /(?:^|[\s;&|(])(?:rm|mv|cp|truncate)(?:\s|$)/,
];

export function discardsWork(commands: readonly string[]): boolean {
  return commands.some((command) => discardingCommands.some((pattern) => pattern.test(command)));
}

const MAX_STATUS_CHARS = 4_000;

export type RunGit = (input: { args: string[]; cwd: string }) => Promise<string>;

/** What the reviewer gets; `complete` is false when the output was cut or unavailable. */
export type GitStatus = { output: string; complete: boolean };

/**
 * `git status` of the directory a command runs in, for the reviewer to tell
 * whether a discarding command loses anything. `core.fsmonitor` is turned off
 * so the status runs no command the repository configures.
 */
export async function gitStatus(input: { cwd: string; run?: RunGit }): Promise<GitStatus> {
  const run = input.run ?? runGit;
  let output: string;
  try {
    output = await run({
      args: [
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "--branch",
        "--untracked-files=all",
      ],
      cwd: input.cwd,
    });
  } catch {
    return { output: "unavailable: not a git repository, or git failed", complete: false };
  }
  if (output.length <= MAX_STATUS_CHARS) return { output, complete: true };
  const rest = output.slice(MAX_STATUS_CHARS).split("\n").filter(Boolean).length;
  return {
    output: `${output.slice(0, MAX_STATUS_CHARS)}\n…[about ${rest} more lines left out]`,
    complete: false,
  };
}

async function runGit(input: { args: string[]; cwd: string }): Promise<string> {
  const { stdout } = await promisify(execFile)("git", input.args, {
    cwd: input.cwd,
    timeout: 5_000,
    maxBuffer: 4_000_000,
  });
  return stdout;
}
