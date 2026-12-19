import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { protectedWorkspacePaths, within } from "./sandbox.js";
import { isRecord } from "./shared.js";

/** The permission action a file-tool edit of a protected path asks for. */
export const protectedEditAction = "protected_edit";

const pathKeys = ["path", "filePath", "file_path", "filename", "target", "destination"];
const patchKeys = ["patchText", "patch_text", "patch", "input"];

/** Paths named by `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:`. */
const patchHeader = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** The permission action a call of a tool outside OpenCode's built-ins and the allowlist asks for. */
export const externalToolAction = "external_tool";

/**
 * OpenCode's built-in tools. Each either asks for its own permissions or is
 * covered by the sandbox and the protected-path check; `execute` runs Code
 * Mode, whose inner tool calls pass through the tool hooks on their own.
 */
const builtInTools = new Set([
  "shell",
  "read",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "grep",
  "glob",
  "list",
  "lsp",
  "webfetch",
  "websearch",
  "question",
  "skill",
  "subagent",
  "task",
  "todowrite",
  "todoread",
  "execute",
]);

/** `*` matches any run of characters; everything else is literal. */
function namePattern(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
}

/** A registered tool as the host lists it; MCP tools carry their server as namespace. */
export type RegisteredTool = {
  readonly id: string;
  readonly options?: { readonly namespace?: string };
};

/**
 * Whether a call of `tool` needs a review of its own: every tool but the
 * built-ins and those `unreviewedTools` names. An MCP tool is named
 * `<server>_<tool>`, which can equal a built-in's name and replace it in the
 * registry, so a built-in name counts only while no namespaced tool is
 * registered under it. Some built-ins, `execute` among them, are not in the
 * listed registry at all. A registry that cannot be read means a review.
 */
export function createToolReviewCheck(input: {
  unreviewedTools: readonly string[];
  registry: () => Promise<readonly RegisteredTool[]>;
}): (tool: string) => Promise<boolean> {
  const patterns = input.unreviewedTools.map(namePattern);
  return async (tool) => {
    if (patterns.some((pattern) => pattern.test(tool))) return false;
    if (!builtInTools.has(tool)) return true;
    try {
      const registered = (await input.registry()).find((entry) => entry.id === tool);
      return registered?.options?.namespace !== undefined;
    } catch {
      return true;
    }
  };
}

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
 * The paths among `paths` that are, or are inside, a protected workspace path
 * or one of `denyWrite`, the absolute paths sandboxed commands may not write.
 * Relative paths resolve against the workspace. A symlink is followed as far as
 * the path exists, so a link elsewhere into `.opencode/` is caught too.
 */
export async function protectedTargets(input: {
  directory: string;
  paths: readonly string[];
  denyWrite: readonly string[];
}): Promise<string[]> {
  const roots = (
    await Promise.all(
      [
        ...protectedWorkspacePaths.map((path) => join(input.directory, path)),
        ...input.denyWrite,
      ].map(async (root) => [root, await realOrSelf(root)]),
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
