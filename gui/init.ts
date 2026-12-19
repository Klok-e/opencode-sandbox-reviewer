import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

// The app loads this folder on its own, so it cannot import the contract in `src/rpc.ts`.
const RPC = "opencode-sandbox-reviewer";

type ReviewCounts = { reviewed: number; denied: number };

const keyOf = (server: string, sessionID: string) => `${server}\n${sessionID}`;

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const changed = ctx.CreateSignal();
  // The routed session and its counts; returning to a session loads them again.
  let routed: string | undefined;
  let counts: ReviewCounts | undefined;

  // Counts only grow, so a reply that arrives after a newer event keeps the event's.
  function raise(key: string, next: ReviewCounts) {
    if (key !== routed) return;
    counts = {
      reviewed: Math.max(counts?.reviewed ?? 0, next.reviewed),
      denied: Math.max(counts?.denied ?? 0, next.denied),
    };
    changed.Fire();
  }

  async function load(session: Session) {
    const reply = await Server.RpcAsync(
      RPC,
      "counts",
      { sessionID: session.id },
      { server: session.serverId, directory: session.directory },
    );
    if (reply.ok && reply.json?.output)
      raise(keyOf(session.serverId, session.id), reply.json.output);
  }

  // RoutedChanged can fire without its session, so this reads the routed one itself.
  function follow() {
    const session = Sessions.Routed();
    const key = session ? keyOf(session.serverId, session.id) : undefined;
    if (key === routed) return;
    routed = key;
    counts = undefined;
    changed.Fire();
    if (session) task.spawn(load, session);
  }

  ctx.AddSlot({
    id: "counter",
    at: "session.header",
    render: (view, props) =>
      view.Memo("counter", `${changed.Version()}:${props.sessionId}:${props.compact}`, () => {
        const session = Sessions.Routed();
        if (!session || session.id !== props.sessionId) return null;
        if (keyOf(session.serverId, session.id) !== routed) return null;
        const value = counts;
        if (!value || value.reviewed === 0) return null;
        return ui.text(
          props.compact
            ? `${value.reviewed}/${value.denied}`
            : `${value.reviewed} reviewed · ${value.denied} denied`,
          {
            size: 12,
            noWrap: true,
            color: value.denied > 0 ? "status-warning" : "text-faint",
            help: "Permission requests the sandbox reviewer judged in this session and its subagents, and how many it denied",
          },
        );
      }),
  });

  Sessions.RoutedChanged.Connect(() => follow());
  Server.OnEvent(`rpc.${RPC}.counted`, { server: "*" }).Connect((event) => {
    // The payload may come wrapped in the RPC event's own envelope.
    const data = event.data?.sessionID === undefined ? event.data?.data : event.data;
    if (data) raise(keyOf(event.serverId, data.sessionID), data);
  });
  Server.Connected.Connect((up) => {
    const session = Sessions.Routed();
    // Events missed while disconnected are caught up here.
    if (up && session) task.spawn(load, session);
  });
  follow();
});
