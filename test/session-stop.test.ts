import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { AdapterServer } from "../src/server.js";
import { openEvents } from "./bug-harness.js";

async function stopServer(t: TestContext, fixture: string) {
  const dir = mkdtempSync(join(tmpdir(), "antechamber-stop-"));
  const keys = ["ANTECHAMBER_PI_BINARY", "ANTECHAMBER_STATE_DIR", "PI_CODING_AGENT_DIR"] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.ANTECHAMBER_PI_BINARY = resolve("test/fixtures", fixture);
  process.env.ANTECHAMBER_STATE_DIR = join(dir, "state");
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: dir });
  await server.start();
  t.after(async () => {
    await server.stop();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const deadline = AbortSignal.timeout(15_000);
  const request = (method: string, path: string, body?: unknown) =>
    fetch(`${server.url}${path}`, {
      method,
      signal: deadline,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = await request("POST", "/api/session", {});
  assert.equal(created.status, 200);
  const { data } = (await created.json()) as { data: { id: string } };
  const pi = server["sessions"].get(data.id)?.pi;
  assert.ok(pi);
  // Subscribe before triggering: resolves on the first native event of `type`, bounded by the test deadline.
  const native = (type: string) =>
    new Promise<Record<string, unknown>>((resolveEvent, reject) => {
      const listen = (event: Record<string, unknown>) => {
        if (event.type !== type) return;
        pi.off("event", listen);
        resolveEvent(event);
      };
      pi.onEvent(listen);
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
  return { server, id: data.id, session: `/api/session/${data.id}`, pi, request, native };
}

test("a prompt sent while a shell Stop is answered keeps its permission request", {
  timeout: 20_000,
}, async (t) => {
  const { server, id, session, pi, request, native } = await stopServer(t, "fake-omo.mjs");
  await pi.command({ type: "fixture_hold_abort" });
  const dispatched = native("fake_bash_started");
  const shell = request("POST", `${session}/shell`, { command: "sleep 20" });
  await dispatched;
  const held = native("fixture_abort_held");
  const interrupt = request("POST", `${session}/interrupt`);
  await held;
  // The turn abort is unanswered and the shell still holds the queue: the prompt waits behind it.
  const asked = once(pi, "extension_ui_request", { signal: AbortSignal.timeout(15_000) });
  assert.equal((await request("POST", `${session}/prompt`, { text: "pending-permission" })).status, 200);
  await pi.command({ type: "fixture_release_abort" });
  assert.equal((await interrupt).status, 200);
  assert.equal((await shell).status, 204);
  await asked;
  assert.equal(server["sessions"].permissions(id).length, 1);
  // Stop's cleanup ran before the prompt could start, so the new turn's request is still answerable.
  const listed = (await (await request("GET", `${session}/permission`)).json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    listed.data.map((permission) => permission.id),
    ["pending"],
  );
  assert.equal((await request("POST", `${session}/permission/pending/reply`, { decision: "once" })).status, 204);
});

test("a Stop during a deferred continuation is reported interrupted", { timeout: 20_000 }, async (t) => {
  const { server, session, pi, request, native } = await stopServer(t, "fake-omo.mjs");
  const stream = await openEvents(`${server.url}/api/event`);
  t.after(() => stream.close());
  const started = native("agent_start");
  assert.equal((await request("POST", `${session}/prompt`, { text: "pending-turn" })).status, 200);
  await started;
  const ended = native("agent_end");
  await pi.command({ type: "fixture_end_run" });
  await ended;
  const outcome = stream.wait(
    (event) => event.type === "session.execution.interrupted" || event.type === "session.execution.succeeded",
  );
  assert.equal((await request("POST", `${session}/interrupt`)).status, 200);
  // The run's agent_idle comes only now, after the abort answer, as a deferred continuation's does.
  await pi.command({ type: "fixture_release_idle" });
  assert.equal((await outcome).type, "session.execution.interrupted");
});

test("a Stop with a queued shell still marks a turn whose agent_start has not arrived", {
  timeout: 20_000,
}, async (t) => {
  const { server, id, session, request } = await stopServer(t, "fake-omo.mjs");
  const stream = await openEvents(`${server.url}/api/event`);
  t.after(() => stream.close());
  assert.equal((await request("POST", `${session}/prompt`, { text: "silent-turn" })).status, 200);
  const managed = server["sessions"].get(id);
  assert.ok(managed);
  // A shell queued behind the turn has installed its stop hook; the adapter has seen no agent_start.
  managed.status = { type: "busy" };
  managed.cancelShell = () => {};
  const outcome = stream.wait(
    (event) => event.type === "session.execution.interrupted" || event.type === "session.execution.succeeded",
  );
  assert.equal((await request("POST", `${session}/interrupt`)).status, 200);
  assert.equal((await outcome).type, "session.execution.interrupted");
});

test("a Stop of busy work other than a shell keeps the interrupt for that work", { timeout: 20_000 }, async (t) => {
  const { server, id, session, request } = await stopServer(t, "fake-omo-endpoints.mjs");
  const managed = server["sessions"].get(id);
  assert.ok(managed);
  // An extension command waiting on ctx.ui.input: busy, no shell, no native run, and no agent_idle after the abort.
  managed.status = { type: "busy" };
  assert.equal((await request("POST", `${session}/interrupt`)).status, 200);
  assert.equal(managed.interruptRequested, true, "the cancelled command still ends interrupted, as in v2.0.24");
});

test("a shell Stop cancels a question that was pending before it", { timeout: 20_000 }, async (t) => {
  const { server, id, session, pi, request } = await stopServer(t, "question-rpc.mjs");
  const idle = new Promise<void>((resolveIdle) => {
    const listen = (event: Record<string, unknown>) => {
      if (event.type !== "agent_idle") return;
      pi.off("event", listen);
      resolveIdle();
    };
    pi.onEvent(listen);
  });
  assert.equal((await request("POST", `${session}/prompt`, { text: "idle" })).status, 200);
  await idle;
  const forms = async () =>
    ((await (await request("GET", `${session}/form`)).json()) as { data: Array<{ id: string }> }).data;
  assert.equal((await forms()).length, 1, "the fixture leaves one nonblocking question pending while idle");
  // Hold the shell's native result so Stop is pressed while it runs.
  const command = pi.command.bind(pi);
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  t.mock.method(pi, "command", async (...args: Parameters<typeof command>) => {
    const reply = await command(...args);
    if (args[0].type === "bash") {
      dispatched.resolve();
      await release.promise;
    }
    return reply;
  });
  const shell = request("POST", `${session}/shell`, { command: "echo held" });
  await dispatched.promise;
  assert.equal((await request("POST", `${session}/interrupt`)).status, 200);
  assert.equal((await shell).status, 204);
  release.resolve();
  assert.deepEqual(await forms(), []);
  assert.equal(server["sessions"].questions(id).length, 0);
  // Nothing from before the Stop holds the conversation: a tree change is accepted again.
  assert.equal((await request("POST", `${session}/revert/commit`, {})).status, 204);
});

test("a permission reply checks both decision aliases before settling", { timeout: 20_000 }, async (t) => {
  const { id, session, pi, request, server } = await stopServer(t, "fake-omo.mjs");
  const asked = once(pi, "extension_ui_request", { signal: AbortSignal.timeout(15_000) });
  assert.equal((await request("POST", `${session}/prompt`, { text: "pending-permission" })).status, 200);
  await asked;
  const malformed = await request("POST", `${session}/permission/pending/reply`, { decision: "once", reply: 9 });
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as { name: string }).name, "InvalidRequestError");
  assert.equal(server["sessions"].permissions(id).length, 1, "a rejected body settles nothing");
});
