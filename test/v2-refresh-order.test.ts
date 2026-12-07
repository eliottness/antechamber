import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { EventSink } from "../src/managed-session.js";
import { runShellCommand } from "../src/session-commands.js";
import { SessionManager } from "../src/sessions.js";
import { SessionStore } from "../src/session-store.js";
import { type V2Envelope, V2EventTranslator } from "../src/v2.js";

// A successful `!` shell refreshes history. OpenChamber 2.x puts a message an event names but its loaded window
// lacks at the end of the transcript, and 2.9 also moves a known reply whose `session.step.started` carries no
// `data.started` there (sync/event-reducer.ts `message.updated`). Re-announcing the history after a Run from a reply
// (ses_dafff41e5ffe32CcXpLc0elBcf, OpenChamber 2.9.0) drew every earlier reply below the shell.
test("a shell's history refresh leaves earlier replies unannounced", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "antechamber-v2-order-"));
  const previous = process.env.ANTECHAMBER_PI_BINARY;
  const frames: V2Envelope[] = [];
  const translator = new V2EventTranslator();
  let manager: SessionManager | undefined;
  t.after(async () => {
    await manager?.disposeAll();
    if (previous === undefined) delete process.env.ANTECHAMBER_PI_BINARY;
    else process.env.ANTECHAMBER_PI_BINARY = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.ANTECHAMBER_PI_BINARY = resolve("test/fixtures/fake-omo.mjs");
  const emit: EventSink = (directory, event) => {
    if (event.type !== "todo.updated") frames.push(...translator.translate(directory, event));
  };
  const sessions = new SessionManager(emit, new SessionStore(join(dir, "state")), dir);
  manager = sessions;
  const created = await sessions.create(dir);
  for (let i = 1; i <= 2; i++) await sessions.prompt(created.id, `turn-${i}`, undefined, false, `msg_live_${i}`);
  const session = sessions.get(created.id);
  assert.ok(session);
  const replies = new Map<string, { created: number; completed?: number }>(
    (sessions.messages(created.id) ?? [])
      .filter((message) => message.info.role === "assistant")
      .map((message) => [message.info.id, message.info.time]),
  );
  assert.equal(replies.size, 2);
  const live = frames.filter(
    (frame) => frame.type === "session.step.started" && replies.has(String(frame.data.assistantMessageID)),
  );
  assert.equal(live.length, 2);
  for (const frame of live) {
    const time = replies.get(String(frame.data.assistantMessageID));
    assert.equal(frame.data.started, time?.created, "OpenChamber 2.9 dates the reply from data.started");
    assert.equal(frame.created, time?.created, "OpenChamber 2.8 dates the reply from the envelope");
  }

  frames.length = 0;
  const shell = await runShellCommand({ sessions, session: session, command: "echo refreshed", emit });
  assert.equal(shell.kind, "completed");
  const shellReply = shell.kind === "completed" ? shell.message.info.id : undefined;
  assert.ok(
    frames.some((frame) => frame.type === "session.step.started" && frame.data.assistantMessageID === shellReply),
    "the shell's own card is announced",
  );
  const replayed = frames.filter((frame) => replies.has(String(frame.data.assistantMessageID)));
  assert.deepEqual(
    replayed.map((frame) => frame.type),
    [],
    "the refresh announces no earlier reply",
  );
});
