import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  createCommandTracker,
  ensureSandboxTmp,
  expandPath,
  quarantineCreated,
  readOnlyCommand,
  readOnlyPaths,
  reviewerScratchRoot,
  sandboxDevices,
  sandboxPaths,
  shellQuote,
  withDevices,
  wrapperScript,
} from "./sandbox.js";
import { testProjectDirectory } from "./test-directory.js";

const exec = promisify(execFile);
const configuration = { allowWrite: [], denyWrite: [], allowedDomains: [], gpu: false, kfd: false };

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
    await writeFile(join(workspace, "AGENTS.md"), "");
    await writeFile(join(shared, "locked"), "");
    const paths = await sandboxPaths({
      directory: workspace,
      home,
      configuration: {
        allowWrite: ["~/shared", "build", "missing", "~/.cache"],
        denyWrite: ["~/shared/locked", "build/private", "~/.bashrc", "~/shared-other/config"],
        allowedDomains: [],
        gpu: false,
        kfd: false,
      },
    });
    expect(paths.allowWrite).toEqual([workspace, cache, shared, build]);
    // Existing protected paths are bound read-only; missing ones are watched instead.
    expect(paths.denyWrite).toEqual([join(workspace, "AGENTS.md"), join(shared, "locked")]);
    expect(paths.missing).toEqual([
      join(workspace, "opencode.json"),
      join(workspace, "opencode.jsonc"),
      join(workspace, ".opencode"),
      join(workspace, ".envrc"),
      join(build, "private"),
    ]);
  });

  it("drops a writable path inside a denied one", async () => {
    const directory = testDirectory();
    const home = join(directory, "fake-home");
    const workspace = join(directory, "workspace");
    const output = join(home, "private", "output");
    const scratch = join(home, "private", "scratch");
    await Promise.all([workspace, output, scratch].map((path) => mkdir(path, { recursive: true })));
    const paths = await sandboxPaths({
      directory: workspace,
      home,
      configuration: {
        allowWrite: ["~/private/output"],
        denyWrite: ["~/private"],
        allowedDomains: [],
        gpu: false,
        kfd: false,
      },
      ownedScratch: [scratch],
    });
    expect(paths.allowWrite).toEqual([workspace]);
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
    await writeFile(join(home, ".bashrc"), "");
    const after = await sandboxPaths({
      directory: workspace,
      home,
      configuration: { ...configuration, allowWrite: ["~"] },
    });
    expect(paths.allowWrite).toEqual([workspace, home]);
    expect(paths.missing).toContain(join(home, ".bashrc"));
    expect(paths.missing).toContain(join(home, ".config", "opencode"));
    expect(after.denyWrite).toContain(join(home, ".bashrc"));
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

  it("makes owned scratch directories writable only when they are real directories", async () => {
    const directory = testDirectory();
    const workspace = join(directory, "workspace");
    const scratch = join(directory, "claude-scratch");
    const link = join(directory, "claude-link");
    const file = join(directory, "claude-file");
    await Promise.all([mkdir(workspace), mkdir(scratch), writeFile(file, "")]);
    await symlink(scratch, link);
    const paths = await sandboxPaths({
      directory: workspace,
      home: join(directory, "home"),
      configuration,
      ownedScratch: [scratch, link, file, join(directory, "missing")],
    });
    expect(paths.allowWrite).toEqual([workspace, scratch]);
  });

  it("protects git hooks and config only when .git is a directory", async () => {
    const directory = testDirectory();
    const home = join(directory, "home");
    const git = join(directory, ".git");
    const gitPaths = [join(git, "hooks"), join(git, "config")];
    const read = async () => {
      const paths = await sandboxPaths({ directory, home, configuration });
      return [...paths.denyWrite, ...paths.missing];
    };
    expect(await read()).not.toContain(gitPaths[0]);
    expect(await read()).not.toContain(gitPaths[1]);
    await writeFile(git, "gitdir: elsewhere\n");
    expect(await read()).not.toContain(gitPaths[0]);
    expect(await read()).not.toContain(gitPaths[1]);
    await rm(git);
    await mkdir(join(git, "hooks"), { recursive: true });
    await writeFile(join(git, "config"), "");
    expect((await sandboxPaths({ directory, home, configuration })).denyWrite).toEqual(
      expect.arrayContaining(gitPaths),
    );
  });
});

describe("ensureSandboxTmp", () => {
  it("creates a private directory, accepts it again, and refuses a symlink", async () => {
    const directory = testDirectory();
    const path = join(directory, "claude");
    await ensureSandboxTmp(path);
    await ensureSandboxTmp(path);
    expect(((await stat(path)).mode & 0o777).toString(8)).toBe("700");
    const link = join(directory, "link");
    await symlink(path, link);
    await expect(ensureSandboxTmp(link)).rejects.toThrow(/not a directory of your own/);
  });
});

describe("quarantineCreated", () => {
  it("renames aside only the paths that exist now and reports them", async () => {
    const directory = testDirectory();
    const created = join(directory, "opencode.json");
    const absent = join(directory, ".envrc");
    await writeFile(created, "{}");
    const moved = await quarantineCreated({ paths: [created, absent], now: () => 42 });
    expect(moved).toEqual([created]);
    await expect(readFile(`${created}.sandbox-created-42`, "utf8")).resolves.toBe("{}");
    await expect(readFile(created, "utf8")).rejects.toThrow();
  });
});

describe("sandboxDevices", () => {
  it("lists only render nodes, in order, and none for a missing directory", async () => {
    const directory = testDirectory();
    await mkdir(join(directory, "dri"));
    for (const name of ["renderD129", "card1", "renderD128", "by-path"]) {
      await writeFile(join(directory, "dri", name), "");
    }
    await writeFile(join(directory, "kfd"), "");
    const gpu = { gpu: true, kfd: false };
    expect(await sandboxDevices({ configuration: gpu, directory })).toEqual([
      join(directory, "dri", "renderD128"),
      join(directory, "dri", "renderD129"),
    ]);
    expect(
      await sandboxDevices({ configuration: gpu, directory: join(directory, "missing") }),
    ).toEqual([]);
  });

  it("adds the AMD compute device only with kfd, and only when the host has it", async () => {
    const directory = testDirectory();
    await mkdir(join(directory, "dri"));
    await writeFile(join(directory, "dri", "renderD128"), "");
    const kfd = { gpu: false, kfd: true };
    const both = { gpu: true, kfd: true };
    expect(await sandboxDevices({ configuration: kfd, directory })).toEqual([]);
    await writeFile(join(directory, "kfd"), "");
    expect(await sandboxDevices({ configuration: kfd, directory })).toEqual([
      join(directory, "kfd"),
    ]);
    expect(await sandboxDevices({ configuration: both, directory })).toEqual([
      join(directory, "dri", "renderD128"),
      join(directory, "kfd"),
    ]);
    expect(await sandboxDevices({ configuration: { gpu: false, kfd: false }, directory })).toEqual(
      [],
    );
  });
});

describe("withDevices", () => {
  const line =
    "bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- /bin/sh -c 'echo --dev /dev --unshare-pid'";

  it("binds each device right after srt's own /dev mount", () => {
    expect(
      withDevices({ argv: ["/bin/sh", "-c", line], devices: ["/dev/dri/renderD128"] }),
    ).toEqual([
      "/bin/sh",
      "-c",
      "bwrap --ro-bind / / --dev /dev --dev-bind '/dev/dri/renderD128' '/dev/dri/renderD128' --unshare-pid --proc /proc -- /bin/sh -c 'echo --dev /dev --unshare-pid'",
    ]);
  });

  it("leaves the command line alone when there is no device", () => {
    expect(withDevices({ argv: ["/bin/sh", "-c", "bwrap -- true"], devices: [] })).toEqual([
      "/bin/sh",
      "-c",
      "bwrap -- true",
    ]);
  });

  it("ignores the same text inside a quoted mount path", () => {
    const quoted =
      "bwrap --bind '/w/x --dev /dev --unshare-pid y' '/w/x --dev /dev --unshare-pid y' --dev /dev --unshare-pid -- true";
    expect(
      withDevices({ argv: ["/bin/sh", "-c", quoted], devices: ["/dev/dri/renderD128"] }),
    ).toEqual([
      "/bin/sh",
      "-c",
      "bwrap --bind '/w/x --dev /dev --unshare-pid y' '/w/x --dev /dev --unshare-pid y' --dev /dev --dev-bind '/dev/dri/renderD128' '/dev/dri/renderD128' --unshare-pid -- true",
    ]);
  });

  it("refuses a command line whose only /dev mount text is in the command", () => {
    expect(() =>
      withDevices({
        argv: [
          "/bin/sh",
          "-c",
          "bwrap --ro-bind / / -- /bin/sh -c 'bwrap --dev /dev --unshare-pid'",
        ],
        devices: ["/dev/dri/renderD128"],
      }),
    ).toThrow(/sandbox\.gpu/);
    expect(() =>
      withDevices({
        argv: ["/bin/sh", "-c", "bwrap --ro-bind / / -- bwrap --dev /dev true"],
        devices: ["/dev/dri/renderD128"],
      }),
    ).toThrow(/sandbox\.gpu/);
  });

  it("refuses a /dev mount that srt no longer follows with --unshare-pid", () => {
    expect(() =>
      withDevices({
        argv: ["/bin/sh", "-c", "bwrap --dev /dev --proc /proc -- true"],
        devices: ["/dev/dri/renderD128"],
      }),
    ).toThrow(/sandbox\.gpu/);
  });

  it("refuses a command line without the /dev mount instead of running without the devices", () => {
    expect(() =>
      withDevices({ argv: ["/bin/sh", "-c", "bwrap -- true"], devices: ["/dev/dri/renderD128"] }),
    ).toThrow(/sandbox\.gpu/);
    expect(() =>
      withDevices({ argv: ["bwrap", "--dev", "/dev"], devices: ["/dev/dri/renderD128"] }),
    ).toThrow(/sandbox\.gpu/);
  });
});

describe("read-only commands", () => {
  it("make only the scratch directory writable and bind the runtime's own writable paths read-only", async () => {
    const directory = testDirectory();
    const present = join(directory, "tmp-claude");
    await mkdir(present);
    await expect(
      readOnlyPaths({
        scratch: join(directory, "scratch"),
        home: directory,
        runtimeWritable: [present, join(directory, "missing")],
      }),
    ).resolves.toEqual({
      allowWrite: [join(directory, "scratch")],
      denyWrite: [present],
      missing: [],
    });
  });

  it("point TMPDIR at the scratch directory and unset secret-looking variables first", async () => {
    const line = readOnlyCommand({
      command: 'echo "$TMPDIR [$API_KEY][$db_password][$PROXY_TOKEN_X][$KEEP]"; env | grep -c PATH',
      scratch: "/tmp/it's",
    });
    const { stdout } = await exec("/bin/sh", ["-c", line], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        TMPDIR: "/tmp/claude",
        API_KEY: "secret",
        db_password: "secret",
        PROXY_TOKEN_X: "secret",
        KEEP: "kept",
      },
    });
    expect(stdout).toBe("/tmp/it's [][][][kept]\n1\n");
  });

  it("clear secrets with a PATH that hides the tools, and refuse to run when one is left", async () => {
    const line = readOnlyCommand({ command: 'echo "[$API_KEY][$PATH]"', scratch: "/tmp/s" });
    const { stdout } = await exec("/bin/sh", ["-c", line], {
      env: { PATH: "/nonexistent", API_KEY: "secret" },
    });
    expect(stdout).toBe("[][/nonexistent]\n");
    const refused = await exec("/usr/bin/env", ["MY-API-KEY=secret", "/bin/sh", "-c", line], {
      env: { PATH: "/usr/bin:/bin" },
    }).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(refused).toMatchObject({ code: 126, stdout: "" });
    expect(refused.stderr).toContain("could not be cleared");
  });

  it("keep their scratch directories out of the paths bound read-only", async () => {
    expect(reviewerScratchRoot({ temp: "/tmp/opencode", home: "/home/u" })).toBe("/tmp/opencode");
    expect(reviewerScratchRoot({ temp: "/tmp/claude", home: "/home/u" })).toBe("/tmp");
    expect(reviewerScratchRoot({ temp: "/home/u/.npm/_logs/t", home: "/home/u" })).toBe("/tmp");
    const directory = testDirectory();
    const logs = join(directory, ".npm", "_logs");
    await mkdir(logs, { recursive: true });
    await symlink(logs, join(directory, "temp"));
    expect(reviewerScratchRoot({ temp: join(directory, "temp"), home: directory })).toBe("/tmp");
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

  it("runs the command line as its own child, recording its own PID", async () => {
    const directory = testDirectory();
    const path = join(directory, "wrapper");
    const pidFile = join(directory, "pid");
    const command = "print the PIDs";
    await writeFile(
      path,
      wrapperScript({ command, argv: ["/bin/sh", "-c", 'echo "$PPID"; echo "$$"'], pidFile }),
    );
    const { stdout } = await exec("/bin/sh", [path, "-c", command], { cwd: directory });
    const [parent, own] = stdout.split("\n");
    expect(await readFile(pidFile, "utf8")).toBe(`${parent}\n`);
    expect(own).not.toBe(parent);
  });

  it.each([
    ["an exit status", "exit 7", 7],
    ["a death by signal as 128 + n", 'kill -TERM "$$"', 143],
  ])("passes on %s", async (_, script, code) => {
    const directory = testDirectory();
    const path = join(directory, "wrapper");
    const pidFile = join(directory, "pid");
    const command = "fail";
    await writeFile(path, wrapperScript({ command, argv: ["/bin/sh", "-c", script], pidFile }));
    await expect(exec("/bin/sh", [path, "-c", command], { cwd: directory })).rejects.toMatchObject({
      code,
    });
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
  it("runs an entry's over callback once, when its command is over", async () => {
    const isAlive = vi.fn(() => true);
    const tracker = createCommandTracker({ cleanup: vi.fn(), isAlive, intervalMs: 60_000 });
    const entry = trackedDirectory();
    await writeFile(entry.pidFile, "123\n");
    const over = vi.fn(async () => undefined);
    tracker.track({ ...entry, over });
    await tracker.sweep();
    expect(over).not.toHaveBeenCalled();
    isAlive.mockReturnValue(false);
    await tracker.sweep();
    await tracker.sweep();
    expect(over).toHaveBeenCalledOnce();
  });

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
