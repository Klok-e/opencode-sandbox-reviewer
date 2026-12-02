import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const gitFilePrefix = "gitdir: ";

/** Far above any path; keeps a planted link file from filling the memory. */
const maxLinkBytes = 64 * 1_024;

/**
 * The real path of the git directory a linked worktree shares with its
 * repository, or `undefined` when `directory` is not the root of one. Any
 * directory can ship a `.git` file naming someone else's repository, so the
 * repository must name the worktree back, from its own `worktrees` directory.
 * Git is not run: it would load the configuration of an unverified directory.
 * Never throws.
 */
export async function worktreeCommonDirectory(directory: string): Promise<string | undefined> {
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
    return back === gitFile ? common : undefined;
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
