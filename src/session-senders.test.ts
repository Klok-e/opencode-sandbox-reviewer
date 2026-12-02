import { describe, expect, it } from "vite-plus/test";

import { findSenders, MAX_SENDERS } from "./session-senders.js";

function sessions(input: Record<string, { senders?: unknown; parentID?: string }>) {
  return async (sessionID: string) => {
    const session = input[sessionID];
    if (session === undefined)
      throw Object.assign(new Error("gone"), { _tag: "SessionNotFoundError" });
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
    await expect(find({ root: {} })).resolves.toMatchObject({
      senders: [],
      incomplete: false,
      unreadable: false,
    });
    await expect(
      findSenders({
        rootSessionID: "root",
        session: async () => ({ id: "root", metadata: { other: 1 } }),
      }),
    ).resolves.toMatchObject({ senders: [], incomplete: false, unreadable: false });
  });

  it("follows the senders of senders", async () => {
    await expect(
      find({ root: { senders: ["a"] }, a: { senders: ["b"] }, b: {} }),
    ).resolves.toMatchObject({
      senders: [{ sessionID: "a" }, { sessionID: "b" }],
      incomplete: false,
    });
  });

  it("stops at a cycle", async () => {
    await expect(
      find({ root: { senders: ["a"] }, a: { senders: ["root"] } }),
    ).resolves.toMatchObject({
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
    ).resolves.toMatchObject({ senders: [{ sessionID: "a" }], incomplete: true });
  });

  it("cannot read malformed records", async () => {
    for (const senders of [{ a: [] }, [1], "a"]) {
      await expect(find({ root: { senders }, a: {} })).resolves.toMatchObject({
        senders: [],
        unreadable: true,
      });
    }
  });

  it("tells a sender that failed to load from one that is gone", async () => {
    const result = await findSenders({
      rootSessionID: "root",
      session: async (sessionID) => {
        if (sessionID !== "root") throw new Error("busy");
        return { id: "root", metadata: { sessions: { senders: ["a"], started: true } } };
      },
    });
    expect(result).toMatchObject({ senders: [], unreadable: true });
    expect([...result.started]).toEqual(["root"]);
  });

  it("follows a limited number of senders", async () => {
    const names = Array.from({ length: MAX_SENDERS + 1 }, (_, index) => `s${index}`);
    const result = await find({
      root: { senders: names },
      ...Object.fromEntries(names.map((name) => [name, {}])),
    });
    expect(result.senders).toHaveLength(MAX_SENDERS);
    expect(result.unreadable).toBe(true);
  });
});
