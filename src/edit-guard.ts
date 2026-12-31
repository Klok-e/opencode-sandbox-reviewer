import { isAbsolute, join, resolve } from "node:path";

import {
  expandPath,
  protectedWorkspacePaths,
  realOrNearest,
  type SandboxPaths,
  within,
  writeAccess,
} from "./sandbox.js";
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
 * The paths among `paths` that sandboxed commands may not write although a
 * writable path covers them, or that are in one of `denyWrite`, wherever that
 * is. A path outside every writable one is left to OpenCode's own rules, unless
 * a symlink leads there: OpenCode judges the path as written.
 * Relative paths resolve against the workspace. Symlinks are followed, so a
 * link elsewhere into `.opencode/` is caught too.
 */
export async function protectedTargets(input: {
  directory: string;
  paths: readonly string[];
  sandbox: SandboxPaths;
  denyWrite: readonly string[];
}): Promise<string[]> {
  // The workspace's own are listed whatever exists yet, so none depends on the lookup.
  const denied = [
    ...protectedWorkspacePaths.map((path) => join(input.directory, path)),
    ...input.denyWrite,
  ];
  const deniedReal = await Promise.all(denied.map((path) => realOrNearest(path)));
  const hits = await Promise.all(
    input.paths.map(async (path) => {
      const target = resolve(input.directory, path);
      const real = await realOrNearest(target);
      const access = await writeAccess({ path: target, paths: input.sandbox });
      const hit =
        [...denied, ...input.sandbox.denyWrite, ...input.sandbox.missing].some((root) =>
          within({ path: target, root }),
        ) ||
        deniedReal.some((root) => within({ path: real, root })) ||
        access === "protected" ||
        (access === "outside" && real !== target);
      return hit ? [target] : [];
    }),
  );
  return [...new Set(hits.flat())];
}

/**
 * Whether a permission request is only for editing, or reaching into, paths
 * that sandboxed commands write without a review. OpenCode names those outside
 * the project by absolute path, a directory as `<path>/*`; any other form is
 * not judged here.
 */
export async function asksOnlyWritable(input: {
  action: string;
  resources: readonly string[];
  sandbox: () => Promise<SandboxPaths>;
}): Promise<boolean> {
  if (input.action !== "edit" && input.action !== "external_directory") return false;
  const targets = input.resources.map((resource) => resource.replace(/\/\*$/, ""));
  if (targets.length === 0 || targets.some((path) => !isAbsolute(path) || /[*?]/.test(path))) {
    return false;
  }
  const paths = await input.sandbox();
  const access = await Promise.all(targets.map((path) => writeAccess({ path, paths })));
  return access.every((value) => value === "writable");
}

/** The one of `hidden` a `read` or `grep` call would show, a search above it included. */
export async function hiddenTarget(input: {
  tool: string;
  input: unknown;
  directory: string;
  home: string;
  hidden: readonly string[];
}): Promise<string | undefined> {
  if ((input.tool !== "read" && input.tool !== "grep") || !isRecord(input.input)) return undefined;
  const { directory, home } = input;
  const args = input.input;
  const given = pathKeys.map((key) => args[key]).filter(nonEmpty);
  const targets = await Promise.all(
    (given.length === 0 ? [directory] : given).map((path) =>
      realOrNearest(expandPath({ path, home, directory })),
    ),
  );
  for (const file of input.hidden) {
    const real = await realOrNearest(file);
    const shown = (target: string) =>
      input.tool === "read" ? target === real : within({ path: real, root: target });
    if (targets.some(shown)) return file;
  }
  return undefined;
}
