import { describe, expect, it, vi } from "vite-plus/test";

import plugin, { createSandboxReviewerPlugin } from "./index.js";

describe("plugin entrypoint", () => {
  it("default-exports the sandbox reviewer plugin definition", () => {
    expect(plugin).toEqual({ id: "opencode-sandbox-reviewer", setup: expect.any(Function) });
  });

  it("hands the injected sandbox and reviewer factory to setup", async () => {
    const hook = vi.fn();
    const start = vi.fn(async () => undefined);
    const createReviewer = vi.fn(() => ({ review: vi.fn() }));
    const definition = createSandboxReviewerPlugin({
      dependencies: { sandbox: { start, checkDomains: vi.fn(), wrap: vi.fn() }, createReviewer },
    });
    const directory = process.cwd();
    await definition.setup({
      location: { directory },
      options: { reviewer: { model: "openai/gpt-6-luna" } },
      session: { hook, list: vi.fn(async () => ({ data: [], cursor: {} })) },
      agent: { transform: vi.fn() },
      model: { transform: vi.fn() },
      tool: { hook, transform: vi.fn() },
      permission: { hook },
      shell: { hook },
    } as never);
    expect(start).toHaveBeenCalledOnce();
    expect(createReviewer).toHaveBeenCalledWith({
      directory,
      configuration: expect.objectContaining({
        reviewer: expect.objectContaining({ model: { providerID: "openai", id: "gpt-6-luna" } }),
      }),
      host: expect.objectContaining({ hook }),
      sessions: expect.objectContaining({ get: expect.any(Function) }),
    });
  });
});
