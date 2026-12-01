import { Plugin, Slot, usePlugin } from "@opencode/plugin/gui";
import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";

import { type ReviewCounts, ReviewCountsRpc } from "./rpc.js";

function Counter(props: {
  session: { readonly id: string; readonly directory: string };
  compact: boolean;
}) {
  const ctx = usePlugin();
  const [counts, setCounts] = createSignal<ReviewCounts>();
  // Counts only grow, so a reply that arrives after a newer event keeps the event's.
  const raise = (next: ReviewCounts) =>
    setCounts((current) =>
      current === undefined
        ? next
        : {
            reviewed: Math.max(current.reviewed, next.reviewed),
            denied: Math.max(current.denied, next.denied),
          },
    );

  createEffect(
    on(
      () => [props.session.id, props.session.directory] as const,
      ([sessionID, directory]) => {
        setCounts(undefined);
        ctx.client
          .rpc(ReviewCountsRpc)
          .counts({ sessionID }, { location: { directory } })
          .then((value) => {
            if (props.session.id === sessionID) raise(value as ReviewCounts);
          })
          .catch(() => undefined);
      },
    ),
  );

  const stop = ctx.client.rpc(ReviewCountsRpc).events.on("counted", (event) => {
    const data = event.data as { sessionID: string } & ReviewCounts;
    if (data.sessionID === props.session.id) {
      raise({ reviewed: data.reviewed, denied: data.denied });
    }
  });
  onCleanup(stop);

  const label = () => {
    const value = counts();
    if (value === undefined) return "";
    if (props.compact) return `${value.reviewed}/${value.denied}`;
    return `${value.reviewed} reviewed · ${value.denied} denied`;
  };

  return (
    <Show when={(counts()?.reviewed ?? 0) > 0}>
      <span
        title="Permission requests the sandbox reviewer judged in this session and its subagents, and how many it denied"
        style={{
          "font-size": "12px",
          opacity: 0.7,
          "white-space": "nowrap",
          color: (counts()?.denied ?? 0) > 0 ? "var(--text-warning, inherit)" : "inherit",
        }}
      >
        {label()}
      </span>
    </Show>
  );
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(Slot, {
      at: "session.header",
      render: (input) => <Counter session={input.session} compact={input.compact} />,
    });
  },
});
