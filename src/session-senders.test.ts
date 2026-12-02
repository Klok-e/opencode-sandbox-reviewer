import { describe, expect, it } from "vite-plus/test";

import { findSenders, MAX_SENDERS } from "./session-senders.js";

function sessions(input: Record<string, { senders?: unknown; parentID?: string }>) {
  return async (sessionID: string) => {
    const session = input[sessionID];
    if (session === undefined) throw new Error("Session not found.");
    const { senders, parentID } = session;
    return {
      id: sessionID,
      ...(parentID === undefined ? {} : { parentID }),
      ...(senders === undefined ? {} : { metadata: { sessions: { senders } } }),
    };
  };
}

const find = (input: Parameters<typeof sessions>[0]) =>
  findSenders({ rootSessionID: "root", session: sessions(input) });

describe("findSenders", () => {
  it("finds none in an ordinary session, whatever other metadata it has", async () => {
    await expect(find({ root: {} })).resolves.toEqual({ senders: [], incomplete: false });
    await expect(
      findSenders({
        rootSessionID: "root",
        session: async () => ({ id: "root", metadata: { other: 1 } }),
      }),
    ).resolves.toEqual({ senders: [], incomplete: false });
  });

  it("follows the senders of senders", async () => {
    await expect(find({ root: { senders: ["a"] }, a: { senders: ["b"] }, b: {} })).resolves.toEqual(
      {
        senders: [{ sessionID: "a" }, { sessionID: "b" }],
        incomplete: false,
      },
    );
  });

  it("stops at a cycle", async () => {
    await expect(find({ root: { senders: ["a"] }, a: { senders: ["root"] } })).resolves.toEqual({
      senders: [{ sessionID: "a" }],
      incomplete: false,
    });
  });

  it("gives a missing sender and a subagent no authority", async () => {
    await expect(
      find({
        root: { senders: ["gone", "child", "a"] },
        child: { parentID: "a" },
        a: {},
      }),
    ).resolves.toEqual({ senders: [{ sessionID: "a" }], incomplete: true });
  });

  it("gives malformed records no authority", async () => {
    for (const senders of [{ a: [] }, [1], "a"]) {
      await expect(find({ root: { senders }, a: {} })).resolves.toEqual({
        senders: [],
        incomplete: true,
      });
    }
  });

  it("follows a limited number of senders", async () => {
    const names = Array.from({ length: MAX_SENDERS + 1 }, (_, index) => `s${index}`);
    const result = await find({
      root: { senders: names },
      ...Object.fromEntries(names.map((name) => [name, {}])),
    });
    expect(result.senders).toHaveLength(MAX_SENDERS);
    expect(result.incomplete).toBe(true);
  });
});
