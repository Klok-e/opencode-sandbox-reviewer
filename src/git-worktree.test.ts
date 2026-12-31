import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { repositoryOf, worktreeCommonDirectory } from "./git-worktree.js";
import { testProjectDirectory } from "./test-directory.js";

const gitAvailable = spawnSync("git", ["--version"]).status === 0;

/** Without the `GIT_*` variables, which could point the setup at another repository. */
const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

function git(input: { cwd: string; args: string[] }): void {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
    ].concat(input.args),
    { cwd: input.cwd, env: gitEnvironment, stdio: "pipe" },
  );
}

/** A repository with one linked worktree beside it. */
function repository(): { base: string; main: string; worktree: string } {
  const base = testProjectDirectory();
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const worktree = join(base, "linked");
  mkdirSync(main);
  git({ cwd: main, args: ["init", "-q"] });
  git({ cwd: main, args: ["commit", "-q", "--allow-empty", "-m", "initial"] });
  git({ cwd: main, args: ["worktree", "add", "-q", "--detach", worktree] });
  return { base, main, worktree };
}

describe.skipIf(!gitAvailable)("worktreeCommonDirectory", () => {
  it("finds the shared git directory of a worktree, through a link too", async () => {
    const { base, main, worktree } = repository();
    symlinkSync(worktree, join(base, "link"));
    expect(await worktreeCommonDirectory(worktree)).toBe(join(main, ".git"));
    expect(await worktreeCommonDirectory(join(base, "link"))).toBe(join(main, ".git"));
  });

  it("resolves relative links", async () => {
    const { main, worktree } = repository();
    writeFileSync(join(worktree, ".git"), "gitdir: ../main/.git/worktrees/linked\n");
    writeFileSync(join(main, ".git", "worktrees", "linked", "gitdir"), "../../../../linked/.git\n");
    expect(await worktreeCommonDirectory(worktree)).toBe(join(main, ".git"));
  });

  it("finds the bare repository of a worktree", async () => {
    const { base, main } = repository();
    const bare = join(base, "bare.git");
    const worktree = join(base, "from-bare");
    git({ cwd: base, args: ["clone", "-q", "--bare", main, bare] });
    git({ cwd: bare, args: ["worktree", "add", "-q", "--detach", worktree] });
    expect(await worktreeCommonDirectory(worktree)).toBe(bare);
  });

  it("finds none for a main checkout, a worktree's subdirectory or a missing directory", async () => {
    const { base, main, worktree } = repository();
    mkdirSync(join(worktree, "nested"));
    expect(await worktreeCommonDirectory(main)).toBeUndefined();
    expect(await worktreeCommonDirectory(join(worktree, "nested"))).toBeUndefined();
    expect(await worktreeCommonDirectory(join(base, "missing"))).toBeUndefined();
  });

  it("refuses a directory that names another worktree's git directory", async () => {
    const { base, worktree } = repository();
    const forged = join(base, "forged");
    mkdirSync(forged);
    cpSync(join(worktree, ".git"), join(forged, ".git"));
    expect(await worktreeCommonDirectory(forged)).toBeUndefined();
  });

  it("refuses a symlinked .git", async () => {
    const { base, worktree } = repository();
    const forged = join(base, "forged");
    mkdirSync(forged);
    symlinkSync(join(worktree, ".git"), join(forged, ".git"));
    expect(await worktreeCommonDirectory(forged)).toBeUndefined();
  });

  it("refuses a git directory of its own that claims another repository's commondir", async () => {
    const { base, main } = repository();
    const forged = join(base, "forged");
    const own = join(forged, "worktrees", "own");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(forged, ".git"), `gitdir: ${own}\n`);
    writeFileSync(join(own, "commondir"), `${join(main, ".git")}\n`);
    writeFileSync(join(own, "gitdir"), `${join(forged, ".git")}\n`);
    expect(await worktreeCommonDirectory(forged)).toBeUndefined();
  });

  it("refuses a worktree moved without git", async () => {
    const { base, worktree } = repository();
    const moved = join(base, "moved");
    renameSync(worktree, moved);
    expect(await worktreeCommonDirectory(moved)).toBeUndefined();
  });

  it("refuses link files that are not small regular files", async () => {
    const { main, worktree } = repository();
    const commondir = join(main, ".git", "worktrees", "linked", "commondir");
    rmSync(commondir);
    execFileSync("mkfifo", [commondir]);
    expect(await worktreeCommonDirectory(worktree)).toBeUndefined();
    rmSync(commondir);
    writeFileSync(commondir, "x".repeat(100_000));
    expect(await worktreeCommonDirectory(worktree)).toBeUndefined();
  });

  it("refuses a .git file without a gitdir line", async () => {
    const { main, worktree } = repository();
    writeFileSync(join(worktree, ".git"), `${join(main, ".git", "worktrees", "linked")}\n`);
    expect(await worktreeCommonDirectory(worktree)).toBeUndefined();
  });
});

describe.skipIf(!gitAvailable)("repositoryOf", () => {
  it("lists the linked worktrees from the main checkout and from a worktree", async () => {
    const { base, main, worktree } = repository();
    const second = join(base, "second");
    git({ cwd: main, args: ["worktree", "add", "-q", "--detach", second] });
    const common = join(main, ".git");
    const expected = {
      common,
      worktrees: [
        { directory: worktree, gitDirectory: join(common, "worktrees", "linked"), common },
        { directory: second, gitDirectory: join(common, "worktrees", "second"), common },
      ],
    };
    expect(await repositoryOf(main)).toEqual(expected);
    expect(await repositoryOf(worktree)).toEqual(expected);
  });

  it("leaves out a listed directory that does not point back", async () => {
    const { base, main, worktree } = repository();
    const victim = join(base, "victim");
    mkdirSync(victim);
    const forged = join(main, ".git", "worktrees", "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, "commondir"), "../..\n");
    writeFileSync(join(forged, "gitdir"), `${join(victim, ".git")}\n`);
    const directories = async () =>
      (await repositoryOf(main))?.worktrees.map(({ directory }) => directory);
    expect(await directories()).toEqual([worktree]);
    // A repository of its own does not point back either.
    git({ cwd: victim, args: ["init", "-q"] });
    expect(await directories()).toEqual([worktree]);
    rmSync(worktree, { recursive: true });
    expect(await directories()).toEqual([]);
  });

  it("finds none for a directory without a repository or with a symlinked .git", async () => {
    const { base, main } = repository();
    expect(await repositoryOf(base)).toBeUndefined();
    const forged = join(base, "forged");
    mkdirSync(forged);
    symlinkSync(join(main, ".git"), join(forged, ".git"));
    expect(await repositoryOf(forged)).toBeUndefined();
  });
});
