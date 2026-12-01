import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { protectedWorkspacePaths, within } from "./sandbox.js";
import { isRecord } from "./shared.js";

/** The permission action a file-tool edit of a protected workspace path asks for. */
export const protectedEditAction = "protected_edit";

const pathKeys = ["path", "filePath", "file_path", "filename", "target", "destination"];
const patchKeys = ["patchText", "patch_text", "patch", "input"];

/** Paths named by `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:`. */
const patchHeader = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** OpenCode's tools that only read; every other tool may write the paths it names. */
const readOnlyTools = new Set(["read", "grep", "glob", "list", "lsp"]);

/**
 * The paths a tool call may write, as given: its path arguments and the file
 * headers of a patch. Any tool but a known reader counts, so a writing tool is
 * covered whatever it is called.
 */
export function writtenPaths(input: { tool: string; input: unknown }): string[] {
  if (readOnlyTools.has(input.tool) || !isRecord(input.input)) return [];
  const args = input.input;
  const paths = pathKeys.map((key) => args[key]).filter(nonEmpty);
  for (const key of patchKeys) {
    const patch = args[key];
    if (typeof patch !== "string" || !patch.includes("*** Begin Patch")) continue;
    for (const match of patch.matchAll(patchHeader)) {
      const path = match[1]?.trim();
      if (path) paths.push(path);
    }
  }
  return paths;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The paths among `paths` that are, or are inside, a protected workspace path.
 * Relative paths resolve against the workspace. A symlink is followed as far as
 * the path exists, so a link elsewhere into `.opencode/` is caught too.
 */
export async function protectedTargets(input: {
  directory: string;
  paths: readonly string[];
}): Promise<string[]> {
  const roots = (
    await Promise.all(
      protectedWorkspacePaths.map(async (path) => {
        const root = join(input.directory, path);
        return [root, await realOrSelf(root)];
      }),
    )
  ).flat();
  const hits: string[] = [];
  for (const path of input.paths) {
    const lexical = resolve(input.directory, path);
    const real = await realOrSelf(lexical);
    if (roots.some((root) => within({ path: lexical, root }) || within({ path: real, root }))) {
      hits.push(lexical);
    }
  }
  return [...new Set(hits)];
}

/** The real path of `path`, or of its nearest existing ancestor with the rest appended. */
async function realOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await realOrSelf(parent), basename(path));
  }
}
