import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AdapterServer } from "../src/server.js";
import type { PiRpcClient } from "../src/pi-rpc.js";
import { SessionPersistenceError, SessionStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { modelRefFromBody, numberParam } from "../src/route-services.js";

const fakeRpc = resolve("test/fixtures/fake-omo-endpoints.mjs");
const unsupportedShare = { name: "UnsupportedError", data: { message: "Sharing is not available with OmO" } };

type TestEvent = {
  type: string;
  id?: string;
  created?: number;
  properties?: Record<string, unknown>;
  data?: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function startEvents(url: string, path = "/api/event") {
  const controller = new AbortController();
  const events = new EventEmitter();
  const history: TestEvent[] = [];

  const ready = fetch(`${url}${path}`, { signal: controller.signal }).then(async (response) => {
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end < 0) break;
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          if (data === undefined) continue;
          const parsed: unknown = JSON.parse(data.slice(6));
          if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
          const event: TestEvent = {
            type: parsed.type,
            ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
            ...(typeof parsed.created === "number" ? { created: parsed.created } : {}),
            ...(isRecord(parsed.properties) ? { properties: parsed.properties } : {}),
            ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
          };
          history.push(event);
          events.emit(event.type, event);
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) throw error;
    });
  });

  return {
    ready,
    history,
    close: () => controller.abort(),
    mark(): number {
      return history.length;
    },
    waitFor(type: string, predicate: (event: TestEvent) => boolean): Promise<TestEvent> {
      const existing = history.find((event) => event.type === type && predicate(event));
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolveEvent, rejectEvent) => {
        const timeout = AbortSignal.timeout(10_000);
        const onTimeout = (): void => {
          events.off(type, onEvent);
          rejectEvent(new Error(`timed out waiting for ${type}`));
        };
        const onEvent = (event: TestEvent): void => {
          if (!predicate(event)) return;
          events.off(type, onEvent);
          resolveEvent(event);
        };
        timeout.addEventListener("abort", onTimeout, { once: true });
        events.on(type, onEvent);
      });
    },
    waitForAfter(after: number, type: string, predicate: (event: TestEvent) => boolean): Promise<TestEvent> {
      const existing = history.slice(after).find((event) => event.type === type && predicate(event));
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolveEvent, rejectEvent) => {
        const timeout = AbortSignal.timeout(10_000);
        const onTimeout = (): void => {
          events.off(type, onEvent);
          rejectEvent(new Error("timed out waiting for a new bridge event"));
        };
        const onEvent = (event: TestEvent): void => {
          if (!predicate(event)) return;
          events.off(type, onEvent);
          resolveEvent(event);
        };
        timeout.addEventListener("abort", onTimeout, { once: true });
        events.on(type, onEvent);
      });
    },
  };
}

async function startServer(t: TestContext, fixture = fakeRpc) {
  const directory = mkdtempSync(join(tmpdir(), "antechamber-t11-"));
  const previousBinary = process.env.ANTECHAMBER_PI_BINARY;
  const previousState = process.env.ANTECHAMBER_STATE_DIR;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.ANTECHAMBER_PI_BINARY = fixture;
  process.env.ANTECHAMBER_STATE_DIR = join(directory, "state");
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  const server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(async () => {
    await server.stop();
    if (previousBinary === undefined) delete process.env.ANTECHAMBER_PI_BINARY;
    else process.env.ANTECHAMBER_PI_BINARY = previousBinary;
    if (previousState === undefined) delete process.env.ANTECHAMBER_STATE_DIR;
    else process.env.ANTECHAMBER_STATE_DIR = previousState;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(directory, { recursive: true, force: true });
  });
  await server.start();
  return { url: server.url, directory, server };
}

async function createSession(url: string): Promise<string> {
  const response = await fetch(`${url}/api/session`, { method: "POST", body: "{}" });
  assert.equal(response.status, 200);
  const session = ((await response.json()) as { data: Record<string, unknown> }).data;
  assert.ok(isRecord(session));
  if (typeof session.id !== "string") throw new Error("session id missing from create response");
  return session.id;
}

for (const action of ["reply", "reject"] as const) {
  test(`R-033: direct v2 question ${action} observes native refusal and settles once`, {
    timeout: 15_000,
  }, async (t) => {
    const { url, server } = await startServer(t, resolve("test/fixtures/question-rpc.mjs"));
    const sessionID = await createSession(url);
    const stream = startEvents(url, "/api/event");
    t.after(stream.close);
    await stream.ready;
    const created = stream.waitFor("form.created", () => true);
    await sendPrompt(url, sessionID, "idle");
    await created;
    const listed: unknown = await (await fetch(`${url}/api/session/${sessionID}/question`)).json();
    assert.ok(isRecord(listed) && Array.isArray(listed.data));
    const question: unknown = listed.data[0];
    assert.ok(isRecord(question) && typeof question.id === "string");
    const path = `/api/session/${sessionID}/question/${question.id}`;
    assert.equal((await fetch(`${url}${path}`)).status, 200);
    assert.equal((await fetch(`${url}/api/session/${sessionID}/question/missing`)).status, 404);
    const pi = server["sessions"].get(sessionID)?.pi;
    assert.ok(pi);
    const respond = (body: unknown = { answers: [["A"], ["details"]] }) =>
      fetch(`${url}${path}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    if (action === "reply") {
      assert.equal((await respond({ answers: "invalid" })).status, 400);
      assert.equal((await respond({ answers: [] })).status, 409);
    }
    await pi.command({ type: "refuse_next" });
    assert.equal((await respond()).status, 409);
    assert.equal((await fetch(`${url}${path}`)).status, 200);
    const settled = stream.waitFor(action === "reply" ? "form.replied" : "form.cancelled", () => true);
    assert.equal((await respond()).status, 204);
    await settled;
    assert.equal((await fetch(`${url}${path}`)).status, 404);
    assert.equal((await respond()).status, 404);
    const native = await pi.command<{ prompts: number; responses: Array<{ cancelled?: boolean }> }>({
      type: "get_state",
    });
    assert.equal(native.data?.prompts, 1);
    assert.equal(native.data?.responses.at(-1)?.cancelled === true, action === "reject");
  });
}

test("R-033: model parsing preserves precedence and ignores incomplete selectors", () => {
  assert.equal(modelRefFromBody(undefined), undefined);
  assert.equal(modelRefFromBody({ providerID: "fake" }), undefined);
  assert.equal(modelRefFromBody({ modelID: "model" }), undefined);
  assert.deepEqual(modelRefFromBody({ providerID: "fake", id: "v2", modelID: "legacy", variant: "low" }, "high"), {
    providerID: "fake",
    modelID: "v2",
    variant: "high",
  });
  assert.deepEqual(modelRefFromBody({ providerID: "fake", modelID: "legacy", variant: "low" }), {
    providerID: "fake",
    modelID: "legacy",
    variant: "low",
  });
  for (const value of [null, "", "-1", "NaN", "Infinity"]) assert.equal(numberParam(value), undefined);
  assert.equal(numberParam("0"), 0);
});

test("R-033: registry updates retain unrelated records and reject malformed metadata", (t) => {
  const root = mkdtempSync(join(tmpdir(), "antechamber-registry-edges-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  const entry = { piSessionId: "native", piPath: join(root, "session.jsonl"), directory: root, created: 1, updated: 2 };
  store.set("ses_custom", { ...entry, metadata: { openchamber: { work: { state: "active" } } } });
  store.update("missing", { title: "must not create" });
  store.update("ses_custom", { title: "renamed" });
  const restored = new SessionStore(root);
  assert.equal(restored.get("missing"), undefined);
  assert.equal(restored.idFor("native"), "ses_custom");
  assert.equal(restored.get("ses_custom")?.title, "renamed");
  assert.deepEqual(restored.get("ses_custom")?.metadata, { openchamber: { work: { state: "active" } } });
  const legacyState = join(root, "legacy");
  mkdirSync(legacyState);
  writeFileSync(
    join(legacyState, "sessions.json"),
    JSON.stringify({
      ses_valid: entry,
      ses_invalid: { ...entry, metadata: [] },
    }),
  );
  const parsed = new SessionStore(legacyState);
  assert.ok(parsed.get("ses_valid"));
  assert.equal(parsed.get("ses_invalid"), undefined);
});

test("session identity and OpenChamber metadata survive manager restart", async (t) => {
  const { directory } = await startServer(t);
  const state = join(directory, "metadata-state");
  const first = new SessionManager(() => undefined, new SessionStore(state), directory);
  const metadata = { openchamber: { multirun: { version: 1 }, work: { state: "active" } } };
  const info = await first.create(directory, undefined, "ses_parent", {
    id: "ses_requested",
    agent: "build",
    metadata,
  });
  await first.update(info.id, { metadata: { ...metadata, source: "patched" } });
  await first.disposeAll();
  const second = new SessionManager(() => undefined, new SessionStore(state), directory);
  t.after(() => second.disposeAll());
  const restored = second.get(info.id);
  assert.equal(restored?.info.id, "ses_requested");
  assert.equal(restored?.info.parentID, "ses_parent");
  assert.equal(restored?.info.agent, "build");
  assert.deepEqual(restored?.info.metadata, { ...metadata, source: "patched" });
});

test("v2 session creation rejects invalid settings and concurrent duplicate identities", {
  timeout: 15_000,
}, async (t) => {
  const { url } = await startServer(t);
  const create = (body: unknown) =>
    fetch(`${url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const body of [
    null,
    { id: 1 },
    { agent: 1 },
    { title: 1 },
    { parentID: 1 },
    { location: 1 },
    { location: { directory: 0 } },
    { model: { providerID: "fake" } },
    { metadata: [] },
  ]) {
    assert.equal((await create(body)).status, 400, JSON.stringify(body));
  }
  const responses = await Promise.all([create({ id: "ses_duplicate" }), create({ id: "ses_duplicate" })]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 400]);
});

/** Prompts and returns once the turn has ended: v2 answers at admission, before the agent replies. */
async function sendPrompt(url: string, sessionId: string, text: string): Promise<void> {
  const stream = startEvents(url);
  try {
    await stream.ready;
    const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionId);
    assert.equal(
      (
        await fetch(`${url}/api/session/${sessionId}/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        })
      ).status,
      200,
    );
    await idle;
  } finally {
    stream.close();
  }
}

for (const failure of ["rejected", "unsuccessful"])
  test(`abort ${failure} returns an OpenCode error without cancelling children`, { timeout: 30_000 }, async (t) => {
    const { url, server } = await startServer(t);
    const sessionId = await createSession(url);
    const pi = server["sessions"].get(sessionId)?.pi;
    assert.ok(pi);
    const original = pi.command.bind(pi);
    t.mock.method(pi, "command", async (...args: Parameters<PiRpcClient["command"]>) => {
      if (args[0].type !== "abort") return original(...args);
      if (failure === "rejected") throw new Error("abort transport failed");
      return { type: "response", id: "abort", command: "abort", success: false, error: "abort denied" };
    });
    const stop = t.mock.method(server["sessions"].subagents, "stopParent", () => {});
    for (const path of [`/api/session/${sessionId}/interrupt`]) {
      const response = await fetch(`${url}${path}`, { method: "POST" });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        name: "UnknownError",
        data: { message: failure === "rejected" ? "abort transport failed" : "abort denied" },
      });
      assert.equal(stop.mock.callCount(), 0);
    }
  });

test("command catalog maps OmO commands for v2", { timeout: 30_000 }, async (t) => {
  const { url, directory } = await startServer(t);
  const expected = [
    { name: "fixture", description: "Fixture command", template: "", source: "command", hints: [], subtask: false },
  ];

  const v2 = await fetch(`${url}/api/command`);
  assert.equal(v2.status, 200);
  assert.deepEqual(await v2.json(), { location: { directory }, data: expected });
});

test("slash command routes prompt OmO and reject an empty command", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);

  const empty = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "", arguments: "" }),
  });
  assert.equal(empty.status, 400);

  const v1 = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "missing-command", text: "one" }),
  });
  assert.equal(v1.status, 204);
  assert.match(
    JSON.stringify(await (await fetch(`${url}/api/session/${sessionId}/message`)).json()),
    /\/missing-command one/,
  );

  const v2 = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "another-missing-command", text: "two" }),
  });
  assert.equal(v2.status, 204);
  assert.equal(await v2.text(), "");
  const history = await (await fetch(`${url}/api/session/${sessionId}/message`)).json();
  assert.match(JSON.stringify(history), /\/another-missing-command two/);
});

test("slash command reuses the client messageID for its user message", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  const messageID = "msg_client_optimistic_command";

  const response = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "skill:fixture", text: "plan it", id: messageID }),
  });
  assert.equal(response.status, 204);

  const history = (
    (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
      data: Array<{ id: string; type: string }>;
    }
  ).data;
  assert.ok(Array.isArray(history));
  const users = history.filter((message: unknown) => isRecord(message) && message.type === "user");
  assert.deepEqual(
    users.map((message) => message.id),
    [messageID],
  );
});

test("bare skill slash command resends as OmO's /skill: form", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);

  const response = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "impeccable", text: "polish it" }),
  });
  assert.equal(response.status, 204);
  const history = JSON.stringify(await (await fetch(`${url}/api/session/${sessionId}/message`)).json());
  assert.match(history, /reply: \/skill:impeccable polish it/);
  assert.doesNotMatch(history, /Unknown command/);
});

test("a v2 user shell is one bash card, without session.shell frames", { timeout: 15_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const success = stream.waitFor("session.tool.success", (event) => event.data?.sessionID === sessionID);
  const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionID);
  const response = await fetch(`${url}/api/session/${sessionID}/shell`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "exit 7" }),
  });
  assert.equal(response.status, 204);
  const [card] = await Promise.all([success, idle]);
  assert.match(JSON.stringify(card.data?.content), /SHELL_OUTPUT/);
  assert.ok(isRecord(card.data?.metadata));
  assert.equal(card.data.metadata.exitCode, 7);
  // OpenChamber 2.5 draws `session.shell.*` as a second shell row beside the bash card.
  assert.deepEqual(
    stream.history.filter((event) => event.type.startsWith("session.shell.")).map((event) => event.type),
    [],
  );
});

/** OpenChamber 2.9's note before a Run from a reply's command block (lib/opencode/reply-command.ts `replyCommandNote`). */
function replyCommandNote(command: string, shellMessageID: string) {
  return {
    text: `The user is running this command from your reply:\n${command}`,
    metadata: {
      openchamberReplyCommand: {
        replyMessageID: "msg_reply",
        command,
        shellMessageID,
        continuationID: `${shellMessageID}_more`,
      },
    },
    resume: false,
  };
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function listMessages(url: string, sessionID: string): Promise<Array<Record<string, unknown>>> {
  const history: unknown = await (await fetch(`${url}/api/session/${sessionID}/message?order=asc`)).json();
  assert.ok(isRecord(history) && Array.isArray(history.data));
  return history.data.filter(isRecord);
}

// OpenChamber 2.9 links a Run's block to OpenCode 2.4's shell records (a `shell` message under the id it minted, then
// the user notification) and only then continues the agent (sync/reply-commands.ts). A bash card under adapter ids
// left the block without a run, so it offered Run again and the agent never continued (ses_dafff41e5ffe32CcXpLc0elBcf).
test("a Run from a reply is OpenCode 2.4's shell records and continues the agent", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0010D8K5Hs73crqFU";
  const shellID = "sh_250479eec0010D8K5Hs73crqFU";
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote("fixture-run done", messageID)))
      .status,
    200,
  );
  const started = stream.waitFor("session.shell.started", (event) => event.id === "evt_250479eec0010D8K5Hs73crqFU");
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  const completion = stream.waitFor("session.synthetic", (event) => event.id === "evt_250479eec0010D8K5Hs73crqFU_done");
  const response = await postJson(`${url}/api/session/${sessionID}/shell`, {
    id: messageID,
    command: "fixture-run done",
  });
  assert.equal(response.status, 204);
  const [start, end, note] = await Promise.all([started, ended, completion]);
  assert.deepEqual(
    {
      id: start.data?.shell && isRecord(start.data.shell) ? start.data.shell.id : undefined,
      status: isRecord(start.data?.shell) ? start.data.shell.status : undefined,
    },
    { id: shellID, status: "running" },
  );
  assert.ok(isRecord(end.data?.shell) && isRecord(end.data.output));
  assert.deepEqual([end.data.shell.status, end.data.shell.exit, end.data.output.output], ["exited", 0, "done"]);
  assert.deepEqual(note.data?.metadata, { source: "shell", shellID, state: "completed", truncated: false, exit: 0 });
  assert.equal(
    note.data?.text,
    `The following shell command was executed by the user:\n<background-result kind="shell" id="${shellID}" state="completed" command="fixture-run done">\ndone\n</background-result>`,
  );
  // No user bubble and no bash card: the block shows the run.
  assert.deepEqual(
    stream.history.filter(
      (event) => event.data?.inboxID === `${messageID}u` || event.data?.assistantMessageID === `${messageID}z`,
    ),
    [],
  );
  const listed = await listMessages(url, sessionID);
  const shell = listed.find((message) => message.id === messageID);
  assert.ok(shell !== undefined && isRecord(shell.output));
  assert.deepEqual(
    [shell.type, shell.shellID, shell.status, shell.exit, shell.output.output],
    ["shell", shellID, "exited", 0, "done"],
  );
  const done = listed.find((message) => message.id === `${messageID}_done`);
  assert.deepEqual([done?.type, done?.text], ["synthetic", note.data?.text]);
  assert.deepEqual(
    listed.filter((message) => message.id === `${messageID}u` || message.id === `${messageID}z`),
    [],
  );
  // One by one, the Run answers by its records' ids; its internal card and user turn are not messages.
  const one = async (id: string) => (await fetch(`${url}/api/session/${sessionID}/message/${id}`)).status;
  assert.deepEqual(
    await Promise.all([messageID, `${messageID}_done`, `${messageID}u`, `${messageID}z`].map(one)),
    [200, 200, 404, 404],
  );

  // OpenChamber continues once the notification is in (sync/reply-commands.ts `continueFromReplyCommand`).
  const continued = stream.waitFor("session.text.ended", (event) => String(event.data?.text).startsWith("continued:"));
  const continuation = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    id: `${messageID}_more`,
    text: "The command the user ran from your reply has ended; its output is above. Continue from it.",
    metadata: { openchamberReplyCommandContinuation: { shellMessageID: messageID } },
    resume: true,
  });
  assert.equal(continuation.status, 200);
  await continued;
  const after = await listMessages(url, sessionID);
  const index = after.findIndex((message) => message.id === `${messageID}_more`);
  assert.ok(index >= 0, "the continuation is listed");
  assert.equal(after[index]?.type, "synthetic");
  assert.match(JSON.stringify(after.slice(index + 1)), /continued: The command the user ran/);
});

test("Stop on a Run's block stops its command through /api/shell", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0020D8K5Hs73crqFU";
  const shellID = "sh_250479eec0020D8K5Hs73crqFU";
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  // The fixture streams the login output, then reports the command pending (fake-omo-endpoints.mjs `fixture-login`).
  const pending = new Promise<void>((resolveEvent) =>
    pi.onEvent((event) => {
      if (event.type === "fixture_bash_pending") resolveEvent();
    }),
  );
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote("fixture-login", messageID))).status,
    200,
  );
  const shell = postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command: "fixture-login" });
  await pending;
  const row = shellRow(await (await fetch(`${url}/api/shell`)).json(), shellID);
  assert.deepEqual([row?.status, isRecord(row?.metadata) ? row.metadata.sessionID : undefined], ["running", sessionID]);
  const output: unknown = await (await fetch(`${url}/api/shell/${shellID}/output`)).json();
  assert.match(JSON.stringify(output), /Waiting for login/);
  // OpenChamber's Stop sends its note, then deletes the shell (lib/opencode/client.ts `stopBackgroundShells`).
  const stopNote = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    text: "The user stopped the background command.",
    metadata: { openchamberShellCancellation: { shellIDs: [shellID] } },
    resume: false,
  });
  assert.equal(stopNote.status, 200);
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  const completion = stream.waitFor("session.synthetic", (event) => event.id === "evt_250479eec0020D8K5Hs73crqFU_done");
  assert.equal((await fetch(`${url}/api/shell/${shellID}`, { method: "DELETE" })).status, 204);
  assert.equal((await shell).status, 204);
  const [end, note] = await Promise.all([ended, completion]);
  assert.ok(isRecord(end.data?.shell) && isRecord(end.data.output));
  assert.equal(end.data.shell.status, "killed");
  assert.match(String(end.data.output.output), /Waiting for login/);
  assert.equal(isRecord(note.data?.metadata) ? note.data.metadata.state : undefined, "cancelled");
});

test("a Run keeps its shell records after an adapter restart", { timeout: 30_000 }, async (t) => {
  const { url, server, directory } = await startServer(t);
  const sessionID = await createSession(url);
  const messageID = "msg_250479eec0030D8K5Hs73crqFU";
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote("fixture-run kept", messageID)))
      .status,
    200,
  );
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command: "fixture-run kept" })).status,
    204,
  );
  const records = (messages: Array<Record<string, unknown>>) =>
    messages
      .filter((message) => String(message.id).startsWith(messageID))
      .map((message) => [message.id, message.type, message.status]);
  const live = records(await listMessages(url, sessionID));
  assert.deepEqual(live, [
    [messageID, "shell", "exited"],
    [`${messageID}_done`, "synthetic", undefined],
  ]);
  await server.stop();
  const restarted = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => restarted.stop());
  await restarted.start();
  assert.deepEqual(records(await listMessages(restarted.url, sessionID)), live);
});

const shellRow = (listed: unknown, id: string): Record<string, unknown> | undefined => {
  const rows = isRecord(listed) && Array.isArray(listed.data) ? listed.data : [];
  return rows.find((row: unknown): row is Record<string, unknown> => isRecord(row) && row.id === id);
};

function releaseHeld(server: AdapterServer, sessionID: string) {
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  return pi.command({ type: "bash", command: "echo RELEASE_HELD" });
}

/** Holds the session's conversation queue: a note whose admission the fixture holds until `releaseHeld`. */
async function holdQueue(url: string, sessionID: string) {
  const held = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    text: "fixture-reject-context-held",
    resume: false,
  });
  assert.equal(held.status, 200);
}

/** A Run already running `fixture-login` or `fixture-progress`, with the fixture reporting it pending. */
async function runPending(url: string, server: AdapterServer, sessionID: string, command: string, messageID: string) {
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const pending = new Promise<void>((resolveEvent) =>
    pi.onEvent((event) => {
      if (event.type === "fixture_bash_pending") resolveEvent();
    }),
  );
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote(command, messageID))).status,
    200,
  );
  const shell = postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command });
  await pending;
  return { pi, shell };
}

// A history read during the refresh after a shell caches the rows OmO wrote without events
// (`SessionManager.messages`); the refresh must still announce them to every other client.
test("a row a history read found during a shell's refresh is still announced", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const pending = new Promise<void>((resolveEvent) =>
    pi.onEvent((event) => {
      if (event.type === "fixture_entries_pending") resolveEvent();
    }),
  );
  const announced = stream.waitFor("session.text.ended", (event) =>
    String(event.data?.text).includes("Persisted shell output: fixture-reload-pending"),
  );
  const shell = postJson(`${url}/api/session/${sessionID}/shell`, { command: "fixture-reload-pending" });
  await pending;
  assert.match(JSON.stringify(await listMessages(url, sessionID)), /Persisted shell output: fixture-reload-pending/);
  // The fixture control cannot itself be queued behind the refresh it releases.
  assert.equal((await pi.command({ type: "bash", command: "echo RELEASE_ENTRIES" })).success, true);
  assert.equal((await shell).status, 204);
  await announced;
});

// OpenCode answers an id it already holds with that admission (core/session/inbox.ts `reconcile`); OpenChamber 2.9
// dedupes a continuation only within one page (sync/reply-commands.ts), so two clients can send it.
test("a repeated continuation id starts one turn", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const continuation = {
    id: "msg_250479eec0040D8K5Hs73crqFU",
    text: "The command the user ran from your reply has ended; its output is above. Continue from it.",
    metadata: { openchamberReplyCommandContinuation: { shellMessageID: "msg_shell" } },
    resume: true,
  };
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  const statuses = await Promise.all([postJson(synthetic, continuation), postJson(synthetic, continuation)]);
  assert.deepEqual(
    statuses.map((response) => response.status),
    [200, 200],
  );
  // A later note is admitted after anything the two requests queued.
  const later = await postJson(synthetic, { id: "msg_250479eec0050D8K5Hs73crqFU", text: "later note", resume: false });
  assert.equal(later.status, 200);
  await stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === "msg_250479eec0050D8K5Hs73crqFU");
  const replies = stream.history.filter(
    (event) => event.type === "session.text.ended" && String(event.data?.text).startsWith("continued:"),
  );
  assert.equal(replies.length, 1);
});

// The turn that admits a continuation must be the one that took it: OmO announces its input messages
// (pi-agent-core agent-loop.js `runAgentLoop`), while another turn's start says nothing about this send.
test("a refused continuation is not delivered when another turn starts meanwhile", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const id = "msg_250479eec0060D8K5Hs73crqFU";
  // Withdrawing the refused message cancels it.
  const withdrawn = stream.waitFor("session.inbox.cancelled", (event) => event.data?.inboxID === id);
  const busy = stream.waitFor(
    "session.status",
    (event) => isRecord(event.data?.status) && event.data.status.type === "busy",
  );
  const response = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    id,
    text: "fixture-start-then-refuse",
    resume: true,
  });
  assert.equal(response.status, 200);
  // The unrelated turn has started; only then does OmO refuse the send.
  await busy;
  // The fixture control is not queued behind the conversation it releases.
  assert.equal((await releaseHeld(server, sessionID)).success, true);
  await withdrawn;
  assert.deepEqual(
    stream.history
      .filter((event) => event.data?.inboxID === id && event.type !== "session.inbox.cancelled")
      .map((event) => event.type),
    [],
  );
  assert.equal(
    (await listMessages(url, sessionID)).find((message) => message.id === id),
    undefined,
  );
});

// OpenChamber continues the agent only after a completed or failed Run (lib/opencode/reply-command.ts
// `awaitsContinuation`), so a Stop that comes after OmO answered must not report the command cancelled.
test("a Stop after a Run's command finished keeps its outcome", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0070D8K5Hs73crqFU";
  const shellID = "sh_250479eec0070D8K5Hs73crqFU";
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const pending = new Promise<void>((resolveEvent) =>
    pi.onEvent((event) => {
      if (event.type === "fixture_entries_pending") resolveEvent();
    }),
  );
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote("fixture-reload-pending", messageID)))
      .status,
    200,
  );
  const shell = postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command: "fixture-reload-pending" });
  await pending;
  const stopNote = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    text: "The user stopped the background command.",
    metadata: { openchamberShellCancellation: { shellIDs: [shellID] } },
    resume: false,
  });
  assert.equal(stopNote.status, 400, "a finished command is not offered for Stop");
  assert.equal((await fetch(`${url}/api/shell/${shellID}`, { method: "DELETE" })).status, 204);
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  const note = stream.waitFor("session.synthetic", (event) => event.id === "evt_250479eec0070D8K5Hs73crqFU_done");
  assert.equal((await pi.command({ type: "bash", command: "echo RELEASE_ENTRIES" })).success, true);
  assert.equal((await shell).status, 204);
  const [end, done] = await Promise.all([ended, note]);
  assert.equal(isRecord(end.data?.shell) ? end.data.shell.status : undefined, "exited");
  assert.equal(isRecord(done.data?.metadata) ? done.data.metadata.state : undefined, "completed");
});

// OpenChamber runs the command only after its note succeeded (sync/reply-commands.ts `runReplyCommand`), so the note
// answers once OmO admitted it.
test("a refused Run note fails, and a shell sent anyway is an ordinary command", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0080D8K5Hs73crqFU";
  const refused = { ...replyCommandNote("fixture-run plain", messageID), text: "fixture-reject-context" };
  assert.equal((await postJson(`${url}/api/session/${sessionID}/synthetic`, refused)).status, 500);
  const card = stream.waitFor("session.tool.success", (event) => JSON.stringify(event.data?.content).includes("plain"));
  const shell = await postJson(`${url}/api/session/${sessionID}/shell`, {
    id: messageID,
    command: "fixture-run plain",
  });
  assert.equal(shell.status, 204);
  await card;
  assert.deepEqual(
    stream.history.filter((event) => event.type === "session.shell.started").map((event) => event.id),
    [],
  );
  const listed = await listMessages(url, sessionID);
  assert.deepEqual(
    listed.filter((message) => message.type === "shell" || message.id === messageID),
    [],
  );
  assert.match(JSON.stringify(listed), /The following tool was executed by the user/);
});

// A Run is listed running as soon as it is requested, so its Stop must work then, and keep the command from running.
test("Stop on a Run still waiting for an earlier operation keeps it from running", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0100D8K5Hs73crqFU";
  const shellID = "sh_250479eec0100D8K5Hs73crqFU";
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  assert.equal((await postJson(synthetic, replyCommandNote("fixture-run ran", messageID))).status, 200);
  await holdQueue(url, sessionID);
  const started = stream.waitFor("session.shell.started", (event) => event.id === "evt_250479eec0100D8K5Hs73crqFU");
  const shell = postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command: "fixture-run ran" });
  await started;
  const stopNote = await postJson(synthetic, {
    text: "The user stopped the background command.",
    metadata: { openchamberShellCancellation: { shellIDs: [shellID] } },
    resume: false,
  });
  assert.equal(stopNote.status, 200);
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  const note = stream.waitFor("session.synthetic", (event) => event.id === "evt_250479eec0100D8K5Hs73crqFU_done");
  assert.equal((await fetch(`${url}/api/shell/${shellID}`, { method: "DELETE" })).status, 204);
  // The fixture control is not queued behind the conversation it releases.
  assert.equal((await releaseHeld(server, sessionID)).success, true);
  assert.equal((await shell).status, 204);
  const [end, done] = await Promise.all([ended, note]);
  assert.equal(isRecord(end.data?.shell) ? end.data.shell.status : undefined, "killed");
  assert.equal(isRecord(done.data?.metadata) ? done.data.metadata.state : undefined, "cancelled");
  // `fixture-run ran` prints "ran" when it runs.
  const run = (await listMessages(url, sessionID)).find((message) => message.id === messageID);
  assert.deepEqual([run?.status, isRecord(run?.output) ? run.output.output : undefined], ["killed", ""]);
});

test("a Run whose note was admitted before an adapter restart is still a Run", { timeout: 30_000 }, async (t) => {
  const { url, server, directory } = await startServer(t, resolve("test/fixtures/fake-omo.mjs"));
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  await stream.ready;
  const messageID = "msg_250479eec0090D8K5Hs73crqFU";
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.sessionID === sessionID);
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote("printf later", messageID))).status,
    200,
  );
  await delivered;
  stream.close();
  await server.stop();
  const restarted = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => restarted.stop());
  await restarted.start();
  const after = startEvents(restarted.url, "/api/event");
  t.after(after.close);
  await after.ready;
  const started = after.waitFor("session.shell.started", (event) => event.id === "evt_250479eec0090D8K5Hs73crqFU");
  assert.equal(
    (await postJson(`${restarted.url}/api/session/${sessionID}/shell`, { id: messageID, command: "printf later" }))
      .status,
    204,
  );
  await started;
  const shell = (await listMessages(restarted.url, sessionID)).find((message) => message.id === messageID);
  assert.deepEqual([shell?.type, shell?.status], ["shell", "exited"]);
});

// OmO forks with its entry ids (core/session-manager.js `createBranchedSession`); the child keeps the finished Run.
test("a fork keeps a finished Run from a reply", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t, resolve("test/fixtures/fake-omo.mjs"));
  const sessionID = await createSession(url);
  await sendPrompt(url, sessionID, "turn-1");
  const reply = (await listMessages(url, sessionID)).find((message) => message.type === "assistant");
  assert.ok(reply !== undefined && typeof reply.id === "string");
  const messageID = "msg_250479eec00a0D8K5Hs73crqFU";
  const note = { ...replyCommandNote("printf forked", messageID), id: "msg_250479eec00a1D8K5Hs73crqFU" };
  note.metadata.openchamberReplyCommand.replyMessageID = reply.id;
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  assert.equal((await postJson(synthetic, note)).status, 200);
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command: "printf forked" })).status,
    204,
  );
  const continuation = {
    id: `${messageID}_more`,
    text: "The command the user ran from your reply has ended; its output is above. Continue from it.",
    metadata: { openchamberReplyCommandContinuation: { shellMessageID: messageID } },
    resume: false,
  };
  assert.equal((await postJson(synthetic, continuation)).status, 200);
  await sendPrompt(url, sessionID, "turn-2");
  const later = (await listMessages(url, sessionID)).filter((message) => message.type === "assistant").at(-1);
  assert.ok(later !== undefined && typeof later.id === "string");
  const forked = await postJson(`${url}/api/session/${sessionID}/fork`, { messageID: later.id });
  assert.equal(forked.status, 200);
  const child: unknown = await forked.json();
  const childID = isRecord(child) && isRecord(child.data) ? child.data.id : undefined;
  assert.equal(typeof childID, "string");
  const ids = [note.id, reply.id, messageID, `${messageID}_done`, `${messageID}u`, `${messageID}z`, continuation.id];
  const records = (await listMessages(url, String(childID)))
    .filter((message) => ids.includes(String(message.id)))
    .map((message) => [message.id, message.type, message.metadata]);
  // The note and the continuation keep the metadata OpenChamber links the block and its continuation by.
  assert.deepEqual(records, [
    [reply.id, "assistant", undefined],
    [note.id, "synthetic", note.metadata],
    [messageID, "shell", undefined],
    [
      `${messageID}_done`,
      "synthetic",
      { source: "shell", shellID: "sh_250479eec00a0D8K5Hs73crqFU", state: "completed", truncated: false, exit: 0 },
    ],
    [continuation.id, "synthetic", continuation.metadata],
  ]);
});

// OmO keeps what a stopped command printed (core/agent-session.js `executeBash`).
test("a stopped Run keeps what it printed after an adapter restart", { timeout: 30_000 }, async (t) => {
  const { url, server, directory } = await startServer(t);
  const sessionID = await createSession(url);
  const messageID = "msg_250479eec00b0D8K5Hs73crqFU";
  const { shell } = await runPending(url, server, sessionID, "fixture-login", messageID);
  assert.equal((await fetch(`${url}/api/shell/sh_250479eec00b0D8K5Hs73crqFU`, { method: "DELETE" })).status, 204);
  assert.equal((await shell).status, 204);
  await server["sessions"].reloadMessages(sessionID);
  await server.stop();
  const restarted = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => restarted.stop());
  await restarted.start();
  const run = (await listMessages(restarted.url, sessionID)).find((message) => message.id === messageID);
  assert.equal(run?.status, "killed");
  assert.match(String(isRecord(run?.output) ? run.output.output : ""), /Waiting for login/);
});

test("a Run the agent's exit ends keeps what it printed", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec00c0D8K5Hs73crqFU";
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === "sh_250479eec00c0D8K5Hs73crqFU",
  );
  const { pi, shell } = await runPending(url, server, sessionID, "fixture-login", messageID);
  assert.ok(pi.pid !== undefined);
  process.kill(pi.pid, "SIGTERM");
  await shell.catch(() => undefined);
  const end = await ended;
  assert.match(String(isRecord(end.data?.output) ? end.data.output.output : ""), /Waiting for login/);
});

test("a shell id a queued Run in another session holds stays an ordinary shell", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const first = await createSession(url);
  const second = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec00d0D8K5Hs73crqFU";
  const shellID = "sh_250479eec00d0D8K5Hs73crqFU";
  assert.equal(
    (await postJson(`${url}/api/session/${first}/synthetic`, replyCommandNote("fixture-run first", messageID))).status,
    200,
  );
  // The first Run waits in its session's queue, not yet sent to OmO, when the second session asks for the same id.
  await holdQueue(url, first);
  const started = stream.waitFor("session.shell.started", (event) => event.data?.sessionID === first);
  const shell = postJson(`${url}/api/session/${first}/shell`, { id: messageID, command: "fixture-run first" });
  await started;
  assert.equal(
    (await postJson(`${url}/api/session/${second}/synthetic`, replyCommandNote("fixture-run other", messageID))).status,
    200,
  );
  assert.equal(
    (await postJson(`${url}/api/session/${second}/shell`, { id: messageID, command: "fixture-run other" })).status,
    204,
  );
  assert.deepEqual(
    stream.history.filter((event) => event.type === "session.shell.started").map((event) => event.data?.sessionID),
    [first],
  );
  const single: unknown = await (await fetch(`${url}/api/shell/${shellID}`)).json();
  const owner = isRecord(single) && isRecord(single.data) ? single.data : undefined;
  assert.equal(isRecord(owner?.metadata) ? owner.metadata.sessionID : undefined, first);
  assert.equal(owner?.status, "running");
  assert.equal((await fetch(`${url}/api/shell/${shellID}`, { method: "DELETE" })).status, 204);
  assert.equal((await releaseHeld(server, first)).success, true);
  assert.equal((await shell).status, 204);
});

test("a Run's live output keeps every byte of repetitive output", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec00e0D8K5Hs73crqFU";
  const shellID = "sh_250479eec00e0D8K5Hs73crqFU";
  const { shell } = await runPending(url, server, sessionID, "fixture-progress", messageID);
  const page: unknown = await (await fetch(`${url}/api/shell/${shellID}/output?cursor=221175`)).json();
  const data = isRecord(page) && isRecord(page.data) ? page.data : undefined;
  assert.deepEqual([data?.size, data?.output], [3 * 9 * 8192, "progress\n"]);
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  assert.equal((await fetch(`${url}/api/shell/${shellID}`, { method: "DELETE" })).status, 204);
  assert.equal((await shell).status, 204);
  // The stopped card keeps only the output's tail, and says so.
  const end = await ended;
  assert.equal(isRecord(end.data?.output) ? end.data.output.truncated : undefined, true);
});

// OmO answers a triggered send when its turn ends, so admission must not hold the conversation queue meanwhile.
test("a continuation's turn leaves the queue free while it runs", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const delivered = stream.waitFor(
    "session.inbox.delivered",
    (event) => event.data?.inboxID === "msg_250479eec00f0D8K5Hs73crqFU",
  );
  const response = await postJson(`${url}/api/session/${sessionID}/synthetic`, {
    id: "msg_250479eec00f0D8K5Hs73crqFU",
    text: "fixture-held-continuation",
    resume: true,
  });
  assert.equal(response.status, 200);
  await delivered;
  const steered = stream.waitFor("session.text.ended", (event) => event.data?.text === "reply: steer while held");
  await sendPrompt(url, sessionID, "steer while held");
  await steered;
  const continued = stream.waitFor(
    "session.text.ended",
    (event) => event.data?.text === "continued: fixture-held-continuation",
  );
  // The fixture control is not queued behind the conversation it releases.
  assert.equal((await releaseHeld(server, sessionID)).success, true);
  await continued;
});

test("a synthetic id refused as invalid is admitted when sent again", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const id = "msg_250479eec0110D8K5Hs73crqFU";
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  assert.equal((await postJson(synthetic, { id, text: "first", description: 5 })).status, 400);
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  assert.equal((await postJson(synthetic, { id, text: "fixed", description: "note" })).status, 200);
  await delivered;
  const held = (await listMessages(url, sessionID)).find((message) => message.id === id);
  assert.deepEqual([held?.type, held?.text], ["synthetic", "fixed"]);
});

// OpenCode returns the first admission for a repeated id, and a conflict for an id another kind of message holds
// (core/session/inbox.ts `reconcile`).
test("a repeated synthetic id answers with the first admission", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const id = "msg_250479eec0120D8K5Hs73crqFU";
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  // Every reading of the clock is a later millisecond, so the request and the stored message cannot share one by luck.
  let clock = Date.now();
  const now = t.mock.method(Date, "now", () => clock++);
  const first: unknown = await (await postJson(synthetic, { id, text: "first", description: "first note" })).json();
  await delivered;
  now.mock.restore();
  const again: unknown = await (await postJson(synthetic, { id, text: "second" })).json();
  assert.ok(isRecord(first) && isRecord(again));
  assert.deepEqual(again.data, first.data);
  assert.deepEqual(isRecord(first.data) ? [first.data.id, first.data.payload, first.data.description] : [], [
    id,
    { text: "first" },
    "first note",
  ]);
  const user = "msg_250479eec0130D8K5Hs73crqFU";
  const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionID);
  assert.equal((await postJson(`${url}/api/session/${sessionID}/prompt`, { id: user, text: "hello" })).status, 200);
  await idle;
  assert.equal((await postJson(synthetic, { id: user, text: "not a synthetic" })).status, 409);
});

test("a synthetic whose send failed is withdrawn and admitted when sent again", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const send = pi.command.bind(pi);
  let sends = 0;
  t.mock.method(pi, "command", (...args: Parameters<typeof send>) => {
    const [command] = args;
    if (command.type === "send_custom_message" && command.customType !== "antechamber.instructions" && sends++ === 0)
      return Promise.reject(new Error("fixture transport failure"));
    return send(...args);
  });
  const id = "msg_250479eec0140D8K5Hs73crqFU";
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  const withdrawn = stream.waitFor("session.inbox.cancelled", (event) => event.data?.inboxID === id);
  assert.equal((await postJson(synthetic, { id, text: "context", description: "refused label" })).status, 200);
  await withdrawn;
  assert.equal(
    (await listMessages(url, sessionID)).find((message) => message.id === id),
    undefined,
  );
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  assert.equal((await postJson(synthetic, { id, text: "context" })).status, 200);
  await delivered;
  assert.equal(sends, 2);
  // The failed attempt's label went with it.
  const held = (await listMessages(url, sessionID)).find((message) => message.id === id);
  assert.deepEqual([held?.text, held?.description], ["context", undefined]);
});

// Busy OmO steers a triggered send into the running turn and answers at once (core/agent-session.js
// `sendCustomMessage`); the continuation is delivered only when that turn takes it.
test("a continuation queued behind a running turn is delivered when the turn takes it", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const busy = stream.waitFor(
    "session.status",
    (event) => isRecord(event.data?.status) && event.data.status.type === "busy",
  );
  assert.equal((await postJson(`${url}/api/session/${sessionID}/prompt`, { text: "fixture-turn-held" })).status, 200);
  await busy;
  const id = "msg_250479eec0150D8K5Hs73crqFU";
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.inboxID === id);
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, { id, text: "queued continuation", resume: true }))
      .status,
    200,
  );
  await enqueued;
  assert.deepEqual(
    stream.history.filter((event) => event.type === "session.inbox.delivered" && event.data?.inboxID === id),
    [],
  );
  // A Stop leaves it queued: OmO clears queued input only when asked (modes/rpc/effect-commands.js `clearQueue`).
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  assert.equal((await pi.command({ type: "abort", awaitIdle: true })).success, true);
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  const continued = stream.waitFor(
    "session.text.ended",
    (event) => event.data?.text === "continued: queued continuation",
  );
  assert.equal((await releaseHeld(server, sessionID)).success, true);
  await Promise.all([delivered, continued]);
});

// OmO stores queued input and delivers it after an agent restart, with the next turn (core/lifecycle-session-binding.js).
test("a queued continuation survives its agent's exit and rides the next turn", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const busy = stream.waitFor(
    "session.status",
    (event) => isRecord(event.data?.status) && event.data.status.type === "busy",
  );
  assert.equal((await postJson(`${url}/api/session/${sessionID}/prompt`, { text: "fixture-turn-held" })).status, 200);
  await busy;
  const id = "msg_250479eec0160D8K5Hs73crqFU";
  const metadata = { openchamberReplyCommandContinuation: { shellMessageID: "msg_shell" } };
  const continuation = { id, text: "kept continuation", metadata, resume: true };
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.inboxID === id);
  const first: unknown = await (await postJson(synthetic, continuation)).json();
  await enqueued;
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi?.pid !== undefined);
  // The held turn keeps the session busy until the agent's exit ends it.
  const exited = stream.waitFor(
    "session.status",
    (event) => event.data?.sessionID === sessionID && isRecord(event.data.status) && event.data.status.type === "idle",
  );
  process.kill(pi.pid, "SIGTERM");
  await exited;
  // Still the Run's continuation, and a retry answers with it rather than queue it twice.
  const kept = (await listMessages(url, sessionID)).find((message) => message.id === id);
  assert.deepEqual(kept?.metadata, metadata);
  const again: unknown = await (await postJson(synthetic, continuation)).json();
  assert.ok(isRecord(first) && isRecord(again));
  assert.deepEqual(again.data, first.data);
  // The revived agent delivers it with the next turn.
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  await sendPrompt(url, sessionID, "after the restart");
  await delivered;
  assert.deepEqual(
    stream.history.filter((event) => event.data?.inboxID === id).map((event) => event.type),
    ["session.inbox.enqueued", "session.inbox.delivered"],
  );
  assert.deepEqual((await listMessages(url, sessionID)).find((message) => message.id === id)?.metadata, metadata);
});

// OmO's answer is the command's outcome; the history read after it is the adapter's own business.
test("a Run keeps its command's outcome when the history read after it fails", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  t.mock.method(console, "error", () => {});
  const messageID = "msg_250479eec0170D8K5Hs73crqFU";
  const shellID = "sh_250479eec0170D8K5Hs73crqFU";
  const command = "fixture-run-refresh-fails rendered";
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote(command, messageID))).status,
    200,
  );
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  const note = stream.waitFor("session.synthetic", (event) => event.id === "evt_250479eec0170D8K5Hs73crqFU_done");
  assert.equal((await postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command })).status, 204);
  const [end, done] = await Promise.all([ended, note]);
  assert.ok(isRecord(end.data?.shell) && isRecord(end.data.output));
  assert.deepEqual([end.data.shell.status, end.data.shell.exit, end.data.output.output], ["exited", 0, "rendered"]);
  assert.equal(isRecord(done.data?.metadata) ? done.data.metadata.state : undefined, "completed");
});

// OmO would hand a queued continuation to whatever branch is live when a turn takes it.
test("the conversation cannot change while a continuation is queued", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  await sendPrompt(url, sessionID, "before the run");
  const earlier = (await listMessages(url, sessionID)).find((message) => message.type === "user");
  assert.ok(earlier !== undefined && typeof earlier.id === "string");
  const busy = stream.waitFor(
    "session.status",
    (event) => isRecord(event.data?.status) && event.data.status.type === "busy",
  );
  assert.equal((await postJson(`${url}/api/session/${sessionID}/prompt`, { text: "fixture-turn-held" })).status, 200);
  await busy;
  const id = "msg_250479eec01b0D8K5Hs73crqFU";
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.inboxID === id);
  const continuation = { id, text: "pinned continuation", resume: true };
  assert.equal((await postJson(`${url}/api/session/${sessionID}/synthetic`, continuation)).status, 200);
  await enqueued;
  // The agent stops before taking it: the session is idle while OmO still holds the continuation for its next turn.
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi?.pid !== undefined);
  const idle = stream.waitForAfter(
    stream.mark(),
    "session.status",
    (event) => event.data?.sessionID === sessionID && isRecord(event.data.status) && event.data.status.type === "idle",
  );
  process.kill(pi.pid, "SIGTERM");
  await idle;
  const revert = await postJson(`${url}/api/session/${sessionID}/revert/stage`, { messageID: earlier.id });
  assert.equal(revert.status, 400);
  assert.equal((await postJson(`${url}/api/session/${sessionID}/fork`, { messageID: earlier.id })).status, 400);
  assert.ok((await listMessages(url, sessionID)).some((message) => message.id === id));
  // Once a turn took it, the conversation can change again.
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  await sendPrompt(url, sessionID, "deliver it");
  await delivered;
  assert.equal((await postJson(`${url}/api/session/${sessionID}/revert/stage`, { messageID: earlier.id })).status, 200);
});

// OmO also keeps the queued continuation across a restart of antechamber, which must not forget it either.
test("a queued continuation survives an adapter restart and rides the next turn", { timeout: 30_000 }, async (t) => {
  const { url, server, directory } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  await stream.ready;
  const busy = stream.waitFor(
    "session.status",
    (event) => isRecord(event.data?.status) && event.data.status.type === "busy",
  );
  assert.equal((await postJson(`${url}/api/session/${sessionID}/prompt`, { text: "fixture-turn-held" })).status, 200);
  await busy;
  const id = "msg_250479eec01a0D8K5Hs73crqFU";
  const metadata = { openchamberReplyCommandContinuation: { shellMessageID: "msg_shell" } };
  const continuation = { id, text: "restarted continuation", metadata, resume: true };
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.inboxID === id);
  const first: unknown = await (await postJson(`${url}/api/session/${sessionID}/synthetic`, continuation)).json();
  await enqueued;
  stream.close();
  await server.stop();
  const restarted = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: directory });
  t.after(() => restarted.stop());
  await restarted.start();
  const after = startEvents(restarted.url, "/api/event");
  t.after(after.close);
  await after.ready;
  // Still pending and linked to its Run; a retry answers with it rather than queue it again.
  const kept = (await listMessages(restarted.url, sessionID)).find((message) => message.id === id);
  assert.deepEqual([kept?.type, kept?.text, kept?.metadata], ["synthetic", "restarted continuation", metadata]);
  const again: unknown = await (
    await postJson(`${restarted.url}/api/session/${sessionID}/synthetic`, continuation)
  ).json();
  assert.ok(isRecord(first) && isRecord(again));
  assert.deepEqual(again.data, first.data);
  // The revived agent delivers it with the next turn, once.
  const delivered = after.waitFor("session.inbox.delivered", (event) => event.data?.inboxID === id);
  await sendPrompt(restarted.url, sessionID, "after the adapter restart");
  await delivered;
  assert.deepEqual(
    after.history.filter((event) => event.data?.inboxID === id).map((event) => event.type),
    ["session.inbox.delivered"],
  );
});

// A Run's note is answered once OmO admitted it; a retry of it while it is being admitted gets that same answer.
test("a Run note retried while OmO refuses it gets the same refusal", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const note = {
    ...replyCommandNote("fixture-run unlinked", "msg_250479eec0180D8K5Hs73crqFU"),
    id: "msg_250479eec0181D8K5Hs73crqFU",
    text: "fixture-reject-context-held",
  };
  const synthetic = `${url}/api/session/${sessionID}/synthetic`;
  // The retry is in only once the server has read its whole request; OmO's refusal is released after that.
  let synthetics = 0;
  const retried = new Promise<void>((resolveRetry) =>
    server["server"].on("request", (request: IncomingMessage) => {
      if (request.url?.endsWith("/synthetic") && ++synthetics === 2) request.once("end", () => resolveRetry());
    }),
  );
  const first = postJson(synthetic, note);
  const retry = postJson(synthetic, note);
  await retried;
  assert.equal((await releaseHeld(server, sessionID)).success, true);
  assert.deepEqual(
    (await Promise.all([first, retry])).map((response) => response.status),
    [500, 500],
  );
});

test("a Run whose result has no exit code ends", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionID = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  const messageID = "msg_250479eec0190D8K5Hs73crqFU";
  const shellID = "sh_250479eec0190D8K5Hs73crqFU";
  const command = "fixture-unknown-exit";
  assert.equal(
    (await postJson(`${url}/api/session/${sessionID}/synthetic`, replyCommandNote(command, messageID))).status,
    200,
  );
  const ended = stream.waitFor(
    "session.shell.ended",
    (event) => isRecord(event.data?.shell) && event.data.shell.id === shellID,
  );
  assert.equal((await postJson(`${url}/api/session/${sessionID}/shell`, { id: messageID, command })).status, 204);
  const end = await ended;
  assert.ok(isRecord(end.data?.shell) && isRecord(end.data.output));
  assert.deepEqual([end.data.shell.status, end.data.shell.exit, end.data.output.output], ["exited", undefined, "done"]);
  const shell: unknown = await (await fetch(`${url}/api/shell/${shellID}`)).json();
  assert.equal(isRecord(shell) && isRecord(shell.data) ? shell.data.status : undefined, "exited");
});

test("shell synthetic users arrive over v2 SSE without an optimistic prompt", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  const stream = startEvents(url, "/api/event");
  t.after(stream.close);
  await stream.ready;
  // OpenChamber 2.5 builds a server-created user turn from the inbox events; it has no `session.prompted` handler.
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.sessionID === sessionId);
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.sessionID === sessionId);
  const step = stream.waitFor("session.step.started", (event) => event.data?.sessionID === sessionId);
  const shell = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "echo paired" }),
  });
  assert.equal(shell.status, 204);
  const [event, delivery, card] = await Promise.all([enqueued, delivered, step]);
  const history: unknown = await (await fetch(`${url}/api/session/${sessionId}/message?order=asc`)).json();
  assert.ok(isRecord(history) && Array.isArray(history.data));
  const user: unknown = history.data.find((message: unknown) => isRecord(message) && message.type === "user");
  assert.ok(isRecord(user) && isRecord(user.time) && typeof user.time.created === "number");
  assert.equal(event.data?.inboxID, user.id);
  assert.equal(delivery.data?.inboxID, user.id);
  assert.ok(isRecord(event.data?.item) && isRecord(event.data.item.payload));
  assert.equal(event.data.item.type, "user");
  assert.equal(event.data.item.payload.text, user.text);
  // OpenChamber orders by envelope time: the turn must not sort after the card it opens.
  assert.equal(event.created, user.time.created);
  assert.ok(typeof card.created === "number" && card.created >= user.time.created);
});

test("slash command refreshes entries persisted without agent events", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  await sendPrompt(url, sessionId, "before slash command");
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const output = stream.waitFor("session.text.ended", (event) =>
    JSON.stringify(event).includes("Slash command output without agent events"),
  );
  const response = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "fixture", text: "" }),
  });
  assert.equal(response.status, 204);
  const history = await fetch(`${url}/api/session/${sessionId}/message`);
  assert.equal(history.status, 200);
  assert.match(JSON.stringify(await history.json()), /Slash command output without agent events/);
  await output;
});

test("empty shell commands return a client error without creating a card", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  const response = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "" }),
  });
  assert.equal(response.status, 400);
});

test("abort cancels a pending shell within ten seconds and tolerates repeated interruptions", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const pi = server["sessions"].get(sessionId)?.pi;
  assert.ok(pi);
  let resolveAbortBash: () => void = () => {};
  const abortBashDispatched = new Promise<void>((resolve) => {
    resolveAbortBash = resolve;
  });
  const pending = new Promise<void>((resolvePending) => {
    pi.onEvent((event) => {
      if (event.type === "fixture_bash_pending") resolvePending();
      if (event.type === "fixture_abort_bash") resolveAbortBash();
    });
  });
  const cancelled = stream.waitFor("session.tool.failed", (event) =>
    JSON.stringify(event).includes('"cancelled":true'),
  );
  const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionId);
  const shell = fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "sleep 600" }),
    signal: AbortSignal.timeout(10_000),
  });
  await pending;
  // R-069: the idle check and the busy transition happen in one tick, so a second shell is rejected.
  const second = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "echo SECOND" }),
  });
  assert.equal(second.status, 409);
  const started = performance.now();
  const aborts = await Promise.all(
    [1, 2].map(() => fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" })),
  );
  for (const response of aborts) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { interrupted: true });
  }
  assert.equal((await shell).status, 204);
  // abort_bash is a notification, so the waiter is released before the agent reports it.
  await Promise.all([cancelled, idle, abortBashDispatched]);
  assert.ok(performance.now() - started < 10_000);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
  assert.doesNotMatch(JSON.stringify(server["sessions"].messages(sessionId)), /echo SECOND/);
  const resumed = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "echo RESUMED" }),
  });
  assert.equal(resumed.status, 204);
});

test("a late bash reply cannot resurrect or duplicate a cancelled shell after reload", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const pi = server["sessions"].get(sessionId)?.pi;
  assert.ok(pi);
  const pending = new Promise<void>((resolvePending) => {
    pi.onEvent((event) => {
      if (event.type === "fixture_bash_pending") resolvePending();
    });
  });
  const shell = fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "sleep 600 late" }),
    signal: AbortSignal.timeout(10_000),
  });
  await pending;
  await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" });
  assert.equal((await shell).status, 204);
  // Release the fixture's native reply out of band. A queued HTTP shell must
  // not overtake the cancelled operation while its native reply is outstanding.
  assert.equal((await pi.command({ type: "bash", command: "echo RELEASE_LATE" })).success, true);
  await server["sessions"].reloadMessages(sessionId);
  const messages = server["sessions"].messages(sessionId) ?? [];
  const cancelled = messages
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "tool" && part.state.input.command === "sleep 600 late");
  assert.equal(cancelled.length, 1);
  assert.match(JSON.stringify(cancelled[0]), /"status":"error"/);
  assert.match(JSON.stringify(cancelled[0]), /"cancelled":true/);
  assert.doesNotMatch(JSON.stringify(messages), /STALE_SUCCESS/);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
});

// The transport's no-deadline behavior for bash is tested in pi-rpc.test.ts; this locks the route's wiring.
test("the shell route sends bash without an RPC deadline", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const pi = server["sessions"].get(sessionId)?.pi;
  assert.ok(pi);
  const command = t.mock.method(pi, "command");
  const response = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "echo LOGIN" }),
  });
  assert.equal(response.status, 204);
  const bash = command.mock.calls.find((call) => call.arguments[0].type === "bash");
  assert.ok(bash);
  assert.equal(bash.arguments[1], undefined);
});

test("a running user shell shows its output live, before the command ends", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const stream = startEvents(url);
  const v2 = startEvents(url, "/api/event");
  t.after(stream.close);
  t.after(v2.close);
  await Promise.all([stream.ready, v2.ready]);
  const expected = "Open https://login.example.test/device\nWaiting for login...\n";
  const live = stream.waitFor("session.tool.progress", (event) => {
    const text = JSON.stringify(event);
    return text.includes("Waiting for login");
  });
  const progress = v2.waitFor("session.tool.progress", (event) => JSON.stringify(event).includes("Waiting for login"));
  const shell = fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "fixture-login" }),
    signal: AbortSignal.timeout(10_000),
  });
  const event = await live;
  assert.equal((event.data?.metadata as { output?: unknown })?.output, expected);
  const v2Event = (await progress) as { data?: { metadata?: { output?: unknown } } };
  assert.equal(v2Event.data?.metadata?.output, expected);
  assert.equal((await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" })).status, 200);
  assert.equal((await shell).status, 204);
  // Stop keeps what the command printed on the cancelled card.
  const card = (server["sessions"].messages(sessionId) ?? [])
    .flatMap((message) => message.parts)
    .find((item) => item.type === "tool" && item.state.input.command === "fixture-login");
  assert.ok(card?.type === "tool" && card.state.status === "error");
  assert.equal(card.state.metadata?.cancelled, true);
  assert.equal(card.state.metadata?.output, expected);
});

test("a native cancelled bash reply without exitCode ends the card as cancelled", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  const response = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "fixture-cancelled" }),
  });
  assert.equal(response.status, 204);
  const history = await fetch(`${url}/api/session/${sessionId}/message`).then((res) => res.json());
  assert.match(JSON.stringify(history), /"status":"error"/);
  assert.match(JSON.stringify(history), /"cancelled":true/);
  assert.match(JSON.stringify(history), /"exitCode":null/);
});

test("abort releases a shell waiting on history refresh and ignores the late entries reply", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const pi = server["sessions"].get(sessionId)?.pi;
  assert.ok(pi);
  const pending = new Promise<void>((resolvePending) => {
    pi.onEvent((event) => {
      if (event.type === "fixture_entries_pending") resolvePending();
    });
  });
  const shell = fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "fixture-reload-pending" }),
    signal: AbortSignal.timeout(10_000),
  });
  await pending;
  const started = performance.now();
  assert.equal((await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" })).status, 200);
  assert.equal((await shell).status, 204);
  assert.ok(performance.now() - started < 10_000);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
  // The fixture control cannot itself be queued behind the refresh it releases.
  assert.equal((await pi.command({ type: "bash", command: "echo RELEASE_ENTRIES" })).success, true);
  await server["sessions"].reloadMessages(sessionId);
  const parts = (server["sessions"].messages(sessionId) ?? [])
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "tool" && part.state.input.command === "fixture-reload-pending");
  assert.equal(parts.length, 1);
  // OmO had answered before Stop: the command finished, so the card keeps its result.
  assert.match(JSON.stringify(parts), /"status":"completed"/);
  assert.doesNotMatch(JSON.stringify(parts), /"cancelled":true/);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
});

test("abort without a running shell is a no-op", { timeout: 30_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const before = structuredClone(server["sessions"].messages(sessionId));
  const response = await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { interrupted: true });
  assert.deepEqual(server["sessions"].messages(sessionId), before);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
});

test("F2 B5 abort cancels a queued shell before the preceding refresh completes", { timeout: 10_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const manager = server["sessions"];
  const pi = manager.get(sessionId)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const commands: string[] = [];
  pi.command = async <T>(...args: Parameters<PiRpcClient["command"]>) => {
    commands.push(String(args[0].type));
    const response = await command<T>(...args);
    if (args[0].type === "get_entries") {
      held.resolve();
      await release.promise;
    }
    return response;
  };
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const refresh = manager.reloadMessages(sessionId);
  await held.promise;
  const running = stream.waitFor("session.tool.progress", (event) => JSON.stringify(event).includes('"sessionID"'));
  const shell = fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    body: JSON.stringify({ command: "echo NEVER_DISPATCH" }),
    signal: t.signal,
  });
  try {
    await running;
    assert.equal((await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: "POST" })).status, 200);
    // The preceding refresh is still held here; the HTTP reply proves it did not gate cancellation.
    const response = await shell;
    assert.equal(response.status, 204);
    assert.equal(manager.get(sessionId)?.status.type, "idle");
    const parts = manager.messages(sessionId)?.flatMap((message) => message.parts) ?? [];
    assert.ok(
      parts.some(
        (part) => part.type === "tool" && part.state.status === "error" && part.state.metadata?.cancelled === true,
      ),
    );
    assert.equal(commands.includes("bash"), false);
  } finally {
    release.resolve();
    await refresh;
    await manager["operations"].get(sessionId);
    pi.command = command;
  }
  assert.equal(commands.includes("bash"), false, "cancelled queue entries must never dispatch later");
  assert.equal(
    (
      await fetch(`${url}/api/session/${sessionId}/shell`, {
        method: "POST",
        body: JSON.stringify({ command: "echo RESUMED" }),
      })
    ).status,
    204,
  );
});

for (const version of ["v2"])
  test(`F2 B3 ${version} async prompt registry failure emits an error and retains visible failed state`, {
    timeout: 15_000,
  }, async (t) => {
    const { url, server } = await startServer(t);
    const sessionId = await createSession(url);
    const manager = server["sessions"];
    const pi = manager.get(sessionId)?.pi;
    assert.ok(pi);
    // Use the real failing filesystem boundary, not a mocked rejection.
    Object.defineProperty(manager, "store", { value: new SessionStore("/dev/null/F2-registry-failure") });
    const commands: string[] = [];
    const command = pi.command.bind(pi);
    pi.command = <T>(...args: Parameters<PiRpcClient["command"]>) => {
      commands.push(String(args[0].type));
      return command<T>(...args);
    };
    const stream = startEvents(url);
    t.after(stream.close);
    await stream.ready;
    const error = stream.waitFor("session.execution.failed", (event) => event.data?.sessionID === sessionId);
    void error.catch(() => undefined);
    const path = `/api/session/${sessionId}/prompt`;
    const body =
      version === "v1"
        ? { messageID: "msg_failed_prompt", parts: [{ type: "text", text: "P3" }] }
        : { id: "msg_failed_prompt", text: "P3" };
    const response = await fetch(url + path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    await manager["operations"].get(sessionId);
    assert.equal(commands.includes("prompt"), false);
    // The direct control must still propagate the same essential write failure.
    await assert.rejects(manager.prompt(sessionId, "P3 control"), SessionPersistenceError);
    const event = await error;
    assert.ok(isRecord(event.data?.error));
    assert.equal(event.data.error.name, "SessionPersistenceError");
    const history = manager.messages(sessionId) ?? [];
    assert.ok(Array.isArray(history));
    assert.ok(
      history.some(
        (message) =>
          isRecord(message) &&
          isRecord(message.info) &&
          message.info.role === "assistant" &&
          isRecord(message.info.error) &&
          message.info.error.name === "SessionPersistenceError",
      ),
    );
    assert.equal(manager.get(sessionId)?.status.type, "idle");
  });

test("a print-only slash command renders its notification and returns idle without agent events", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const output = stream.waitFor("session.text.ended", (event) =>
    JSON.stringify(event).includes("Print-only command output"),
  );
  const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionId);
  const enqueued = stream.waitFor("session.inbox.enqueued", (event) => event.data?.sessionID === sessionId);
  const delivered = stream.waitFor("session.inbox.delivered", (event) => event.data?.sessionID === sessionId);
  const response = await fetch(`${url}/api/session/${sessionId}/command`, {
    method: "POST",
    body: JSON.stringify({ name: "notify-fixture", text: "" }),
  });
  assert.equal(response.status, 204);
  const [text] = await Promise.all([output, idle]);
  assert.equal(server["sessions"].get(sessionId)?.status.type, "idle");
  // OpenChamber 2.x orders a transcript by creation time: the user turn takes it from the inbox frames, the
  // output from `session.step.started`. OmO prints the output before it answers the prompt RPC, so the command
  // must not take the time the adapter announces it, or it renders below its own output.
  const step = stream.history.find(
    (event) =>
      event.type === "session.step.started" && event.data?.assistantMessageID === text.data?.assistantMessageID,
  );
  const [user, delivery] = await Promise.all([enqueued, delivered]);
  assert.ok(step?.created !== undefined && user.created !== undefined && delivery.created !== undefined);
  assert.ok(user.created < step.created, `command ${user.created} must precede its output ${step.created}`);
  assert.ok(delivery.created < step.created, `delivery ${delivery.created} must precede output ${step.created}`);
});

test("shell refreshes persisted entries appended without agent events and retains its bash card", {
  timeout: 30_000,
}, async (t) => {
  const { url, server } = await startServer(t);
  const sessionId = await createSession(url);
  await sendPrompt(url, sessionId, "before shell");
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const persistedPart = stream.waitFor("session.text.ended", (event) =>
    JSON.stringify(event).includes("Persisted shell output: exit 7"),
  );
  const response = await fetch(`${url}/api/session/${sessionId}/shell`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "exit 7" }),
  });
  assert.equal(response.status, 204);
  const history = await fetch(`${url}/api/session/${sessionId}/message`);
  assert.equal(history.status, 200);
  const messages: unknown = server["sessions"].messages(sessionId);
  assert.match(JSON.stringify(messages), /Persisted shell output: exit 7/);
  assert.match(JSON.stringify(messages), /"tool":"bash"/);
  assert.match(JSON.stringify(messages), /"output":"SHELL_OUTPUT"/);
  assert.match(JSON.stringify(messages), /"exitCode":7/);
  await persistedPart;
});

test("share and unshare return the unsupported payload on the v2 API", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  for (const [path, method] of [
    [`/api/session/${sessionId}/share`, "POST"],
    [`/api/session/${sessionId}/share`, "DELETE"],
  ] as const) {
    const response = await fetch(`${url}${path}`, { method });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), unsupportedShare);
  }
});

const emptyInputRoutes = [
  { path: "/api/session", route: "prompt", v1: false, noReply: false },
  { path: "/api/session", route: "synthetic", v1: false, noReply: false },
  { path: "/api/session", route: "context", v1: false, noReply: false },
] as const;

for (const { path, route, v1, noReply } of emptyInputRoutes) {
  for (const dormant of [false, true]) {
    test(`B2: ${path}/${route} noReply=${noReply} rejects empty input while ${dormant ? "dormant" : "live"}`, {
      timeout: 15_000,
    }, async (t) => {
      const { url, server } = await startServer(t);
      const sessionID = await createSession(url);
      const manager = server["sessions"];
      const managed = manager.get(sessionID);
      assert.ok(managed?.pi);
      const pi = managed.pi;
      const command = pi.command.bind(pi);
      const commands: string[] = [];
      t.mock.method(pi, "command", (...args: Parameters<PiRpcClient["command"]>) => {
        commands.push(String(args[0].type));
        return command(...args);
      });
      if (dormant) await manager["lifecycle"].dormant(managed);
      const emit = manager["emit"];
      const events: unknown[] = [];
      manager["emit"] = (...args) => {
        events.push(args);
        emit(...args);
      };
      const before = structuredClone({ info: managed.info, tree: managed.tree, messages: managed.messages });
      const operation = manager["operations"].get(sessionID);
      const inputs = v1
        ? [
            {},
            { parts: null },
            { parts: {} },
            { parts: "text" },
            { parts: [] },
            { parts: [{ type: "text", text: "" }] },
            { parts: [{ type: "text", text: " \n\t" }] },
          ]
        : [
            {},
            { text: null },
            { text: 123 },
            { text: {} },
            { text: "" },
            { text: " \n\t" },
            { text: " ", files: [], agents: [] },
          ];
      for (const input of inputs) {
        const response = await fetch(`${url}${path}/${sessionID}/${route}`, {
          method: "POST",
          body: JSON.stringify({ ...input, ...(noReply ? { noReply: true } : {}) }),
        });
        assert.equal(response.status, 400, JSON.stringify(input));
        const body: unknown = await response.json();
        assert.ok(isRecord(body));
        if (v1) {
          assert.equal(body.name, "InvalidRequestError");
          assert.ok(isRecord(body.data) && typeof body.data.message === "string");
        } else {
          assert.equal(body._tag, "InvalidRequestError");
          assert.equal(typeof body.message, "string");
        }
        assert.equal(manager["operations"].get(sessionID), operation, "no queue admission");
        assert.equal(managed.pi, dormant ? undefined : pi, "no session revival");
        assert.deepEqual({ info: managed.info, tree: managed.tree, messages: managed.messages }, before);
        assert.deepEqual(commands, [], "no RPC commands, including prompt and send_custom_message");
        assert.deepEqual(events, [], "no message or inbox events");
      }
    });
  }
}

test("B2: v2 prompt requires text even with explicit parts or attachments", { timeout: 10_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const manager = server["sessions"];
  const pi = manager.get(sessionID)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  const commands: string[] = [];
  t.mock.method(pi, "command", (...args: Parameters<PiRpcClient["command"]>) => {
    commands.push(String(args[0].type));
    return command(...args);
  });
  for (const body of [
    { parts: [{ type: "text", text: "not a replacement for text" }] },
    { files: [{ uri: "file:///workspace/brief.txt" }] },
    { text: null, agents: [{ name: "reviewer" }] },
    { text: "", parts: [{ type: "text", text: "not a replacement for text" }] },
  ]) {
    const response = await fetch(`${url}/api/session/${sessionID}/prompt`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    const error: unknown = await response.json();
    assert.ok(isRecord(error) && error._tag === "InvalidRequestError");
  }
  assert.deepEqual(commands, []);
  assert.deepEqual(manager.messages(sessionID), []);
});

test("a v2 prompt of chat quotes alone, with no text of its own, reaches the agent", { timeout: 15_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  const sent: Array<{ type: string; message?: unknown }> = [];
  t.mock.method(pi, "command", (...args: Parameters<PiRpcClient["command"]>) => {
    sent.push({ type: String(args[0].type), message: args[0].message });
    return command(...args);
  });
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const post = (route: string, body: object) =>
    fetch(`${url}/api/session/${sessionID}/${route}`, { method: "POST", body: JSON.stringify(body) });
  // OpenChamber 2.5.3 `sendMessage` sends each chat quote as a synthetic message, then the prompt with the composer's
  // text, which is empty when the user only wrote comments on the quotes.
  const admitted = stream.waitFor("session.inbox.enqueued", (event) => event.data?.inboxID === "msg_quote_prompt");
  const idle = stream.waitFor("session.idle", (event) => event.data?.sessionID === sessionID);
  assert.equal((await post("synthetic", { id: "msg_quote", text: "> Add a secret.\n\nNo provider" })).status, 200);
  assert.equal((await post("prompt", { id: "msg_quote_prompt", text: "" })).status, 200);
  await Promise.all([admitted, idle]);
  assert.deepEqual(
    sent.filter((item) => item.type === "prompt").map((item) => item.message),
    [""],
  );
  // The quotes went with that prompt: another empty prompt has nothing to carry.
  assert.equal((await post("prompt", { text: "" })).status, 400);
  // A rebuild from the session file (after a command, on refresh, after a restart) keeps the turn the reply answers.
  const manager = server["sessions"];
  await manager.reloadMessages(sessionID);
  const history = manager.messages(sessionID) ?? [];
  assert.equal(history.find((message) => message.info.id === "msg_quote_prompt")?.info.role, "user");
  const reply = history.find((message) => message.info.role === "assistant")?.info;
  assert.equal(reply?.role === "assistant" ? reply.parentID : undefined, "msg_quote_prompt");
});

test("an empty prompt whose quote the agent refused never reaches the agent", { timeout: 15_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  const sent: string[] = [];
  // Hold the quote's admission until the prompt is accepted, the order the race needs.
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.mock.method(pi, "command", async (...args: Parameters<PiRpcClient["command"]>) => {
    sent.push(String(args[0].type));
    if (args[0].type === "send_custom_message") await gate;
    return command(...args);
  });
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const post = (route: string, body: object) =>
    fetch(`${url}/api/session/${sessionID}/${route}`, { method: "POST", body: JSON.stringify(body) });
  const refused = stream.waitFor("session.text.ended", (event) =>
    JSON.stringify(event).includes("prompt requires non-whitespace text"),
  );
  // OpenChamber sends the prompt once /synthetic answers, before the quote's queued admission has run.
  assert.equal((await post("synthetic", { text: "fixture-reject-context" })).status, 200);
  assert.equal((await post("prompt", { text: "" })).status, 200);
  release();
  await refused;
  assert.deepEqual(sent, ["send_custom_message"]);
});

test("a command takes the quotes sent before it, not the ones sent while it runs", { timeout: 15_000 }, async (t) => {
  const { url, server } = await startServer(t);
  const sessionID = await createSession(url);
  const pi = server["sessions"].get(sessionID)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  let dispatched = (): void => {};
  const commandDispatched = new Promise<void>((resolve) => (dispatched = resolve));
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.mock.method(pi, "command", async (...args: Parameters<PiRpcClient["command"]>) => {
    if (args[0].type === "prompt" && args[0].message === "/notify-fixture") {
      dispatched();
      await gate;
    }
    return command(...args);
  });
  const post = (route: string, body: object) =>
    fetch(`${url}/api/session/${sessionID}/${route}`, { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post("synthetic", { text: "> first\n\ncomment" })).status, 200);
  const running = post("command", { name: "notify-fixture", text: "" });
  await commandDispatched;
  assert.equal((await post("synthetic", { text: "> second\n\ncomment" })).status, 200);
  release();
  assert.equal((await running).status, 204);
  // The first quote went with the command; the second is still waiting for this prompt.
  assert.equal((await post("prompt", { text: "" })).status, 200);
  assert.equal((await post("prompt", { text: "" })).status, 400);
});

for (const v1 of [false]) {
  test(`B2: ${v1 ? "v1" : "v2"} attachment-only prompts still reach the agent`, {
    timeout: 15_000,
  }, async (t) => {
    const { url, server } = await startServer(t);
    const sessionID = await createSession(url);
    const manager = server["sessions"];
    const pi = manager.get(sessionID)?.pi;
    assert.ok(pi);
    const command = pi.command.bind(pi);
    const dispatched: Record<string, unknown>[] = [];
    t.mock.method(pi, "command", (...args: Parameters<PiRpcClient["command"]>) => {
      if (args[0].type === "prompt") dispatched.push(args[0]);
      return command(...args);
    });
    const inputs = [
      { text: "", files: [{ uri: "data:image/png;base64,aW1hZ2U=" }] },
      { text: " ", files: [{ uri: "data:text/plain,attachment" }] },
      { text: "", files: [{ uri: "file:///workspace/brief.txt" }] },
      { text: "\n", agents: [{ name: "reviewer" }] },
    ];
    for (const body of inputs) {
      const response = await fetch(`${url}/api/session/${sessionID}/prompt`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      await manager["operations"].get(sessionID);
    }
    assert.equal(dispatched.length, inputs.length);
    assert.deepEqual(dispatched[0]?.images, [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]);
    assert.ok(dispatched.slice(1).every((input) => String(input.message).trim() !== ""));
  });
}

test("inline attachments the native RPC cannot carry reach the agent as saved files", {
  timeout: 15_000,
}, async (t) => {
  const { url, directory, server } = await startServer(t);
  const sessionID = await createSession(url);
  const manager = server["sessions"];
  const pi = manager.get(sessionID)?.pi;
  assert.ok(pi);
  const command = pi.command.bind(pi);
  const dispatched: Record<string, unknown>[] = [];
  t.mock.method(pi, "command", (...args: Parameters<PiRpcClient["command"]>) => {
    if (args[0].type === "prompt") dispatched.push(args[0]);
    return command(...args);
  });
  const pdf = Buffer.from("%PDF-1.7\n\0binary");
  const uri = `data:application/pdf;base64,${pdf.toString("base64")}`;
  const v1 = await fetch(`${url}/api/session/${sessionID}/prompt`, {
    method: "POST",
    body: JSON.stringify({
      id: "msg_pdf",
      text: "summarize",
      files: [{ name: "../report.pdf", uri }],
    }),
  });
  assert.equal(v1.status, 200);
  await manager["operations"].get(sessionID);
  const v2 = await fetch(`${url}/api/session/${sessionID}/prompt`, {
    method: "POST",
    body: JSON.stringify({ text: "", files: [{ uri: "data:application/zip;base64,UEsDBA==" }] }),
  });
  assert.equal(v2.status, 200);
  await manager["operations"].get(sessionID);

  assert.equal(dispatched.length, 2);
  const references = dispatched.map((input) => {
    const line = String(input.message)
      .split("\n\n")
      .find((chunk) => chunk.startsWith("{"));
    assert.ok(line, String(input.message));
    return JSON.parse(line) as { filename?: string; mime: string; url: string };
  });
  const attachments = join(directory, "state", "attachments");
  const pdfPath = fileURLToPath(references[0]?.url ?? "");
  assert.equal(references[0]?.mime, "application/pdf");
  assert.equal(pdfPath, join(attachments, createHash("sha256").update(pdf).digest("hex"), "report.pdf"));
  assert.deepEqual(readFileSync(pdfPath), pdf);
  assert.equal(statSync(pdfPath).mode & 0o777, 0o600);
  const zipPath = fileURLToPath(references[1]?.url ?? "");
  assert.equal(references[1]?.mime, "application/zip");
  assert.ok(zipPath.startsWith(attachments) && zipPath.endsWith("/attachment"));
  assert.deepEqual(readFileSync(zipPath), Buffer.from("PK\x03\x04", "latin1"));

  // The saved path is re-derived when history binds the prompt, so it keeps one user identity.
  await manager.reloadMessages(sessionID);
  const users = manager.messages(sessionID)?.filter((message) => message.info.role === "user");
  assert.equal(users?.filter((message) => message.info.id === "msg_pdf").length, 1);
  assert.equal(users?.length, 2);
});

test("unavailable sharing emits a user-visible session error", { timeout: 30_000 }, async (t) => {
  const { url } = await startServer(t);
  const sessionId = await createSession(url);
  const stream = startEvents(url);
  t.after(stream.close);
  await stream.ready;
  const shareError = stream.waitFor("session.execution.failed", (event) =>
    JSON.stringify(event).includes("Sharing is not available with OmO"),
  );
  const notice = stream.waitFor("session.text.ended", (event) =>
    JSON.stringify(event).includes('"text":"Sharing is not available with OmO"'),
  );

  const response = await fetch(`${url}/api/session/${sessionId}/share`, { method: "POST" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), unsupportedShare);
  const [event] = await Promise.all([shareError, notice]);
  assert.match(JSON.stringify(event), /Sharing is not available with OmO/);
});

test("session mutation rejects malformed fields before changing state", async (t) => {
  const { url } = await startServer(t);
  const id = await createSession(url);
  const snapshot = () => fetch(`${url}/api/session/${id}`).then((r) => r.json());
  const before = await snapshot();
  for (const [method, path, body, name] of [
    ["PATCH", "", { title: 42 }, "InvalidRequestError"],
    ["PATCH", "", { time: { archived: "yesterday" } }, "InvalidRequestError"],
    ["PATCH", "", { archived: 1 }, "InvalidRequestError"],
    ["PATCH", "", { time: [] }, "InvalidRequestError"],
    // A valid boolean `archived` does not excuse a malformed legacy `time` beside it.
    ["PATCH", "", { archived: true, time: [], title: "renamed" }, "InvalidRequestError"],
    ["PATCH", "", { archived: false, time: { archived: "no" } }, "InvalidRequestError"],
    // Attachments are adapted before the command name is checked (the previous release's precedence).
    ["POST", "/command", { files: 42 }, "InvalidRequestError"],
    ["POST", "/command", { name: "help", text: null }, "BadRequestError"],
    ["POST", "/command", { name: "help", id: false }, "BadRequestError"],
    ["POST", "/permission/missing/reply", { reply: 3 }, "InvalidRequestError"],
    ["POST", "/permission/missing/reply", { decision: "once", message: [] }, "InvalidRequestError"],
    ["POST", "/permission/missing/reply", { decision: false }, "InvalidRequestError"],
  ] as const) {
    const response = await fetch(`${url}/api/session/${id}${path}`, { method, body: JSON.stringify(body) });
    assert.equal(response.status, 400, JSON.stringify(body));
    const failure: unknown = await response.json();
    assert.ok(isRecord(failure));
    assert.equal(failure.name, name);
  }
  assert.deepEqual(await snapshot(), before);
});

test("route precedence preserves session, form, encoding and method-specific fallbacks", async (t) => {
  const { url } = await startServer(t);
  const id = await createSession(url);
  const session = `/api/session/${id}`;
  for (const [method, path, status, name, message] of [
    ["GET", "/api/session/missing/message/%", 404, "NotFoundError", "session not found: missing"],
    ["GET", "/session/missing/message/%", 404, "NotFoundError", "session not found: missing"],
    ["GET", `${session}/message/%`, 400, "BadRequestError", "invalid URL encoding"],
    ["PUT", "/api/experimental/session/missing/instructions/entries/%", 400, "BadRequestError", "invalid URL encoding"],
    ["PUT", `${session}/form/unknown/reply`, 404, "FormNotFoundError", "form not found: unknown"],
    ["POST", `${session}/unknown`, 501, "NotImplemented", `POST ${session}/unknown not implemented`],
    ["GET", `${session}/context`, 501, "NotImplemented", `GET ${session}/context is not implemented by this connector`],
  ] as const) {
    const response = await fetch(url + path, { method });
    assert.equal(response.status, status, path);
    assert.deepEqual(await response.json(), { name, data: { message } }, path);
  }
});
