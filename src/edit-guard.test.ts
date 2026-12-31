import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vite-plus/test";

import {
  asksOnlyWritable,
  createToolReviewCheck,
  hiddenTarget,
  protectedTargets,
  writtenPaths,
} from "./edit-guard.js";
import { sandboxPaths } from "./sandbox.js";
import { testProjectDirectory } from "./test-directory.js";

describe("writtenPaths", () => {
  it("reads path arguments of every tool but the known readers", () => {
    expect(writtenPaths({ tool: "edit", input: { path: "a.ts" } })).toEqual(["a.ts"]);
    expect(writtenPaths({ tool: "write", input: { filePath: "b.ts" } })).toEqual(["b.ts"]);
    expect(writtenPaths({ tool: "multiedit", input: { file_path: "c.ts" } })).toEqual(["c.ts"]);
    expect(writtenPaths({ tool: "create_file", input: { filename: "d.ts" } })).toEqual(["d.ts"]);
    for (const tool of ["read", "grep", "glob", "list", "lsp"]) {
      expect(writtenPaths({ tool, input: { path: "AGENTS.md" } })).toEqual([]);
    }
    expect(writtenPaths({ tool: "edit", input: "AGENTS.md" })).toEqual([]);
  });

  it("reads every file header of a patch, the move target included", () => {
    const patchText = [
      "*** Begin Patch",
      "*** Add File: new.md",
      "+x",
      "*** Delete File: old.md",
      "*** Update File: src/a.ts",
      "*** Move to: .opencode/a.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    expect(writtenPaths({ tool: "patch", input: { patchText } })).toEqual([
      "new.md",
      "old.md",
      "src/a.ts",
      ".opencode/a.ts",
    ]);
    expect(writtenPaths({ tool: "apply_patch", input: { input: patchText } })).toHaveLength(4);
  });
});

async function registry() {
  return [
    { id: "shell" },
    { id: "edit" },
    { id: "webfetch" },
    { id: "apply_patch", options: { namespace: "apply" } },
  ];
}

describe("createToolReviewCheck", () => {
  it("reviews every tool but the built-ins and the listed names", async () => {
    const needsReview = createToolReviewCheck({
      unreviewedTools: ["deepwiki_*", "docs_read"],
      registry,
    });
    for (const tool of [
      "shell",
      "edit",
      "execute",
      "webfetch",
      "deepwiki_ask_wiki_question",
      "docs_read",
    ]) {
      expect(await needsReview(tool)).toBe(false);
    }
    for (const tool of ["browser_click", "docs_read_all", "other_deepwiki_ask", "deepwiki"]) {
      expect(await needsReview(tool)).toBe(true);
    }
    expect(await createToolReviewCheck({ unreviewedTools: ["a.b"], registry })("aXb")).toBe(true);
  });

  it("reviews a built-in name an MCP tool took over, or any when the registry cannot be listed", async () => {
    const needsReview = createToolReviewCheck({ unreviewedTools: [], registry });
    expect(await needsReview("apply_patch")).toBe(true);
    // Unlisted built-ins, such as Code Mode's execute, are still built-ins.
    expect(await needsReview("todowrite")).toBe(false);
    const broken = createToolReviewCheck({
      unreviewedTools: [],
      registry: async () => {
        throw new Error("unavailable");
      },
    });
    expect(await broken("edit")).toBe(true);
  });
});

/** What sandboxed commands of a workspace may write, with the given settings. */
function access(input: { directory: string; allowWrite?: string[]; denyWrite?: string[] }) {
  return sandboxPaths({
    directory: input.directory,
    home: join(input.directory, "no-home"),
    configuration: {
      allowWrite: input.allowWrite ?? [],
      denyWrite: input.denyWrite ?? [],
      allowedDomains: [],
      gpu: false,
      kfd: false,
    },
  });
}

describe("protectedTargets", () => {
  it("finds protected workspace paths, relative, absolute or through a symlink", async () => {
    const directory = testProjectDirectory();
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, ".opencode"));
    mkdirSync(join(directory, ".git"));
    mkdirSync(join(directory, "docs"));
    symlinkSync(join(directory, ".opencode"), join(directory, "docs", "link"));
    expect(
      await protectedTargets({
        directory,
        paths: [
          "src/main.ts",
          "AGENTS.md",
          join(directory, ".opencode", "sandbox-reviewer.jsonc"),
          "docs/link/plugin.ts",
          ".git/hooks/pre-commit",
          "docs/AGENTS.md",
          "AGENTS.md.bak",
          "bash/.bashrc",
          "../.bashrc",
        ],
        sandbox: await access({ directory }),
        denyWrite: [],
      }),
    ).toEqual([
      join(directory, "AGENTS.md"),
      join(directory, ".opencode", "sandbox-reviewer.jsonc"),
      join(directory, "docs", "link", "plugin.ts"),
      join(directory, ".git", "hooks", "pre-commit"),
      // Outside every writable path, `../.bashrc` is OpenCode's to ask about.
      join(directory, "bash", ".bashrc"),
    ]);
  });

  it("finds a path a symlink leads outside every writable one, existing or not", async () => {
    const root = testProjectDirectory();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, "workspace");
    mkdirSync(directory);
    symlinkSync(root, join(directory, "up"));
    symlinkSync(join(root, "new.txt"), join(directory, "dangling"));
    expect(
      await protectedTargets({
        directory,
        paths: ["up/other.txt", "dangling", "up/workspace/a.ts", join(root, "other.txt")],
        sandbox: await access({ directory }),
        denyWrite: [],
      }),
    ).toEqual([join(directory, "up", "other.txt"), join(directory, "dangling")]);
  });

  it("finds a protected path that is itself a symlink, through another alias", async () => {
    const directory = testProjectDirectory();
    const elsewhere = testProjectDirectory();
    onTestFinished(() => {
      rmSync(directory, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    });
    symlinkSync(elsewhere, join(directory, ".opencode"));
    symlinkSync(elsewhere, join(directory, "alias"));
    expect(
      await protectedTargets({
        directory,
        paths: ["alias/plugin.ts"],
        sandbox: await access({ directory }),
        denyWrite: [],
      }),
    ).toEqual([join(directory, "alias", "plugin.ts")]);
  });

  it("finds paths sandboxed commands may not write, from any workspace", async () => {
    const root = testProjectDirectory();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const denyWrite = [join(root, "dotfiles", "plugins"), join(root, "dotfiles", "config.jsonc")];
    const plugin = join(root, "dotfiles", "plugins", "wait.ts");
    const targets = async (directory: string, paths: string[]) =>
      protectedTargets({
        directory,
        paths,
        sandbox: await access({ directory, denyWrite }),
        denyWrite,
      });
    expect(await targets(join(root, "dotfiles", "plugins"), ["wait.ts"])).toEqual([plugin]);
    expect(await targets(join(root, "other"), [plugin, "plugins/wait.ts"])).toEqual([plugin]);
    expect(await targets(join(root, "dotfiles"), ["config.jsonc", "notes.md"])).toEqual([
      join(root, "dotfiles", "config.jsonc"),
    ]);
  });
});

describe("asksOnlyWritable", () => {
  it("accepts edits and directories that sandboxed commands write, and nothing else", async () => {
    const root = testProjectDirectory();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, "workspace");
    const shared = join(root, "shared");
    mkdirSync(directory);
    mkdirSync(join(shared, "locked"), { recursive: true });
    symlinkSync(root, join(shared, "escape"));
    const sandbox = () =>
      access({ directory, allowWrite: [shared], denyWrite: [join(shared, "locked")] });
    const asks = (action: string, ...resources: string[]) =>
      asksOnlyWritable({ action, resources, sandbox });
    expect(await asks("edit", join(shared, "new", "a.ts"))).toBe(true);
    expect(await asks("external_directory", `${shared}/*`)).toBe(true);
    expect(await asks("edit", join(shared, "a.ts"), join(root, "b.ts"))).toBe(false);
    expect(await asks("edit", join(shared, "locked", "a.ts"))).toBe(false);
    expect(await asks("edit", join(shared, ".bashrc"))).toBe(false);
    expect(await asks("edit", join(shared, "escape", "a.ts"))).toBe(false);
    expect(await asks("edit", `${shared}/**/a.ts`)).toBe(false);
    // Relative to a project root the request does not name.
    expect(await asks("edit", "a.ts")).toBe(false);
    expect(await asks("edit")).toBe(false);
    expect(await asks("webfetch", join(shared, "a.ts"))).toBe(false);
  });
});

describe("hiddenTarget", () => {
  it("finds a read of a hidden file, or a search that would show it", async () => {
    const root = testProjectDirectory();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, "home", "state");
    const file = join(state, "service.json");
    mkdirSync(state, { recursive: true });
    writeFileSync(file, "{}");
    symlinkSync(file, join(root, "link"));
    const hidden = (tool: string, input: unknown) =>
      hiddenTarget({ tool, input, directory: root, home: join(root, "home"), hidden: [file] });
    expect(await hidden("read", { path: "~/state/service.json" })).toBe(file);
    expect(await hidden("read", { filePath: "link" })).toBe(file);
    expect(await hidden("read", { path: state })).toBeUndefined();
    expect(await hidden("grep", { pattern: "password", path: state })).toBe(file);
    expect(await hidden("grep", { pattern: "password" })).toBe(file);
    expect(await hidden("grep", { pattern: "x", path: join(state, "log") })).toBeUndefined();
    expect(await hidden("glob", { pattern: "**", path: state })).toBeUndefined();
  });
});
