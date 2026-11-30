import { execFile, spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { discardsWork, gitStatus, type RunGit } from "./git-status.js";
import { testProjectDirectory } from "./test-directory.js";

const gitAvailable = spawnSync("git", ["--version"]).status === 0;

describe("discardsWork", () => {
  it.each([
    "git reset --hard",
    "git checkout -- notes.txt",
    "git restore notes.txt",
    "git clean -n",
    "git stash",
    "git -C work -c color.ui=false switch main",
    "git rm notes.txt",
    "rm notes.txt",
    "rm -f -R notes",
    "rm --recursive notes",
    "echo ok && rm -rf notes",
    " mv old.txt new.txt",
    "echo ok;cp draft.txt notes.txt",
    "printf '%s' ok|cp draft.txt notes.txt",
    "(truncate -s 0 notes.txt)",
  ])("flags potentially discarding commands: %s", (command) => {
    expect(discardsWork(["git status", command])).toBe(true);
  });

  it.each([
    "git status",
    "git diff",
    "git log",
    "npm run cp-assets",
    "echo rmdir",
    "echo remove",
    "echo truncate_file",
    "printf '%s' notes",
  ])("leaves other commands unflagged: %s", (command) => {
    expect(discardsWork([command])).toBe(false);
  });
});

describe("gitStatus", () => {
  it.runIf(gitAvailable)("reports an untracked file in a real temporary repository", async () => {
    const cwd = testProjectDirectory();
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await promisify(execFile)("git", ["init", "--quiet", "--template="], { cwd });
    await writeFile(join(cwd, "status-test.txt"), "draft");
    await expect(gitStatus({ cwd })).resolves.toEqual({
      output: expect.stringContaining("?? status-test.txt\n"),
      complete: true,
    });
  });

  it("uses porcelain status in the command's cwd with fsmonitor disabled", async () => {
    const cwd = process.cwd();
    const output = "## main\n M notes.txt\n?? draft.txt\n";
    const run = vi.fn<RunGit>(async () => output);
    await expect(gitStatus({ cwd, run })).resolves.toEqual({ output, complete: true });
    expect(run).toHaveBeenCalledExactlyOnceWith({
      cwd,
      args: [
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "--branch",
        "--untracked-files=all",
      ],
    });
  });

  it("returns an unavailable marker when git fails", async () => {
    const run = vi.fn<RunGit>().mockRejectedValue(new Error("not a repository"));
    await expect(gitStatus({ cwd: process.cwd(), run })).resolves.toEqual({
      output: "unavailable: not a git repository, or git failed",
      complete: false,
    });
  });

  it("retains at most 4,000 characters of status and marks omitted lines", async () => {
    const prefix = "?? notes.txt\n".padEnd(4_000, "x");
    const run = vi.fn<RunGit>(async () => `${prefix}\n?? omitted.txt\n?? another.txt\n`);
    await expect(gitStatus({ cwd: process.cwd(), run })).resolves.toEqual({
      output: `${prefix}\n…[about 2 more lines left out]`,
      complete: false,
    });
  });
});
