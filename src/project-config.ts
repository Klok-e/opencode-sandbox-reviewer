import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import * as z from "zod/mini";

import {
  instructionsSchema,
  joinInstructions,
  type PluginConfiguration,
  sandboxSettings,
  sandboxSettingsSchema,
} from "./config.js";
import { worktreeCommonDirectory } from "./git-worktree.js";
import { expandPath, within } from "./sandbox.js";

/** The project's own sandbox and reviewer settings, relative to the project directory. */
export const projectConfigPath = join(".opencode", "sandbox-reviewer.jsonc");

const projectConfigurationSchema = z.strictObject({
  sandbox: z.optional(sandboxSettingsSchema),
  reviewer: z.optional(z.strictObject({ instructions: z.optional(instructionsSchema) })),
});

export type ProjectConfiguration = {
  /** What the project adds to the global sandbox settings, paths absolute. */
  sandbox: PluginConfiguration["sandbox"];
  /** The project's review policy, replacing the configured or default one. */
  instructions?: string;
  /** Why a project file present was not used, for the user. */
  warning?: string;
};

const empty = sandboxSettings(undefined);

/**
 * The project's `.opencode/sandbox-reviewer.jsonc`, read only when the project
 * is in or under one of `trustedProjects`, or is the root of a linked git
 * worktree whose shared git directory is. An untrusted, unreadable or invalid
 * file adds nothing and says why in `warning`. Never throws.
 */
export async function loadProjectConfiguration(input: {
  directory: string;
  home: string;
  trustedProjects: readonly string[];
  /** Rejects network entries the sandbox would refuse, with the reason. */
  checkDomains?: (domains: string[]) => void;
  /** The limits the plugin options set for `reviewer.instructions`. */
  limits: { maxInstructionsChars: number; maxInputBytes: number };
}): Promise<ProjectConfiguration> {
  const file = join(input.directory, projectConfigPath);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sandbox: empty };
    return { sandbox: empty, warning: `${file} was ignored: it could not be read.` };
  }
  // Compared as real paths, so a link inside a trusted folder to a repository
  // elsewhere does not make that repository trusted.
  const project = await realOrSelf(input.directory);
  const roots = await Promise.all(
    input.trustedProjects.map((root) =>
      realOrSelf(expandPath({ path: root, home: input.home, directory: input.directory })),
    ),
  );
  const common = await worktreeCommonDirectory(project);
  const candidates = common === undefined ? [project] : [project, common];
  if (!candidates.some((path) => roots.some((root) => within({ path, root })))) {
    return {
      sandbox: empty,
      warning: `${file} was ignored because ${input.directory} is not in the plugin's trustedProjects option.`,
    };
  }
  const invalid = (detail: string) => ({
    sandbox: empty,
    warning: `${file} was ignored because it is invalid: ${detail}`,
  });
  let value: unknown;
  try {
    value = JSON.parse(stripJsonc(text));
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  const result = z.safeParse(projectConfigurationSchema, value);
  if (!result.success) return invalid(result.error.message.replaceAll(/\s+/g, " "));
  const expand = (path: string) =>
    expandPath({ path, home: input.home, directory: input.directory });
  const settings = sandboxSettings(result.data.sandbox);
  const sandbox = {
    allowWrite: settings.allowWrite.map(expand),
    denyWrite: settings.denyWrite.map(expand),
    allowedDomains: settings.allowedDomains,
    gpu: settings.gpu,
    kfd: settings.kfd,
  };
  let instructions: string | undefined;
  try {
    input.checkDomains?.(sandbox.allowedDomains);
    instructions = joinInstructions({
      input: result.data.reviewer?.instructions,
      maxChars: input.limits.maxInstructionsChars,
      maxInputBytes: input.limits.maxInputBytes,
    });
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  return { sandbox, ...(instructions === undefined ? {} : { instructions }) };
}

async function realOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * JSON with `//` and `/* *\/` comments and trailing commas, as plain JSON.
 * Throws for an unterminated comment or string.
 */
export function stripJsonc(text: string): string {
  let output = "";
  /** A comma kept back until the next token shows whether it trails. */
  let comma = false;
  let index = 0;
  const emit = (token: string) => {
    if (comma && token !== "}" && token !== "]") output += ",";
    comma = false;
    output += token;
  };
  while (index < text.length) {
    const character = text[index] ?? "";
    if (character === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) throw new SyntaxError("Unterminated string.");
      emit(text.slice(index, end + 1));
      index = end + 1;
    } else if (text.startsWith("//", index)) {
      while (index < text.length && text[index] !== "\n") index += 1;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) throw new SyntaxError("Unterminated comment.");
      index = end + 2;
    } else if (/\s/.test(character)) {
      output += character;
      index += 1;
    } else if (character === ",") {
      // Only a comma after a value can trail; any other stays and fails the parse.
      if (comma || /[[{]\s*$/.test(output) || output.trim() === "") output += ",";
      else comma = true;
      index += 1;
    } else {
      emit(character);
      index += 1;
    }
  }
  if (comma) output += ",";
  return output;
}
