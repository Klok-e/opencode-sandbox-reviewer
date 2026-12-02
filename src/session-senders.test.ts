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
    await expect(
      find({ root: { senders: { a: ["m2"] } }, a: { senders: { b: ["m1"] } }, b: {} }),
    ).resolves.toEqual({
      senders: [
        { sessionID: "a", sends: ["m2"] },
        { sessionID: "b", sends: ["m1"] },
      ],
      incomplete: false,
    });
  });

  it("stops at a cycle", async () => {
    await expect(
      find({ root: { senders: { a: ["m2"] } }, a: { senders: { root: ["m1"] } } }),
    ).resolves.toEqual({ senders: [{ sessionID: "a", sends: ["m2"] }], incomplete: false });
  });

  it("gives a missing sender and a subagent no authority", async () => {
    await expect(
      find({
        root: { senders: { gone: ["m1"], child: ["m2"], a: ["m3"] } },
        child: { parentID: "a" },
        a: {},
      }),
    ).resolves.toEqual({ senders: [{ sessionID: "a", sends: ["m3"] }], incomplete: true });
  });

  it("gives malformed records no authority", async () => {
    for (const senders of [{ a: [] }, { a: "m1" }, { a: ["1", "2", "3"] }, "a"]) {
      await expect(find({ root: { senders }, a: {} })).resolves.toEqual({
        senders: [],
        incomplete: true,
      });
    }
  });

  it("follows a limited number of senders", async () => {
    const names = Array.from({ length: MAX_SENDERS + 1 }, (_, index) => `s${index}`);
    const result = await find({
      root: { senders: Object.fromEntries(names.map((name) => [name, ["m"]])) },
      ...Object.fromEntries(names.map((name) => [name, {}])),
    });
    expect(result.senders).toHaveLength(MAX_SENDERS);
    expect(result.incomplete).toBe(true);
  });
});
