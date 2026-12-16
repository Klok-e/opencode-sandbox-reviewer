import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";

import type { CodexOptions, ThreadOptions, TurnOptions } from "@openai/codex-sdk";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import {
  CodexReviewer,
  type CreateCodex,
  loadCodex,
  parseMcpServerList,
  reviewPrompt,
  type RunCodexCli,
} from "./codex-reviewer.js";
import { parsePluginConfiguration } from "./config.js";
import { OversizeError, type ReviewRequest } from "./reviewer.js";
import { testProjectDirectory as testDirectory } from "./test-directory.js";

const request: ReviewRequest = {
  sessionID: "main-session",
  action: "bash",
  resource: { command: "pnpm test" },
  userIntent: "run the tests",
};

function configuration(reviewer: Record<string, unknown> = {}) {
  return parsePluginConfiguration({ options: { reviewer } });
}

const codexBinary = "/opt/codex/bin/codex";
const findCodexBinary = async () => codexBinary;
const noMcpServers: RunCodexCli = async () => "[]";

/** A Codex CLI whose `mcp list --json` answers `stdout`, recording each run. */
function fakeCli(stdout: string): RunCodexCli & { runs: Parameters<RunCodexCli>[0][] } {
  const runs: Parameters<RunCodexCli>[0][] = [];
  const run: RunCodexCli = async (input) => {
    runs.push(input);
    return stdout;
  };
  return Object.assign(run, { runs });
}

type Calls = {
  codex: CodexOptions[];
  threads: ThreadOptions[];
  runs: { input: string; options: TurnOptions }[];
};

/** A Codex that answers with the prompt's review check echoed, as a model that read it all would. */
function fakeCodex(
  input: { verdict?: string; run?: (options: TurnOptions) => Promise<never> } = {},
): CreateCodex & Calls {
  const calls: Calls = { codex: [], threads: [], runs: [] };
  const create: CreateCodex = (options) => {
    calls.codex.push(options);
    return {
      startThread: (threadOptions) => {
        calls.threads.push(threadOptions);
        return {
          run: async (text, runOptions) => {
            calls.runs.push({ input: text, options: runOptions });
            if (input.run) return input.run(runOptions);
            const check = /Review check: "([\da-f-]+)"/.exec(text)?.[1];
            return {
              finalResponse: `{"verdict":"${input.verdict ?? "allow"}","reason":"tests only","check":"${check}"}`,
            };
          },
        };
      },
    };
  };
  return Object.assign(create, calls);
}

describe("CodexReviewer", () => {
  it("reviews in a read-only Codex thread that never asks for approval", async () => {
    const codex = fakeCodex();
    // A real, symlink-free directory, so the expected overrides do not depend
    // on what exists on the machine running the test.
    const project = testDirectory();
    onTestFinished(() => rmSync(project, { recursive: true, force: true }));
    const ancestors: string[] = [];
    for (let current = project; ; current = dirname(current)) {
      ancestors.push(current);
      if (dirname(current) === current) break;
    }
    expect(ancestors[0]).toBe(project);
    expect(ancestors.at(-1)).toBe(parse(project).root);
    const cli = fakeCli('[{"name":"rider","enabled":true},{"name":"node_repl","enabled":true}]');
    const reviewer = new CodexReviewer({
      configuration: configuration({ model: "gpt-5.6-codex" }),
      directory: project,
      loadCodex: async () => codex,
      findCodexBinary,
      runCodexCli: cli,
    });

    await expect(reviewer.review(request)).resolves.toEqual({
      verdict: "allow",
      reason: "tests only",
    });

    // The project's .codex/config.toml (and its MCP servers) must not load.
    const untrusted = `projects={ ${ancestors
      .map((path) => `${JSON.stringify(path)} = { trust_level = "untrusted" }`)
      .join(", ")} }`;
    // Nor may the user's own plugins, hooks, memories or notify command.
    const extensions = [
      "features.plugins=false",
      "features.apps=false",
      "features.hooks=false",
      "features.memories=false",
      "notify=[]",
    ];
    // The servers are listed by the thread's binary, in the thread's directory
    // and with the thread's overrides, so both see the same config layers.
    expect(cli.runs).toEqual([
      {
        binary: codexBinary,
        args: [...[untrusted, ...extensions].flatMap((o) => ["-c", o]), "mcp", "list", "--json"],
        cwd: project,
      },
    ]);
    expect(codex.codex).toEqual([
      {
        codexPathOverride: codexBinary,
        config: {
          developer_instructions: expect.stringContaining("never modify files"),
        },
        configOverrides: [
          untrusted,
          ...extensions,
          "mcp_servers.rider.enabled=false",
          "mcp_servers.node_repl.enabled=false",
        ],
      },
    ]);
    expect(codex.threads).toEqual([
      {
        model: "gpt-5.6-codex",
        workingDirectory: project,
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        approvalPolicy: "never",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
      },
    ]);
    // No approval request may lift the read-only sandbox.
    expect(codex.codex[0]?.config).not.toHaveProperty("approvals_reviewer");
    expect(codex.runs[0]?.input).toContain('"command":"pnpm test"');
  });

  it("quotes every untrusted directory, dots included, and covers the resolved path", async () => {
    const root = testDirectory();
    try {
      const real = join(root, "real.repo\x7f");
      mkdirSync(real);
      const link = join(root, "link");
      symlinkSync(real, link);
      const codex = fakeCodex();
      const reviewer = new CodexReviewer({
        configuration: configuration(),
        directory: link,
        loadCodex: async () => codex,
        findCodexBinary,
        runCodexCli: noMcpServers,
      });

      await reviewer.review(request);

      const override = codex.codex[0]?.configOverrides?.[0] ?? "";
      expect(override).toMatch(/^projects=\{ .* \}$/);
      for (const path of [link, real, root, "/"]) {
        const key = JSON.stringify(path).replace("\x7f", "\\u007F");
        expect(override).toContain(`${key} = { trust_level = "untrusted" }`);
      }
      // TOML does not allow a raw DEL in a basic string.
      expect(override).not.toContain("\x7f");
      expect(codex.threads[0]?.workingDirectory).toBe(link);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves the model to Codex when none is configured", async () => {
    const codex = fakeCodex({ verdict: "deny" });
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async () => codex,
    });

    await expect(reviewer.review(request)).resolves.toMatchObject({ verdict: "deny" });
    expect(codex.threads[0]).not.toHaveProperty("model");
  });

  it("fails a turn that Codex failed", async () => {
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async () =>
        fakeCodex({ run: async () => Promise.reject(new Error("turn failed")) }),
    });

    await expect(reviewer.review(request)).rejects.toThrow("turn failed");
  });

  it("does not abort the turn's signal after the turn ends", async () => {
    let signal: AbortSignal | undefined;
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async () =>
        fakeCodex({
          run: async (options) => {
            signal = options.signal;
            throw new Error("turn failed");
          },
        }),
    });

    await expect(reviewer.review(request)).rejects.toThrow("turn failed");
    expect(signal?.aborted).toBe(false);
  });

  it("aborts the turn when the review times out", async () => {
    let signal: AbortSignal | undefined;
    const reviewer = new CodexReviewer({
      configuration: configuration({ timeoutMs: 20 }),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async () =>
        fakeCodex({
          run: (options) => {
            signal = options.signal;
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          },
        }),
    });

    await expect(reviewer.review(request)).rejects.toThrow("Reviewer timed out.");
    expect(signal?.aborted).toBe(true);
  });

  it("rejects an oversized operation before a Codex turn starts", async () => {
    const codex = fakeCodex();
    const reviewer = new CodexReviewer({
      configuration: configuration({ maxInputBytes: 1_000 }),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async () => codex,
    });

    await expect(
      reviewer.review({ ...request, resource: { command: "x".repeat(2_000) } }),
    ).rejects.toBeInstanceOf(OversizeError);
    expect(codex.runs).toHaveLength(0);
  });

  it("loads the SDK from the configured directory once", async () => {
    const codex = fakeCodex();
    const loads: { sdkPath?: string }[] = [];
    const reviewer = new CodexReviewer({
      configuration: configuration({ sdkPath: "/opt/codex-sdk" }),
      directory: "/work/project",
      findCodexBinary,
      runCodexCli: noMcpServers,
      loadCodex: async (input) => {
        loads.push(input);
        return codex;
      },
    });

    await reviewer.review(request);
    await reviewer.review(request);
    expect(loads).toEqual([{ sdkPath: "/opt/codex-sdk" }]);
  });

  it("fails the review rather than run with an MCP server it cannot disable", async () => {
    const codex = fakeCodex();
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      loadCodex: async () => codex,
      findCodexBinary,
      runCodexCli: fakeCli('[{"name":"dotted.name"}]'),
    });

    await expect(reviewer.review(request)).rejects.toThrow(
      'Cannot disable Codex MCP server "dotted.name" for the review.',
    );
    expect(codex.runs).toHaveLength(0);
  });

  it("fails the review when the MCP servers cannot be listed", async () => {
    const codex = fakeCodex();
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      loadCodex: async () => codex,
      findCodexBinary,
      runCodexCli: async () => Promise.reject(new Error("mcp list failed")),
    });

    await expect(reviewer.review(request)).rejects.toThrow("mcp list failed");
    expect(codex.runs).toHaveLength(0);
  });

  it("fails the review when no codex binary is found", async () => {
    const codex = fakeCodex();
    const cli = fakeCli("[]");
    const reviewer = new CodexReviewer({
      configuration: configuration(),
      directory: "/work/project",
      loadCodex: async () => codex,
      findCodexBinary: async () => Promise.reject(new Error("no codex on PATH")),
      runCodexCli: cli,
    });

    await expect(reviewer.review(request)).rejects.toThrow("no codex on PATH");
    expect(cli.runs).toHaveLength(0);
    expect(codex.runs).toHaveLength(0);
  });
});

describe("reviewPrompt", () => {
  it("includes the configured instructions and the returned check", () => {
    const { text, check } = reviewPrompt({
      request,
      configuration: configuration({ instructions: "Allow local tests." }),
    });
    expect(text).toContain(`Review check: "${check}"`);
    expect(text).toContain("Allow local tests.");
    expect(text).toContain('"command":"pnpm test"');
  });

  it("charges the entire prompt against the UTF-8 byte limit", () => {
    const input = { ...request, resource: { command: "é".repeat(1_000) } };
    const { text } = reviewPrompt({ request: input, configuration: configuration() });
    const maxInputBytes = Buffer.byteLength(text, "utf8");
    expect(maxInputBytes).toBeGreaterThan(text.length);
    expect(() =>
      reviewPrompt({ request: input, configuration: configuration({ maxInputBytes }) }),
    ).not.toThrow();
    expect(() =>
      reviewPrompt({
        request: input,
        configuration: configuration({ maxInputBytes: maxInputBytes - 1 }),
      }),
    ).toThrow(OversizeError);
  });

  it("leaves out the oldest transcript entries until the prompt fits", () => {
    const entries = [
      { kind: "user" as const, text: "tidy up" },
      { kind: "assistant" as const, text: `old ${"a".repeat(2_000)}` },
      { kind: "assistant" as const, text: "new" },
    ];
    const full = reviewPrompt({ request, configuration: configuration() }).text;
    const maxInputBytes = Buffer.byteLength(full, "utf8") + 1_000;
    const { text } = reviewPrompt({
      request: { ...request, transcript: { entries, incomplete: false } },
      configuration: configuration({ maxInputBytes }),
    });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(maxInputBytes);
    expect(text).toContain(
      '"transcript":{"entries":[{"kind":"user","text":"tidy up"},{"kind":"omitted"},{"kind":"assistant","text":"new"}],"incomplete":true}',
    );
  });
});

describe("parseMcpServerList", () => {
  it("returns the server names", () => {
    expect(parseMcpServerList('[{"name":"rider","enabled":true}]')).toEqual(["rider"]);
    expect(parseMcpServerList("[]")).toEqual([]);
  });

  it("refuses output it cannot read every server name from", () => {
    for (const stdout of ["not json", '{"name":"rider"}', '[{"enabled":true}]', '[{"name":7}]']) {
      expect(() => parseMcpServerList(stdout)).toThrow(
        "Unexpected `codex mcp list --json` output.",
      );
    }
  });
});

describe("loadCodex", () => {
  it("imports the SDK installed next to the plugin", async () => {
    await expect(loadCodex({})).resolves.toBeTypeOf("function");
  });

  it("imports the SDK from a configured package directory", async () => {
    await expect(
      loadCodex({ sdkPath: join(process.cwd(), "node_modules", "@openai", "codex-sdk") }),
    ).resolves.toBeTypeOf("function");
  });

  it("refuses a configured SDK older than the one the trust override was verified with", async () => {
    const root = testDirectory();
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@openai/codex-sdk", version: "0.162.9", main: "index.js" }),
      );
      writeFileSync(join(root, "index.js"), "export class Codex {}\n");
      await expect(loadCodex({ sdkPath: root })).rejects.toThrow(
        "@openai/codex-sdk 0.162.9 from reviewer.sdkPath is older than the required 0.163.0.",
      );
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@openai/codex-sdk", main: "index.js" }),
      );
      await expect(loadCodex({ sdkPath: root })).rejects.toThrow("(no version)");
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@openai/codex-sdk", version: "0.164.0-alpha.1", main: "index.js" }),
      );
      await expect(loadCodex({ sdkPath: root })).resolves.toBeTypeOf("function");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the option in the error for a wrong directory", async () => {
    await expect(
      loadCodex({ sdkPath: join(process.cwd(), "node_modules", "zod") }),
    ).rejects.toThrow("Could not load @openai/codex-sdk from reviewer.sdkPath.");
  });
});
