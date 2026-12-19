import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { createToolReviewCheck, protectedTargets, writtenPaths } from "./edit-guard.js";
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

describe("protectedTargets", () => {
  it("finds protected workspace paths, relative, absolute or through a symlink", async () => {
    const directory = testProjectDirectory();
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, ".opencode"));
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
        ],
        denyWrite: [],
      }),
    ).toEqual([
      join(directory, "AGENTS.md"),
      join(directory, ".opencode", "sandbox-reviewer.jsonc"),
      join(directory, "docs", "link", "plugin.ts"),
      join(directory, ".git", "hooks", "pre-commit"),
    ]);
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
      await protectedTargets({ directory, paths: ["alias/plugin.ts"], denyWrite: [] }),
    ).toEqual([join(directory, "alias", "plugin.ts")]);
  });

  it("finds paths sandboxed commands may not write, from any workspace", async () => {
    const root = testProjectDirectory();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const denyWrite = [join(root, "dotfiles", "plugins"), join(root, "dotfiles", "config.jsonc")];
    const plugin = join(root, "dotfiles", "plugins", "wait.ts");
    const targets = (directory: string, paths: string[]) =>
      protectedTargets({ directory, paths, denyWrite });
    expect(await targets(join(root, "dotfiles", "plugins"), ["wait.ts"])).toEqual([plugin]);
    expect(await targets(join(root, "other"), [plugin, "plugins/wait.ts"])).toEqual([plugin]);
    expect(await targets(join(root, "dotfiles"), ["config.jsonc", "notes.md"])).toEqual([
      join(root, "dotfiles", "config.jsonc"),
    ]);
  });
});
