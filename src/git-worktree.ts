import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const gitFilePrefix = "gitdir: ";

/** Far above any path; keeps a planted link file from filling the memory. */
const maxLinkBytes = 64 * 1_024;

/** A linked worktree its repository names back. Every path is a real one. */
export type LinkedWorktree = {
  directory: string;
  /** Its own git directory, `<common>/worktrees/<name>`. */
  gitDirectory: string;
  /** The git directory it shares with its repository. */
  common: string;
};

/**
 * The real path of the git directory a linked worktree shares with its
 * repository, or `undefined` when `directory` is not the root of one.
 */
export async function worktreeCommonDirectory(directory: string): Promise<string | undefined> {
  return (await linkedWorktree(directory))?.common;
}

/**
 * The repository whose main checkout or linked worktree `directory` is the
 * root of, with every linked worktree that verifies, the workspace included.
 * An entry the repository lists but whose directory does not point back, or is
 * gone, is left out: sandboxed commands can write the list. Never throws.
 */
export async function repositoryOf(
  directory: string,
): Promise<{ common: string; worktrees: LinkedWorktree[] } | undefined> {
  const common = (await worktreeCommonDirectory(directory)) ?? (await mainGitDirectory(directory));
  if (common === undefined) return undefined;
  const listed = join(common, "worktrees");
  const names = await readdir(listed).catch(() => []);
  const worktrees = await Promise.all(
    names.toSorted().map(async (name) => {
      try {
        const gitFile = resolve(
          join(listed, name),
          await readLinkFile(join(listed, name, "gitdir")),
        );
        const worktree = await linkedWorktree(dirname(gitFile));
        return worktree?.common === common ? worktree : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return { common, worktrees: worktrees.filter((worktree) => worktree !== undefined) };
}

/** A main checkout's own `.git` directory; one that is a symlink counts as none. */
async function mainGitDirectory(directory: string): Promise<string | undefined> {
  try {
    const path = join(await realpath(directory), ".git");
    return (await lstat(path)).isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Any directory can ship a `.git` file naming someone else's repository, so the
 * repository must name the worktree back, from its own `worktrees` directory.
 * Git is not run: it would load the configuration of an unverified directory.
 * Never throws.
 */
async function linkedWorktree(directory: string): Promise<LinkedWorktree | undefined> {
  try {
    const root = await realpath(directory);
    const gitFile = join(root, ".git");
    const link = await readLinkFile(gitFile);
    if (!link.startsWith(gitFilePrefix)) return undefined;
    const gitDirectory = await realpath(resolve(root, link.slice(gitFilePrefix.length)));
    const common = await realpath(
      resolve(gitDirectory, await readLinkFile(join(gitDirectory, "commondir"))),
    );
    if (dirname(gitDirectory) !== join(common, "worktrees")) return undefined;
    const back = await realpath(
      resolve(gitDirectory, await readLinkFile(join(gitDirectory, "gitdir"))),
    );
    return back === gitFile ? { directory: root, gitDirectory, common } : undefined;
  } catch {
    return undefined;
  }
}

/** One path as git stores it. Throws for anything but a small regular file, so a FIFO cannot block. */
async function readLinkFile(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxLinkBytes) throw new Error(`${path} is not a link file.`);
  return (await readFile(path, "utf8")).replace(/[\r\n]+$/, "");
}
