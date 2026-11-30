import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  createCommandTracker,
  expandPath,
  sandboxPaths,
  shellQuote,
  wrapperScript,
} from "./sandbox.js";
import { testProjectDirectory } from "./test-directory.js";

const exec = promisify(execFile);
const configuration = { allowWrite: [], denyWrite: [], allowedDomains: [] };

function testDirectory() {
  const directory = testProjectDirectory();
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe("expandPath", () => {
  it("expands home and relative paths without re-rooting absolute paths", () => {
    const directory = join(process.cwd(), "workspace");
    const home = join(process.cwd(), "home");
    const absolute = join(process.cwd(), "external");
    expect(expandPath({ path: "~", home, directory })).toBe(home);
    expect(expandPath({ path: "~/cache", home, directory })).toBe(join(home, "cache"));
    expect(expandPath({ path: "cache", home, directory })).toBe(join(directory, "cache"));
    expect(expandPath({ path: absolute, home, directory })).toBe(absolute);
  });
});

describe("sandboxPaths", () => {
  it("keeps only existing writable roots and protects only paths inside those roots", async () => {
    const directory = testDirectory();
    const home = join(directory, "fake-home");
    const workspace = join(directory, "workspace");
    const cache = join(home, ".cache");
    const shared = join(home, "shared");
    const build = join(workspace, "build");
    await Promise.all([cache, shared, build].map((path) => mkdir(path, { recursive: true })));
    const paths = await sandboxPaths({
      directory: workspace,
      home,
      configuration: {
        allowWrite: ["~/shared", "build", "missing", "~/.cache"],
        denyWrite: ["~/shared/locked", "build/private", "~/.bashrc", "~/shared-other/config"],
        allowedDomains: [],
      },
    });
    expect(paths.allowWrite).toEqual([workspace, cache, shared, build]);
    expect(paths.denyWrite).toEqual([
      join(workspace, "opencode.json"),
      join(workspace, "opencode.jsonc"),
      join(workspace, ".opencode"),
      join(workspace, "AGENTS.md"),
      join(workspace, ".envrc"),
      join(shared, "locked"),
      join(build, "private"),
    ]);
  });

  it("protects home startup files when home itself is writable", async () => {
    const directory = testDirectory();
    const home = join(directory, "home");
    const workspace = join(directory, "workspace");
    await Promise.all([mkdir(home), mkdir(workspace)]);
    const paths = await sandboxPaths({
      directory: workspace,
      home,
      configuration: { ...configuration, allowWrite: ["~"] },
    });
    expect(paths.allowWrite).toEqual([workspace, home]);
    expect(paths.denyWrite).toContain(join(home, ".bashrc"));
    expect(paths.denyWrite).toContain(join(home, ".config", "opencode"));
  });

  it("protects private paths only where an existing writable root covers them", async () => {
    const directory = testDirectory();
    const workspace = join(directory, "workspace");
    const inside = join(workspace, "..private");
    const outside = join(directory, "outside");
    await Promise.all([mkdir(inside, { recursive: true }), mkdir(outside)]);
    const paths = await sandboxPaths({
      directory: workspace,
      home: join(directory, "home"),
      configuration,
      privatePaths: [inside, outside],
    });
    expect(paths.allowWrite).toEqual([workspace]);
    expect(paths.denyWrite).toContain(inside);
    expect(paths.denyWrite).not.toContain(outside);
  });

  it("protects git hooks and config only when .git is a directory", async () => {
    const directory = testDirectory();
    const home = join(directory, "home");
    const git = join(directory, ".git");
    const gitPaths = [join(git, "hooks"), join(git, "config")];
    const read = async () => (await sandboxPaths({ directory, home, configuration })).denyWrite;
    expect(await read()).not.toContain(gitPaths[0]);
    expect(await read()).not.toContain(gitPaths[1]);
    await writeFile(git, "gitdir: elsewhere\n");
    expect(await read()).not.toContain(gitPaths[0]);
    expect(await read()).not.toContain(gitPaths[1]);
    await rm(git);
    await mkdir(git);
    expect(await read()).toEqual(expect.arrayContaining(gitPaths));
  });
});

describe("shellQuote", () => {
  it.each(["", "two words", "a'b", "$HOME; echo extra\nnext"])(
    "preserves a literal POSIX shell word: %j",
    async (value) => {
      const { stdout } = await exec("/bin/sh", ["-c", `printf '%s' ${shellQuote(value)}`]);
      expect(stdout).toBe(value);
    },
  );
});

describe("wrapperScript", () => {
  it("executes exactly the configured argv for the matching command", async () => {
    const directory = testDirectory();
    const path = join(directory, "wrapper");
    const pidFile = join(directory, "process id");
    const command = "echo 'original text'";
    await writeFile(
      path,
      wrapperScript({ command, argv: ["/bin/echo", "ok", "a'b $HOME"], pidFile }),
    );
    await expect(exec("/bin/sh", [path, "-c", command], { cwd: directory })).resolves.toEqual({
      stdout: "ok a'b $HOME\n",
      stderr: "",
    });
    expect(await readFile(pidFile, "utf8")).toMatch(/^[1-9]\d*\n$/);
  });

  it("records the same PID the exec'd program sees", async () => {
    const directory = testDirectory();
    const path = join(directory, "wrapper");
    const pidFile = join(directory, "pid");
    const command = "print the PID";
    await writeFile(
      path,
      wrapperScript({ command, argv: ["/bin/sh", "-c", 'echo "$$"'], pidFile }),
    );
    const { stdout } = await exec("/bin/sh", [path, "-c", command], { cwd: directory });
    expect(await readFile(pidFile, "utf8")).toBe(stdout);
  });

  it.each([
    ["-c", "echo changed"],
    ["-x", "echo original"],
    ["-c", "echo original", "extra"],
  ])("rejects changed invocation arguments with exit 126: %j", async (...args) => {
    const directory = testDirectory();
    const path = join(directory, "wrapper");
    const pidFile = join(directory, "pid");
    await writeFile(
      path,
      wrapperScript({ command: "echo original", argv: ["/bin/echo", "ran"], pidFile }),
    );
    await expect(exec("/bin/sh", [path, ...args], { cwd: directory })).rejects.toMatchObject({
      code: 126,
      stdout: "",
      stderr: expect.stringContaining("the command changed after it was sandboxed"),
    });
    await expect(stat(pidFile)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function trackedDirectory() {
  const directory = testDirectory();
  return { directory, pidFile: join(directory, "pid") };
}

describe("createCommandTracker", () => {
  it("cleans up a dead process immediately and keeps a live one even after its tool call ends", async () => {
    const cleanup = vi.fn();
    const isAlive = vi.fn((pid: number) => pid === 123);
    let time = 0;
    const tracker = createCommandTracker({ cleanup, isAlive, now: () => time, intervalMs: 60_000 });
    const live = trackedDirectory();
    const dead = trackedDirectory();
    await writeFile(live.pidFile, "123\n");
    await writeFile(dead.pidFile, "456\n");
    tracker.track(live).callEnded();
    tracker.track(dead);
    await Promise.all([tracker.sweep(), tracker.sweep()]);
    expect(isAlive.mock.calls).toEqual([[123], [456]]);
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(stat(dead.directory)).rejects.toMatchObject({ code: "ENOENT" });

    time = 600_001;
    await tracker.sweep();
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await stat(live.directory)).isDirectory()).toBe(true);

    isAlive.mockReturnValue(false);
    await tracker.sweep();
    await tracker.sweep();
    expect(cleanup).toHaveBeenCalledTimes(2);
    await expect(stat(live.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { name: "ended tool call", ends: true, limit: 30_000 },
    { name: "unended tool call", ends: false, limit: 600_000 },
  ])("expires a missing PID file after the timeout for an $name", async ({ ends, limit }) => {
    let time = 0;
    const cleanup = vi.fn();
    const isAlive = vi.fn(() => false);
    const tracker = createCommandTracker({ cleanup, isAlive, now: () => time, intervalMs: 60_000 });
    const entry = trackedDirectory();
    const tracked = tracker.track(entry);
    const start = 90_000;
    time = start;
    if (ends) tracked.callEnded();
    await tracker.sweep();
    expect(cleanup).not.toHaveBeenCalled();

    const deadline = ends ? start + limit : limit;
    time = deadline - 1;
    await tracker.sweep();
    expect(cleanup).not.toHaveBeenCalled();
    expect((await stat(entry.directory)).isDirectory()).toBe(true);

    time = deadline + 1;
    await tracker.sweep();
    await tracker.sweep();
    expect(isAlive).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(stat(entry.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
