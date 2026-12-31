import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  agentPaths,
  createCommandTracker,
  ensureSandboxTmp,
  expandPath,
  quarantineCreated,
  readOnlyBinds,
  readOnlyCommand,
  readOnlyPaths,
  realOrNearest,
  reviewerScratchRoot,
  sandboxDevices,
  sandboxPaths,
  shellQuote,
  unreadablePaths,
  withDevices,
  wrapperScript,
  writeAccess,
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
    const gitPaths = ["hooks", "config", "config.worktree", "commondir"].map((name) =>
      join(git, name),
    );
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
    await writeFile(join(git, "config.worktree"), "");
    await writeFile(join(git, "commondir"), "");
    expect((await sandboxPaths({ directory, home, configuration })).denyWrite).toEqual(
      expect.arrayContaining(gitPaths),
    );
  });
});

/** A linked worktree as git lays it out, without running git. */
async function addWorktree(input: { common: string; name: string; worktree: string }) {
  const { common, name, worktree } = input;
  const own = join(common, "worktrees", name);
  await Promise.all([own, worktree].map((path) => mkdir(path, { recursive: true })));
  await writeFile(join(worktree, ".git"), `gitdir: ${own}\n`);
  await writeFile(join(own, "commondir"), "../..\n");
  await writeFile(join(own, "gitdir"), `${join(worktree, ".git")}\n`);
  return own;
}

describe("sandboxPaths of a repository with linked worktrees", () => {
  it("opens a worktree's shared git directory but not what makes git run commands", async () => {
    const root = testDirectory();
    const common = join(root, "main", ".git");
    const directory = join(root, "linked");
    const own = await addWorktree({ common, name: "linked", worktree: directory });
    await mkdir(join(common, "hooks"));
    await writeFile(join(common, "config"), "");
    const paths = await sandboxPaths({ directory, home: join(root, "home"), configuration });
    expect(paths.allowWrite).toEqual([directory, common]);
    expect(paths.denyWrite).toEqual([
      join(common, "hooks"),
      join(common, "config"),
      join(directory, ".git"),
      join(own, "commondir"),
      join(own, "gitdir"),
    ]);
    expect(paths.missing).toEqual(
      expect.arrayContaining([join(common, "config.worktree"), join(own, "config.worktree")]),
    );
  });

  it("opens the other worktrees outside the workspace, with their protected files", async () => {
    const root = testDirectory();
    const directory = join(root, "main");
    const common = join(directory, ".git");
    const outside = join(root, "outside");
    const inside = join(directory, "trees", "inside");
    await addWorktree({ common, name: "outside", worktree: outside });
    await addWorktree({ common, name: "inside", worktree: inside });
    await writeFile(join(outside, "AGENTS.md"), "");
    await writeFile(join(inside, "AGENTS.md"), "");
    const paths = await sandboxPaths({ directory, home: join(root, "home"), configuration });
    expect(paths.allowWrite).toEqual([directory, outside]);
    expect(paths.denyWrite).toContain(join(outside, "AGENTS.md"));
    expect(paths.denyWrite).toContain(join(outside, ".git"));
    expect(paths.missing).toContain(join(outside, ".opencode"));
    // Already writable with the workspace, so it stays removable.
    expect(paths.denyWrite).not.toContain(join(inside, "AGENTS.md"));
    expect(paths.denyWrite).not.toContain(join(inside, ".git"));
  });

  it("protects the same files when the workspace is opened through a symlink", async () => {
    const root = testDirectory();
    const main = join(root, "main");
    const common = join(main, ".git");
    const linked = join(root, "linked");
    const own = await addWorktree({ common, name: "linked", worktree: linked });
    const home = join(root, "home");
    const through = async (target: string) => {
      const directory = join(root, `link-to-${target}`);
      await symlink(join(root, target), directory);
      const { denyWrite } = await sandboxPaths({ directory, home, configuration });
      return denyWrite;
    };
    const pointers = [join(linked, ".git"), join(own, "commondir"), join(own, "gitdir")];
    expect(await through("main")).toEqual(expect.arrayContaining(pointers));
    expect(await through("linked")).toEqual(expect.arrayContaining(pointers));
  });

  it("opens the git directory of a bare repository from its worktree, and none of a submodule", async () => {
    const root = testDirectory();
    const home = join(root, "home");
    const bare = join(root, "bare.git");
    const directory = join(root, "tree");
    await addWorktree({ common: bare, name: "tree", worktree: directory });
    expect((await sandboxPaths({ directory, home, configuration })).allowWrite).toEqual([
      directory,
      bare,
    ]);
    const submodule = join(root, "sub");
    await mkdir(join(root, ".git", "modules", "sub"), { recursive: true });
    await mkdir(submodule);
    await writeFile(join(submodule, ".git"), "gitdir: ../.git/modules/sub\n");
    expect((await sandboxPaths({ directory: submodule, home, configuration })).allowWrite).toEqual([
      submodule,
    ]);
  });

  it("opens a nested worktree with the outer one, and protects the files of both", async () => {
    const root = testDirectory();
    const directory = join(root, "main");
    const common = join(directory, ".git");
    const outer = join(root, "outer");
    const inner = join(outer, "trees", "inner");
    // Listed before the outer one.
    await addWorktree({ common, name: "a-inner", worktree: inner });
    await addWorktree({ common, name: "b-outer", worktree: outer });
    await Promise.all([inner, outer].map((path) => writeFile(join(path, "AGENTS.md"), "")));
    const paths = await sandboxPaths({ directory, home: join(root, "home"), configuration });
    expect(paths.allowWrite).toEqual([directory, outer]);
    expect(paths.denyWrite).toEqual(
      expect.arrayContaining([join(inner, "AGENTS.md"), join(outer, "AGENTS.md")]),
    );
  });

  it("adds no worktree in a directory the sandbox runtime keeps writable", async () => {
    const root = testDirectory();
    vi.stubEnv("CLAUDE_CODE_TMPDIR", join(root, "runtime-tmp"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const directory = join(root, "main");
    const worktree = join(root, "runtime-tmp", "tree");
    await addWorktree({ common: join(directory, ".git"), name: "tree", worktree });
    const paths = await sandboxPaths({ directory, home: join(root, "home"), configuration });
    expect(paths.allowWrite).toEqual([directory]);
  });

  it("opens no worktree that is denied or holds the home directory", async () => {
    const root = testDirectory();
    const directory = join(root, "main");
    const common = join(directory, ".git");
    const denied = join(root, "denied");
    const holder = join(root, "holder");
    await addWorktree({ common, name: "denied", worktree: denied });
    await addWorktree({ common, name: "holder", worktree: holder });
    const home = join(holder, "home");
    await mkdir(home);
    const paths = await sandboxPaths({
      directory,
      home,
      configuration: { ...configuration, denyWrite: [denied] },
    });
    expect(paths.allowWrite).toEqual([directory]);
  });
});

describe("writeAccess", () => {
  it("protects the runtime's own paths near the server and the command scripts", async () => {
    const root = testDirectory();
    const runtime = join(root, "run");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    const paths = await agentPaths({
      directory: root,
      home: join(root, "home"),
      configuration,
    });
    const access = (path: string) => writeAccess({ path: join(root, path), paths });
    expect(await access(join(".vscode", "tasks.json"))).toBe("protected");
    expect(await access(join("project", ".claude", "commands", "a.md"))).toBe("protected");
    expect(await access(join("project", ".git", "hooks", "pre-commit"))).toBe("protected");
    expect(await access(join("project", ".git", "config"))).toBe("protected");
    expect(await access(join("project", ".git", "description"))).toBe("writable");
    expect(await access(join("project", ".claude", "notes.md"))).toBe("writable");
    // Deeper than the runtime looks, so a sandboxed command can write it.
    expect(await access(join("a", "b", ".vscode", "tasks.json"))).toBe("writable");
    expect(await access(join("shell", ".zshenv"))).toBe("protected");
    const script = join("run", `opencode-sandbox-reviewer-${process.pid}`, "call-1", "bash");
    expect(await access(script)).toBe("protected");
  });
});

describe("unreadablePaths", () => {
  it("lists the scripts and the credential files that exist", async () => {
    const root = testDirectory();
    for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) {
      vi.stubEnv(name, "");
    }
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const state = join(root, ".local", "state", "opencode");
    const config = join(root, ".config", "opencode");
    await Promise.all([state, config].map((path) => mkdir(path, { recursive: true })));
    const files = [join(config, "service.json"), join(state, "service.json")];
    await Promise.all(files.map((path) => writeFile(path, "{}")));
    expect(await unreadablePaths({ root: "/scripts", home: root })).toEqual(["/scripts", ...files]);
  });
});

describe("realOrNearest", () => {
  it("follows a symlink to a missing file, and stops at a loop", async () => {
    const root = testDirectory();
    await mkdir(join(root, "real"));
    await symlink(join("real", "new.txt"), join(root, "dangling"));
    await symlink("real", join(root, "directory"));
    await symlink("loop", join(root, "loop"));
    expect(await realOrNearest(join(root, "dangling"))).toBe(join(root, "real", "new.txt"));
    expect(await realOrNearest(join(root, "directory", "a", "b"))).toBe(
      join(root, "real", "a", "b"),
    );
    expect(await realOrNearest(join(root, "loop"))).toBe(join(root, "loop"));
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

describe("readOnlyBinds", () => {
  it("reads the read-only binds of the sandbox, not of the command", async () => {
    const line =
      "bwrap --ro-bind / / --bind /w /w --ro-bind /dev/null '/w/a b/.git/hooks' -- /bin/sh -c x --ro-bind /dev/null /w/AGENTS.md";
    expect([...(await readOnlyBinds(["/bin/sh", "-c", line]))]).toEqual(["/", "/w/a b/.git/hooks"]);
  });

  it("reads the mounts srt passes through a file", async () => {
    const file = join(testDirectory(), "mounts");
    await writeFile(
      file,
      ["--bind", "/w", "/w", "--ro-bind", "/dev/null", "/w/.git/config", ""].join("\0"),
    );
    const line = `/bin/sh -c 'exec 9<"$1" && shift && exec "$@"' srt-args ${file} bwrap --args 9 -- true`;
    expect([...(await readOnlyBinds(["/bin/sh", "-c", line]))]).toEqual(["/w/.git/config"]);
  });

  it("gives none for a command line of another shape", async () => {
    for (const argv of [["bwrap", "--ro-bind", "/", "/"], ["/bin/sh", "-c", "bwrap 'open"], []]) {
      expect((await readOnlyBinds(argv)).size).toBe(0);
    }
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
