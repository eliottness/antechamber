import assert from "node:assert/strict";
import test from "node:test";
import { bugHarness } from "./bug-harness.js";

test("interrupt sends the user shell's abort_bash before the turn's await-idle abort", async (t) => {
  const h = bugHarness(t);
  const info = await h.manager.create(h.root);
  const session = h.manager.get(info.id);
  const pi = session?.pi;
  assert.ok(session && pi);
  // The shell owns this hook once dispatched. Observe the order at the receiving agent, not at the HTTP waiter.
  session.cancelShell = () => pi.abortBash();

  await h.manager.abort(info.id);

  const reply = await pi.command<{ commands: Array<{ type: string; awaitIdle?: boolean }> }>({ type: "inspect" });
  assert.deepEqual(
    reply.data?.commands.filter((c) => c.type === "abort" || c.type === "abort_bash").map((c) => [c.type, c.awaitIdle]),
    [
      ["abort_bash", undefined],
      ["abort", true],
    ],
  );
});
