import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { protectedTargets, writtenPaths } from "./edit-guard.js";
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
    expect(await protectedTargets({ directory, paths: ["alias/plugin.ts"] })).toEqual([
      join(directory, "alias", "plugin.ts"),
    ]);
  });
});
