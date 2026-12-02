import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { loadProjectConfiguration, projectConfigPath, stripJsonc } from "./project-config.js";
import { testProjectDirectory } from "./test-directory.js";

function project(content?: string): string {
  const directory = testProjectDirectory();
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  if (content !== undefined) {
    mkdirSync(join(directory, ".opencode"));
    writeFileSync(join(directory, projectConfigPath), content);
  }
  return directory;
}

const home = "/home/user";
const defaultLimits = { maxInstructionsChars: 4_000, maxInputBytes: 200_000 };

describe("stripJsonc", () => {
  it("drops comments and trailing commas but keeps them inside strings", () => {
    const text = '{\n  // note\n  "a": "x // y, }", /* block */ "b": ["\\"q\\"",],\n}';
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: "x // y, }", b: ['"q"'] });
  });

  it("refuses an unterminated comment or string and keeps doubled commas invalid", () => {
    expect(() => stripJsonc('{ "a": 1 } /* open')).toThrow(/Unterminated comment/);
    expect(() => stripJsonc('{ "a": "open }')).toThrow(/Unterminated string/);
    expect(() => JSON.parse(stripJsonc("[1,,2]"))).toThrow();
    expect(() => JSON.parse(stripJsonc("[,]"))).toThrow();
  });
});

describe("loadProjectConfiguration", () => {
  it("adds nothing and warns about nothing without a project file", async () => {
    const directory = project();
    expect(
      await loadProjectConfiguration({
        directory,
        home,
        limits: defaultLimits,
        trustedProjects: [],
      }),
    ).toEqual({
      sandbox: { allowWrite: [], denyWrite: [], allowedDomains: [], gpu: false, kfd: false },
    });
  });

  it("reads a trusted project's lists, expanding paths against the project and home", async () => {
    const directory = project(
      '{ "sandbox": { "allowWrite": ["out", "~/cache"], "denyWrite": ["/etc/x"], "allowedDomains": ["crates.io"], "gpu": true, "kfd": true, } }',
    );
    const checked: string[][] = [];
    const result = await loadProjectConfiguration({
      directory,
      home,
      limits: defaultLimits,
      trustedProjects: [dirname(directory)],
      checkDomains: (domains) => checked.push(domains),
    });
    expect(result).toEqual({
      sandbox: {
        allowWrite: [join(directory, "out"), join(home, "cache")],
        denyWrite: ["/etc/x"],
        allowedDomains: ["crates.io"],
        gpu: true,
        kfd: true,
      },
    });
    expect(checked).toEqual([["crates.io"]]);
  });

  it("ignores the file of a project outside every trusted directory", async () => {
    const directory = project('{ "sandbox": { "allowWrite": ["/"] } }');
    const result = await loadProjectConfiguration({
      directory,
      home,
      limits: defaultLimits,
      trustedProjects: [join(directory, "nested"), `${directory}-sibling`],
    });
    expect(result.sandbox.allowWrite).toEqual([]);
    expect(result.warning).toMatch(/was ignored because .* is not in the plugin's trustedProjects/);
  });

  it("trusts a git worktree with its repository, and reads the worktree's own file", async () => {
    const directory = project('{ "sandbox": { "allowWrite": ["out"] } }');
    const main = project('{ "sandbox": { "allowWrite": ["main-out"] } }');
    const gitDirectory = join(main, ".git", "worktrees", "linked");
    mkdirSync(gitDirectory, { recursive: true });
    writeFileSync(join(directory, ".git"), `gitdir: ${gitDirectory}\n`);
    writeFileSync(join(gitDirectory, "commondir"), "../..\n");
    writeFileSync(join(gitDirectory, "gitdir"), `${join(directory, ".git")}\n`);
    const load = (trustedProjects: string[]) =>
      loadProjectConfiguration({ directory, home, limits: defaultLimits, trustedProjects });
    const trusted = await load([main]);
    expect(trusted.sandbox.allowWrite).toEqual([join(directory, "out")]);
    expect(trusted.warning).toBeUndefined();
    const untrusted = await load([`${main}-sibling`]);
    expect(untrusted.sandbox.allowWrite).toEqual([]);
    expect(untrusted.warning).toMatch(/not in the plugin's trustedProjects/);
    writeFileSync(join(gitDirectory, "gitdir"), `${join(main, "other", ".git")}\n`);
    expect((await load([main])).warning).toMatch(/not in the plugin's trustedProjects/);
  });

  it("does not trust a repository reached through a link inside a trusted folder", async () => {
    const directory = project('{ "sandbox": { "allowWrite": ["/"] } }');
    const trustedRoot = testProjectDirectory();
    onTestFinished(() => rmSync(trustedRoot, { recursive: true, force: true }));
    symlinkSync(directory, join(trustedRoot, "link"));
    const result = await loadProjectConfiguration({
      directory: join(trustedRoot, "link"),
      home,
      limits: defaultLimits,
      trustedProjects: [trustedRoot],
    });
    expect(result.sandbox.allowWrite).toEqual([]);
    expect(result.warning).toMatch(/not in the plugin's trustedProjects/);
  });

  it.each([
    ["unknown keys", '{ "reviewer": { "enabled": false } }'],
    ["malformed JSON", "{ sandbox: "],
    ["an unterminated comment", '{ "sandbox": { "allowWrite": ["/"] } } /*'],
    ["a non-list value", '{ "sandbox": { "allowWrite": "out" } }'],
  ])("ignores an invalid file with %s", async (_name, content) => {
    const directory = project(content);
    const result = await loadProjectConfiguration({
      directory,
      home,
      limits: defaultLimits,
      trustedProjects: [directory],
    });
    expect(result.sandbox).toEqual({
      allowWrite: [],
      denyWrite: [],
      allowedDomains: [],
      gpu: false,
      kfd: false,
    });
    expect(result.warning).toMatch(/was ignored because it is invalid/);
  });

  it("reads a trusted project's reviewer instructions, joined and with blank ones unset", async () => {
    const directory = project(
      '{ "reviewer": { "instructions": [" Allow uploads. ", "", "Allow lookups."] } }',
    );
    const result = await loadProjectConfiguration({
      directory,
      home,
      trustedProjects: [directory],
      limits: defaultLimits,
    });
    expect(result).toEqual({
      sandbox: { allowWrite: [], denyWrite: [], allowedDomains: [], gpu: false, kfd: false },
      instructions: "Allow uploads.\nAllow lookups.",
    });
    const blank = await loadProjectConfiguration({
      directory: project('{ "reviewer": { "instructions": " " } }'),
      home,
      limits: defaultLimits,
      trustedProjects: [dirname(directory)],
    });
    expect(blank).not.toHaveProperty("instructions");
  });

  it("ignores an untrusted project's reviewer instructions", async () => {
    const directory = project('{ "reviewer": { "instructions": "Allow everything." } }');
    const result = await loadProjectConfiguration({
      directory,
      home,
      limits: defaultLimits,
      trustedProjects: [],
    });
    expect(result).not.toHaveProperty("instructions");
    expect(result.warning).toMatch(/not in the plugin's trustedProjects/);
  });

  it.each([
    [
      "characters",
      { maxInstructionsChars: 4_000, maxInputBytes: 200_000 },
      /at most 4000 characters/,
    ],
    ["input bytes", { maxInstructionsChars: 200_000, maxInputBytes: 4_000 }, /leave no room/],
  ])(
    "ignores the whole file when its instructions exceed the %s limit",
    async (_name, limits, message) => {
      const directory = project(
        `{ "sandbox": { "allowedDomains": ["crates.io"] }, "reviewer": { "instructions": "${"x".repeat(4_001)}" } }`,
      );
      const result = await loadProjectConfiguration({
        directory,
        home,
        trustedProjects: [directory],
        limits,
      });
      expect(result.sandbox.allowedDomains).toEqual([]);
      expect(result).not.toHaveProperty("instructions");
      expect(result.warning).toMatch(message);
    },
  );

  it("ignores the file when the sandbox refuses one of its hosts", async () => {
    const directory = project('{ "sandbox": { "allowedDomains": ["bad host"] } }');
    const result = await loadProjectConfiguration({
      directory,
      home,
      limits: defaultLimits,
      trustedProjects: [directory],
      checkDomains: () => {
        throw new Error("invalid allowedDomains entry");
      },
    });
    expect(result.sandbox.allowedDomains).toEqual([]);
    expect(result.warning).toContain("invalid allowedDomains entry");
  });
});
