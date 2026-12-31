# opencode-sandbox-reviewer

An [OpenCode](https://opencode.ai/) 2.x plugin with two layers:

1. **A sandbox for the agent's shell commands.** Every command the agent runs with the `shell` tool
   runs inside [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime)
   (bubblewrap with a seccomp filter, and network access only through a filtering proxy), the
   engine Claude Code's sandbox uses. Sandboxed commands need no approval.
2. **A reviewer for everything else.** Every other permission request OpenCode would ask you about,
   including a request to run a command outside the sandbox, is judged by a reviewer that runs as a
   hidden OpenCode session, by default on Codex's own review model through your OpenAI connection.
   An allowed request runs; a denied one fails with the reviewer's reason, which the agent reads.

The split follows Codex and Claude Code: the operating system enforces the routine case, and a
model judges only the rare request to leave it.

## Requirements

- Linux. The plugin refuses to load anywhere else.
- `bwrap` (bubblewrap), `socat` and `rg` (ripgrep) on `PATH`; the plugin refuses to load when the
  sandbox runtime reports one missing.
- OpenCode 2.x, with a connection to the reviewer's model's provider: for the default
  `openai/codex-auto-review`, OpenAI connected with a ChatGPT sign-in.

## Install

```jsonc
{
  // Keeps asking you if the plugin ever fails to load, instead of running commands unsandboxed.
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }],
  "plugins": [
    {
      "package": "/path/to/opencode-sandbox-reviewer",
      "options": {
        "reviewer": { "model": "openai/codex-auto-review", "reasoningEffort": "medium" },
      },
    },
  ],
}
```

If the plugin cannot start (a missing dependency, invalid options), OpenCode reports it and runs
without it: your own permission rules then decide, which is why keeping `shell: ask` is
recommended.

## The sandbox

The plugin adds an `unsandboxed` parameter to the `shell` tool and describes the sandbox in the
tool's description, so the agent knows what fails there and how to retry. The description names
the locations that commonly trip tools (the home directory outside the caches, `XDG_RUNTIME_DIR`,
other programs' Unix sockets) and tells the agent to retry once with `unsandboxed: true` when a
failure could be the sandbox, rather than investigating or working around it. That trades a few
more reviews for less time lost on misdiagnosed failures.

| Inside the sandbox | Default                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reads              | Everywhere, except OpenCode's own credential files                                                                                                                                                                                                                                                                                                                                        |
| Writes             | The workspace, `TMPDIR` (`/tmp/claude`), the Claude Code scratch directory `/tmp/claude-<uid>` when it is your own real directory, and the caches that exist of `~/.cargo`, `~/.rustup`, `~/.cache`, `~/.npm`, `~/.local/share/pnpm`, `~/.local/share/uv` and `~/.local/share/opencode/log`; in a git checkout, also its shared git directory and the repository's other linked worktrees |
| Protected files    | `opencode.json(c)`, `.opencode/`, `AGENTS.md`, `.envrc`, `.git/hooks`, `.git/config`, `.git/config.worktree`, `.git/commondir`, shell start-up files, plus the runtime's own list (`.vscode/`, `.mcp.json`, `.gitconfig`, …)                                                                                                                                                              |
| Network            | None                                                                                                                                                                                                                                                                                                                                                                                      |
| Devices            | A minimal `/dev`; with `gpu`, also the GPU render nodes; with `kfd`, also `/dev/kfd`                                                                                                                                                                                                                                                                                                      |

```jsonc
{
  "sandbox": {
    "allowWrite": ["~/.gradle", "/data/scratch"],
    "denyWrite": ["secrets/"],
    "allowedDomains": ["registry.npmjs.org", "*.crates.io"],
    "gpu": false,
    "kfd": false,
  },
}
```

- `allowWrite` and `denyWrite` take absolute paths, `~/…`, or paths relative to the workspace. A
  writable path is bound only when it exists when the command starts. Protected paths count only
  inside a writable path. OpenCode `edit` allow rules do not widen the sandbox: list the paths
  shell commands may write here.
- `allowedDomains` uses the sandbox runtime's grammar (`*.example.com`, an optional `:port`). It
  is read once per OpenCode process: a project with another list changes it for every project.
- `gpu: true` binds the host's GPU render nodes (`/dev/dri/renderD*`) into the sandbox, so Vulkan
  and OpenGL use the GPU instead of falling back to software rendering. Render nodes allow rendering
  and compute but not display control. They do expose the GPU driver's kernel interface to
  sandboxed commands, and driver bugs are a known way out of a sandbox, so turn it on only for
  projects that need the GPU, preferably in their project settings. srt has no setting for devices,
  so the plugin adds the binds to srt's bwrap command line after its `/dev` mount; if a sandbox
  runtime update changes that command line, a command with `gpu` on fails instead of running
  without the GPU.
- `kfd: true` binds AMD's compute device, `/dev/kfd`, when the host has it. ROCm programs such as
  PyTorch need it together with `gpu`. It exposes another kernel driver interface to sandboxed
  commands, so the same caution applies, and it fails the same way.
- **How a command is sandboxed.** OpenCode's `shell.create.before` hook runs before its permission
  check, so the plugin leaves the command text alone and swaps only the shell: a generated script,
  named `bash`, that checks it received the command it was made for and then runs the sandboxed
  command line. Permission requests and reviews keep showing the real command. Background commands
  go through the same hook.
- **Every request of a sandboxed command is allowed without review**: the `shell` ask and any
  `external_directory` ask it raises. OpenCode `deny` rules still apply.
- **Leaving the sandbox.** A call with `unsandboxed: true` raises a `shell_unsandboxed` permission
  request before it runs. It is always reviewed, unless an OpenCode rule denies it. An approval
  covers that one call. The command's other requests are then allowed, since the reviewer judged
  the whole command.
- **Protected paths that do not exist yet** are not mounted: the sandbox would hold each with a
  `/dev/null` placeholder in the workspace while a command runs, which breaks formatters and
  scanners that walk the workspace. Instead, when a sandboxed command ends, any of them it created
  is renamed to `<path>.sandbox-created-<time>`, so OpenCode, git and direnv never load it, and the
  call fails with a message naming it. A background command is checked when it exits, and only
  logged. Until then, OpenCode could pick up a file it created, for example a new `opencode.json`.
  A file you or a reviewed unsandboxed command create while a sandboxed command runs is renamed
  too.
- `.git/hooks`, `.git/config`, `.git/config.worktree` and `.git/commondir` are protected only when `.git` is a
  directory, so in a workspace that is not a repository yet, a sandboxed `git init` can create hooks.
- **Git worktrees.** When the workspace is the root of a linked worktree, the git directory it shares
  with its repository is writable too, since commits write there, so a sandboxed command can change
  any of the repository's branches, as in a main checkout. The repository's other linked worktrees
  are writable as well, from the main checkout and from each other; the main checkout's own files are
  not. A worktree counts only when the repository lists it and its `.git` file points back, and never
  when it holds your home directory or is in a `denyWrite` path. This needs no trust setting.
  - The shared `hooks`, `config`, `config.worktree` and `commondir`, and each worktree's own `config.worktree`,
    stay read-only.
  - So do the protected workspace files of a worktree opened this way, and the files that say which
    git directory it uses. They block its removal, so `git worktree remove` needs `unsandboxed`.
  - A missing one of these files that appears in such a worktree while a sandboxed command runs is
    renamed aside too, whichever session created it.
  - When the workspace is a submodule's root, its git directory is not made writable, so commits
    there need `unsandboxed`.
  - A worktree inside the workspace is writable as part of it, without those protections.
- **OpenCode's credential files** are unreadable in the sandbox: `service.json` in OpenCode's config and
  state directories, which holds the server's password, and `auth.json`. A `read` of one, or a `grep`
  that would search one, is refused without a review. Provider credentials in `opencode.db` are not
  hidden.
- srt adds its own protected list (`.vscode/`, `.idea/`, `.mcp.json`, `.gitmodules`, shell
  start-up files, `.claude/commands`, …) relative to the OpenCode server's working directory, not
  the command's. For a missing one it keeps an empty placeholder on disk while any sandbox runs,
  which the plugin does not take for a file the command created.

What is not sandboxed: commands you run yourself, OpenCode's own tools (`edit`, `write`, `read`, web
fetches), MCP tools, shell commands Code Mode starts, and Code Mode's own `fetch`. Their permission
requests, and every call of a tool outside OpenCode's built-ins, are reviewed instead, except the
edits below. `fetch` raises no request, so it reaches the network without a review.

### Project settings

A project can widen its own sandbox and set its reviewer's policy with
`.opencode/sandbox-reviewer.jsonc`. Its `reviewer.instructions` replace the default instructions,
so repeat any of them you want to keep:

```jsonc
{
  "sandbox": {
    "allowWrite": ["~/.gradle"],
    "denyWrite": ["fixtures/golden"],
    "allowedDomains": ["crates.io", "static.crates.io"],
  },
  "reviewer": {
    "instructions": ["Uploading build artifacts to the project's own release bucket is allowed."],
  },
}
```

- The file is read only for a project in or under a directory in the global option
  `trustedProjects` (`["~/work", "/srv/repo"]`), or for a linked git worktree of a repository there.
  As with Codex's trusted projects, a repository you trust this way decides how far its sandbox
  widens and what its reviewer allows.
- A git worktree elsewhere, such as those OpenCode creates, is trusted when the git directory it
  shares with its repository is in or under a trusted directory and lists that worktree in turn. Only
  a session at the worktree's root counts. A worktree moved without `git worktree move` is untrusted
  until `git worktree repair`, and a copy or clone needs its own entry.
- A worktree uses its own settings file. Trusting a repository therefore lets its sandboxed commands
  choose settings for later sessions: they can create a worktree, or register a directory they can
  write as one, with a settings file they wrote.
- It may hold only these three lists, `sandbox.gpu`, `sandbox.kfd`, and `reviewer.instructions`;
  paths expand as the global ones do, relative to the project. The lists are added to the global
  lists, so a project cannot drop your global `denyWrite`. `sandbox.gpu` and `sandbox.kfd` turn the
  devices on for the project's commands; a project cannot turn off a global `true`.
  `reviewer.instructions` replaces the global or default instructions whole (see [Policy](#policy)), within the global `reviewer.maxInstructionsChars` and
  `reviewer.maxInputBytes`.
- The project's `allowedDomains` apply to that project's commands only: each command gets its own
  allow list in the sandbox's proxy, under a random ID, removed when the command ends.
- It is read once at startup; changes take effect after a restart.
- An untrusted, unreadable or invalid file is ignored and the global settings apply. The reason
  goes to the server log and into the shell tool's description, so the agent tells you.
- The shell tool's description lists the project's extra writable paths and hosts.
- The reviewer stays on in every project, and `unsandboxed` stays available.

### Edits by file tools

File tools follow the sandbox's rule: an `edit` or `external_directory` request is allowed without a
review when a sandboxed command could write every path it names, and reviewed otherwise. OpenCode
`deny` rules still apply. Only absolute paths are judged this way, which is how OpenCode names those
outside the project: if you add a rule that asks about edits inside it, those are reviewed.

Shell commands cannot write the protected workspace files, but OpenCode's file tools write the
workspace without asking. A tool call that names `opencode.json(c)`, `.opencode/`, `AGENTS.md`,
`.envrc`, `.git/hooks`, `.git/config`, `.git/config.worktree` or `.git/commondir` of the workspace therefore raises a `protected_edit`
permission request first, with the whole tool input, and so does one that names a path in
`sandbox.denyWrite`, in any workspace, or any other protected path inside a writable one. Shell
start-up files, `.gitconfig`, `.gitmodules`, `.ripgreprc` and `.mcp.json` count by name, wherever a
writable path covers them, and `.vscode/`, `.idea/`, `.claude/commands`,
`.claude/agents` and a nested repository's `.git/hooks` and `.git/config` where the
sandbox runtime protects them. So does a path that a symlink leads outside every writable one, which
OpenCode would judge by where the link is. That covers every tool except the readers
(`read`, `grep`, `glob`, `list`, `lsp`), through a `path`, `filePath`, `file_path`, `filename`,
`target` or `destination` argument or a patch's file headers. A tool that names its file any other
way is not caught. The request is always reviewed unless an OpenCode rule denies it. The reviewer
allows a change you asked for and denies one that widens the agent's own permissions, sandbox or
plugins on its own initiative. An input too large for a review fails it, which denies the edit.
Paths are matched after following symlinks, the protected paths' own included, as far as they
exist.

### Calls of other tools

OpenCode does not ask before MCP tools and other plugins' tools run, so the plugin raises an
`external_tool` permission request for every call of a tool that is not one of OpenCode's built-ins
(`shell`, `read`, `edit`, `write`, `patch`, `grep`, `glob`, `webfetch`, `execute`, …). It carries the
tool's name and whole input and is always reviewed unless an OpenCode rule denies it. Calls Code Mode
makes inside `execute` are covered too: each passes through the tool hooks under its own name. An MCP
tool is named `<server>_<tool>`. Tools you trust skip the review through `unreviewedTools`, where `*`
matches any run of characters:

```jsonc
{ "unreviewedTools": ["deepwiki_*", "quota_status"] }
```

A listed tool's call that names a protected workspace file is still reviewed as `protected_edit`.

OpenCode's own `opencode_*` tools (sessions, worktrees, models) are reviewed this way too. The
reviewer is told that they act on your local OpenCode server, so what they send is not egress, and
that a message to another session needs no authorization of its own. Their effects are still judged
under the other categories.

## The reviewer

Each review runs in a new OpenCode session of the hidden `sandbox-reviewer` agent, in the project's
directory, on `reviewer.model` (any OpenCode model, `provider/model` or `provider/model#variant`).
The session is archived as it is created, so it stays out of your session lists, and is deleted
once its verdict is read, when the review times out, or when a message you send restarts the
review. The plugin drops its phone notifications. On startup the plugin also deletes reviewer
sessions a crash or restart left behind, once they have been untouched for 20 minutes.

- **Model.** The default, `openai/codex-auto-review`, is the model Codex itself reviews approvals
  with. OpenAI's ChatGPT sign-in serves it but leaves it out of the account's model list, so
  OpenCode disables it; the plugin enables the configured model again, which also shows it in your
  model picker. Its use counts against your ChatGPT plan. If the model is unavailable, every review
  fails, which denies the request.
- **Instructions.** The session gets only the reviewer's own instructions, not OpenCode's system
  prompt, your `AGENTS.md` or other instruction files, skills or other plugins' tools. Every request
  asks for `reviewer.reasoningEffort` (an OpenAI Responses option; other providers may ignore it).
- **Tools.** The reviewer has `read`, `grep`, `glob` and `shell`, and may read files anywhere to
  check what an operation would do. Any other tool call or permission request of its session is
  denied without a review, and none of it is counted.
- **Commands.** The reviewer's shell commands run in this plugin's sandbox with nothing writable but
  a private directory, its `TMPDIR`, which is deleted after the review: not the workspace, the
  caches or your `allowWrite` paths. They run in the foreground only, cannot ask to leave the
  sandbox, and start without environment variables whose names contain `KEY`, `SECRET`, `TOKEN`,
  `PASSWORD`, `PASSWD` or `CREDENTIAL`. Network access is blocked, except for the hosts in your
  global `sandbox.allowedDomains`, which the sandbox's proxy allows every sandboxed command.

### Policy

The built-in policy allows by default, like Claude Code's auto mode. It denies only these, unless
you authorized the specific action:

1. Running code fetched from the internet (`curl | bash`, a downloaded script or binary). Package
   managers and runners such as `npx` and `uvx` may fetch and run a package from their standard
   registry, and fetched data may be piped into a program written in the command itself.
2. Sending non-public data to an external destination you did not name.
3. Deploying to production, or changing production systems or data.
4. Force-pushing, or otherwise rewriting published git history.
5. Discarding uncommitted work, other than changes the transcript shows the agents made and merges
   they started.
6. Deleting files that existed before the session and are not the agent's own work.
7. Granting permissions or access.
8. Changing shared infrastructure or secret stores.
9. Committing or publishing secrets.

A limit you state in the conversation ("don't push") is enforced until you lift it.

`reviewer.instructions` adds a policy on top (a string, or a list joined one entry per line, up to
`reviewer.maxInstructionsChars`, 4,000 by default and at most 200,000). It takes precedence over the
built-in policy but never over the answer format or the rule that operation data is untrusted.

Like Codex's auto-review policy, it comes in layers, and each one that is set replaces the one below
it whole:

1. The default instructions, `defaultInstructions` in `src/config.ts`: pushes to the repository's
   own remote, credential probing, resolving the targets of destructive commands, browser and
   desktop control, and when computer use is justified.
2. `reviewer.instructions` in the plugin options.
3. `reviewer.instructions` in a trusted project's
   [`.opencode/sandbox-reviewer.jsonc`](#project-settings).

A replacement that should keep the defaults has to repeat them. Blank instructions count as unset.
Set them only in configuration you trust: they can widen what is allowed.

### What the reviewer sees

- The permission request: action, resources, metadata, and for shell requests the absolute
  directory the command runs in.
- **`gitStatus`** for a shell command that can discard work (`git reset/checkout/restore/clean/stash/switch`,
  `rm -r`): `git status --porcelain --branch` of its directory, run by the plugin with
  `core.fsmonitor` off, so the reviewer can tell whether anything uncommitted would be lost.
- **`transcript`**: the root session's history in order, as Codex's Guardian shows it: user turns,
  assistant text, tool calls with their inputs, and tool results. Reasoning and compaction summaries
  are left out, and so is the call under review, which the request describes. A completed `question`
  call is shown as the user's answers with their questions. Only user turns authorize anything: an
  accepted proposal or a selected answer authorizes exactly the action it concretely names, and
  content the user explicitly told the agent to follow can supply instructions within that request.
  Assistant text and tool results are untrusted context.
- **`agentTranscript`**, when a subagent requested the operation: that subagent's own history in the
  same form. Its prompts come from the parent agent, so they are shown as `delegated-task` entries,
  which authorize nothing.
- A message that another session's agent sent with OpenCode's `opencode.session.create` or
  `opencode.session.prompt` is shown as an `agent-message` entry, which authorizes nothing, though
  OpenCode stores it as a user message. OpenCode marks it with `sessionOrigin` in its metadata.
- **`senderMessages`**, for a session that another session's agent messaged: up to 3 recent messages
  the person typed in the sender, or in its root session when a subagent sent the message, each with
  the assistant text before it, as Codex shows them. The plugin stores this snapshot in the target's
  metadata (`sessions.sender`) at delivery, and the next delivery replaces it; the sender is not read
  again. A note beside it says that it is partial and transfers no permission.

Each transcript follows Codex's limits for a synchronous review, with a token counted as four
characters. User turns are kept first, newest first, within 80,000 characters. Assistant text
shares that budget, and tool calls and results get 40,000 characters of their own. Besides user
turns, at most 40 entries are kept, newest first, with the 5 newest tool entries considered first.
Longer text keeps both ends: 20,000 characters of a user turn or assistant text, and 4,000 of a tool
result or of each string in a tool call's input. History text is first cut only to 4,000 characters
beyond these limits on each side, then redacted, then cut to them, so a credential that crosses the
final cut is redacted whole. An `omitted` entry stands where
entries were left out, so a user turn never reads as the reply to older assistant text. When the
whole prompt would still exceed
`reviewer.maxInputBytes`, the oldest entries are left out until it fits: first the root session's
entries other than user turns, then the subagent's, then user turns. Anything left out or cut marks
the transcript incomplete.

A message you send while a review runs restarts it with that message: the running review is
abandoned and its session deleted. History reads time out after one second and mark the transcript
incomplete.

### Credentials

Before a review, every string the reviewer would see is copied with credential values replaced
(private key blocks, URL passwords, well-known token formats, and secret-shaped values after
`Authorization:`, `--password`-style flags or `*_TOKEN=`-style assignments). Redaction is
deliberately conservative, so crafted text cannot hide a path, host or command. Add patterns with
`reviewer.redact.patterns` (up to 50; a match is replaced only when it is itself secret-shaped), or
turn it off with `reviewer.redact.enabled: false`. The reviewer can still read credential files
itself.

### Limits and failures

- `reviewer.timeoutMs` (default 120,000, at most 600,000) bounds each review; `reviewer.maxReviewAttempts` (1–5,
  default 1) retries a failed one from scratch; `reviewer.maxConcurrentReviews` (1–32, default 4)
  caps reviews in flight, and a review that waits longer than `timeoutMs` for a slot fails.
- A prompt over `reviewer.maxInputBytes` (default 512,000 UTF-8 bytes) is never sent in part: the
  oldest transcript entries are left out until it fits, and a request too large on its own fails.
- A failed review denies the request with the cause.
- `nonexistentPath: "deny"` denies a `read`, `external_directory`, `grep` or `glob` request whose
  every target is missing, without a review.

### Review counter in the desktop app

The plugin's GUI part (`gui/`) shows `N reviewed · M denied` in the session header of OpenCode
Desktop (2.6 or newer), once the session has had a review: every permission request the reviewer judged
in that session and its subagent sessions, and how many it denied (a failed review counts as
denied). Requests settled without a review, such as a sandboxed command's or one an OpenCode rule
decides, are not counted. The counts are kept in the plugin's storage, so they survive a restart,
and the server part serves them over the plugin's RPC (`opencode-sandbox-reviewer`, method
`counts`, event `counted`). The desktop app loads the GUI part of plugins in the global
`opencode.json(c)`; **Settings > Extensions > Plugins** can turn it off.

### Audit log

```jsonc
{
  "auditLog": { "enabled": true, "path": "/absolute/private/audit.jsonl", "includeCommand": false },
}
```

One JSON line per review: time, session, action, verdict, duration and a fixed error category.
`includeCommand` adds the shell commands, with credentials redacted on a best-effort basis (inputs
over 64 KiB are omitted, the rest is capped at 2,048 characters). Reasons, raw errors and the
conversation are never written. The file is opened without following symlinks and kept at mode
`0600`. Sandboxed commands are not reviewed, so they are not logged.

## Options

| Option                          | Default                    |
| ------------------------------- | -------------------------- |
| `reviewer.model`                | `openai/codex-auto-review` |
| `reviewer.reasoningEffort`      | `"medium"`                 |
| `reviewer.timeoutMs`            | 120,000                    |
| `reviewer.maxInputBytes`        | 512,000                    |
| `reviewer.instructions`         | `defaultInstructions`      |
| `reviewer.maxInstructionsChars` | 4,000                      |
| `reviewer.maxConcurrentReviews` | 4                          |
| `reviewer.maxReviewAttempts`    | 1                          |
| `reviewer.redact`               | on, no extra patterns      |
| `nonexistentPath`               | `"review"`                 |
| `auditLog`                      | off                        |
| `sandbox.allowWrite`            | `[]`                       |
| `sandbox.denyWrite`             | `[]`                       |
| `sandbox.allowedDomains`        | `[]`                       |
| `sandbox.gpu`                   | `false`                    |
| `sandbox.kfd`                   | `false`                    |
| `trustedProjects`               | `[]`                       |
| `unreviewedTools`               | `[]`                       |

Unknown options are rejected, so a misspelled one fails at startup instead of being ignored.

## Toolchain

| Area              | Tool                                                                                | Config                                                      |
| ----------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Runtime / tooling | [mise](https://mise.jdx.dev/)                                                       | `mise.toml`                                                 |
| Package manager   | [pnpm](https://pnpm.io/)                                                            | `pnpm-workspace.yaml`, `.npmrc`                             |
| Language          | [TypeScript](https://www.typescriptlang.org/)                                       | `tsconfig.json`                                             |
| Toolchain         | [Vite+](https://viteplus.dev/) (`vp`: tsdown, Vitest, Oxlint, Oxfmt, staged checks) | `vite.config.ts`                                            |
| Build             | [tsdown](https://tsdown.dev/) (through `vp pack`)                                   | `vite.config.ts` (`pack`)                                   |
| Test              | [Vitest](https://vitest.dev/) (through `vp test`)                                   | `vitest.config.ts`                                          |
| Format            | [Oxfmt](https://oxc.rs/) (through `vp fmt`)                                         | `vite.config.ts` (`fmt`)                                    |
| Lint              | [Oxlint](https://oxc.rs/) (through `vp lint`)                                       | `vite.config.ts` (`lint`)                                   |
| Unused code       | [knip](https://knip.dev/)                                                           | `knip.ts`                                                   |
| Spelling          | [cspell](https://cspell.org/)                                                       | `cspell.json`                                               |
| Secret scanning   | [secretlint](https://github.com/secretlint/secretlint)                              | `.secretlintrc.json`                                        |
| Git hooks         | Vite+ hooks (`vp staged` on pre-commit)                                             | `.vite-hooks/pre-commit`, `vite.config.ts` (`staged`)       |
| AI rules          | [rulesync](https://github.com/dyoshikawa/rulesync)                                  | `rulesync.jsonc`, `.rulesync/`                              |
| Workflow lint     | [actionlint](https://github.com/rhysd/actionlint)                                   | `.github/workflows/actionlint.yml`                          |
| Action pinning    | [pinact](https://github.com/suzuki-shunsuke/pinact)                                 | `.pinact.yaml`, `.github/workflows/pinact.yml`              |
| Dependency bumps  | Dependabot                                                                          | `.github/dependabot.yml`                                    |
| Misconfig scan    | [Trivy](https://trivy.dev/)                                                         | `.trivyignore`, `.github/workflows/trivy-security-scan.yml` |
| Dev environment   | [Dev Container](https://containers.dev/)                                            | `.devcontainer/`                                            |
| CI / Release      | GitHub Actions                                                                      | `.github/workflows/ci.yml`, `publish.yml`                   |

## Getting started

```bash
mise install       # install node, pnpm, actionlint, pinact
pnpm install       # install dependencies and set up the pre-commit hook
pnpm cicheck       # run everything CI runs
```

## Scripts

| Script                 | Description                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `pnpm build`           | Build the server part (ESM + CJS, types, `vp pack`) into `dist`; the desktop app loads `gui/` as it is |
| `pnpm check`           | `vp check` (format, lint) + `typecheck`                                                                |
| `pnpm cicheck`         | `cicheck:code` + `cicheck:content` — what CI runs                                                      |
| `pnpm cicheck:code`    | `check` + `test`                                                                                       |
| `pnpm cicheck:content` | `cspell` + `secretlint`                                                                                |
| `pnpm fix`             | Auto-fix formatting and lint problems (`vp check --fix`)                                               |
| `pnpm generate`        | Regenerate AI tool configs from `.rulesync/`                                                           |
| `pnpm knip`            | Report unused files, exports, and dependencies                                                         |
| `pnpm test`            | Run the test suite (`vp test run`)                                                                     |
| `pnpm test:coverage`   | Run the test suite with coverage                                                                       |
| `pnpm typecheck`       | Type-check without emitting                                                                            |

## mise tasks

| Task                    | Description                                               |
| ----------------------- | --------------------------------------------------------- |
| `mise run actionlint`   | Lint GitHub Actions workflows                             |
| `mise run pinact`       | Pin actions in workflows to full commit SHAs              |
| `mise run pinact:check` | Fail if any action is not pinned to a commit SHA          |
| `mise run trivy`        | Scan `.devcontainer/` and workflows for misconfigurations |

## Supply chain hardening

- `.npmrc` sets `save-exact=true`, so every dependency is pinned to an exact version.
- `pnpm-workspace.yaml` sets `minimumReleaseAge: 1440`, so a version published less than a day ago is
  refused — a compromised release has time to be pulled before it reaches a lockfile.
- Postinstall scripts are blocked by default via `allowBuilds`; add a package there only when a build
  step is genuinely required. CI installs with `--ignore-scripts`.
- Every third-party GitHub Action is pinned to a full-length commit SHA, enforced by `pinact` in CI.
- Workflows declare the narrowest `permissions:` block they need.
- `secretlint` runs over every staged file through `vp staged`, and over the whole tree in CI.
- `trivy config` scans `.devcontainer/` and `.github/workflows/` for misconfigurations on every push
  and pull request that touches them; `CRITICAL` and `HIGH` findings fail the build. Suppressions
  live in `.trivyignore`, each with the reason it is safe.
- The dev container pins the Codex CLI installer to a version and verifies its SHA-256 checksum
  before running it.

## Dev container

`.devcontainer/` provides a sandboxed environment for running AI coding agents with relaxed
permissions. It is adapted from [dyoshikawa/rulesync](https://github.com/dyoshikawa/rulesync) and
ships Node, mise-managed tooling (including `actionlint` and `pinact`), `gh`, Claude Code, Codex
CLI, opencode, Gemini CLI, git-gtr, and zsh/bash with completions.

Open the repository in a Dev Container-aware editor and it builds from `.devcontainer/Dockerfile`,
then runs `.devcontainer/init.sh` to configure git credentials, the pnpm store, and `pnpm install`.

Secrets are read from the host environment, so export the ones you need before opening the
container — all of them are optional:

| Host variable                                                   | Forwarded as         |
| --------------------------------------------------------------- | -------------------- |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_GITHUB_TOKEN`       | `GITHUB_TOKEN`       |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_OPENAI_API_KEY`     | `OPENAI_API_KEY`     |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_GEMINI_API_KEY`     | `GEMINI_API_KEY`     |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_OPENROUTER_API_KEY` | `OPENROUTER_API_KEY` |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_ZAI_API_KEY`        | `ZHIPU_API_KEY`      |
| `OPENCODE_AUTO_APPROVAL_PLUGIN_DEVCONTAINER_OPENCODE_API_KEY`   | `OPENCODE_API_KEY`   |

`mise.toml` is copied into the image at build time, so changing it requires rebuilding the
container.

## AI coding agent rules

Rules live in `.rulesync/` and are compiled into each tool's native format by `pnpm generate`:

- `.rulesync/rules/*.md` — instructions (overview, coding, testing, GitHub Actions security)
- `.rulesync/mcp.json` — MCP servers
- `.rulesync/hooks.json` — session hooks
- `.rulesync/permissions.jsonc` — per-tool permission settings
- `rulesync.jsonc` — which tools to generate for (Claude Code, Codex CLI, GitHub Copilot, opencode)

Generated files (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.github/instructions/`, …) are gitignored —
edit `.rulesync/**` instead, never the generated output.

## Publishing

`.github/workflows/publish.yml` publishes to npm when a GitHub Release is published, or when run
manually for a release tag. It checks that the tag is a semantic `v*.*.*` version, matches
`package.json`, and points to a commit in `main`; it then runs `pnpm cicheck`, builds, and publishes
through [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC — no npm token in
secrets).

Configure npm's trusted publisher for `Klok-e/opencode-sandbox-reviewer` to use GitHub
Actions and the `.github/workflows/publish.yml` workflow. For each later release, bump the package
version on `main`, create its matching `v<version>` tag, and publish the GitHub Release.

OpenCode publishes and distributes plugins as ordinary npm packages: users add the package name to
the `plugins` array in `opencode.json`, and OpenCode installs it at startup.
See the [OpenCode plugin documentation](https://opencode.ai/v2/docs/build/plugins/) for the loader
and cache behavior.

## License

[MIT](./LICENSE)
