import assert from "node:assert/strict";
import test from "node:test";
import { parsePiSessionText } from "../src/session-history.js";
import type { ManagedSession } from "../src/sessions.js";
import type { OCMessageWithParts } from "../src/types.js";
import { bugHarness } from "./bug-harness.js";

const refusal = "Cyber safeguards flagged this message.";
const switched = "OmO switched from anthropic/claude-opus-5-5 to anthropic/claude-fable-5-2 and retried.";

const textOf = (message: OCMessageWithParts) =>
  message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
const replies = (messages: readonly OCMessageWithParts[]) =>
  messages
    .filter((message) => message.info.role === "assistant")
    .map(({ info, parts }) => [
      info.id,
      info.role === "assistant" ? info.modelID : "",
      textOf({ info, parts }),
      info.role === "assistant" ? info.error?.data.message : undefined,
    ]);

// OpenChamber 2.9 shows no error on a reply another reply follows (components/chat/ChatMessage.tsx
// `isFollowedByAssistant`), so a refused reply OmO retried on another model left no trace of the refusal or the
// switch (ses_daabea92fffesmKWU64AFyPehQ, 2026-12-08). A row after it says both.
test("a reply OmO retried on another model is followed by a row naming the failure and the switch", async (t) => {
  const h = bugHarness(t);
  const info = await h.manager.create(h.root);
  await h.manager.prompt(info.id, "refusal-fallback", undefined, false, "msg_refused");
  const live = replies(h.manager.messages(info.id) ?? []);
  const failedID = String(live[0]?.[0]);
  assert.deepEqual(live, [
    [failedID, "claude-opus-5-5", "", refusal],
    [`msg_fallback_${failedID.replace(/^msg_/, "")}`, "claude-opus-5-5", `${refusal}\n\n${switched}`, undefined],
    [String(live[2]?.[0]), "claude-fable-5-2", "retried", undefined],
  ]);
  // v2: the refused step fails, the row and the retry are steps of their own.
  assert.deepEqual(
    h.frames
      .filter((frame) => frame.type === "session.step.failed" || frame.type === "session.step.ended")
      .map((frame) => [frame.type, frame.data.assistantMessageID]),
    [
      ["session.step.failed", live[0]?.[0]],
      ["session.step.ended", live[1]?.[0]],
      ["session.step.ended", live[2]?.[0]],
    ],
  );
  // OpenChamber renders the row's v2 text.
  const noticeID = String(live[1]?.[0]);
  assert.deepEqual(
    h.frames
      .filter((frame) => frame.type === "session.text.ended" && frame.data.assistantMessageID === noticeID)
      .map((frame) => frame.data.text),
    [`${refusal}\n\n${switched}`],
  );
  // The row is no native reply: the retry keeps its own entry across a restart.
  await h.restart();
  assert.deepEqual(replies(h.manager.messages(info.id) ?? []), live);
});

function session(): ManagedSession {
  return {
    info: {
      id: "ses_history",
      projectID: "p",
      directory: "/tmp/p",
      title: "t",
      version: "test",
      time: { created: 0, updated: 0 },
    },
    pi: undefined,
    messages: undefined,
    status: { type: "idle" },
    model: undefined,
    streaming: undefined,
    toolByCallId: new Map(),
    tree: { messageEntries: {} },
    hasPendingInteraction: () => false,
    hasRunningChildren: () => false,
  };
}

/** A transcript: each entry's parent is the one before it. */
function transcript(...entries: Array<Record<string, unknown>>): string {
  const header = { type: "session", id: "native", cwd: "/tmp/p", timestamp: "2026-12-08T10:00:00.000Z" };
  let parentId: string | null = null;
  const lines = entries.map((entry, index) => {
    const line = { id: `e${index}`, parentId, timestamp: 1000 + index, ...entry };
    parentId = line.id;
    return JSON.stringify(line);
  });
  return [JSON.stringify(header), ...lines].join("\n");
}

const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const refused = {
  type: "message",
  message: {
    role: "assistant",
    content: [],
    provider: "anthropic",
    model: "claude-opus-5-5",
    stopReason: "error",
    errorMessage: refusal,
  },
};
const fallback = (fields: Record<string, unknown> = {}) => ({
  type: "model_change",
  provider: "anthropic",
  modelId: "claude-fable-5-2",
  reason: "fallback",
  originalProvider: "anthropic",
  originalModelId: "claude-opus-5-5",
  duringTurn: true,
  ...fields,
});
const retried = {
  type: "message",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "retried" }],
    provider: "anthropic",
    model: "claude-fable-5-2",
    stopReason: "stop",
  },
};
const notices = (messages: readonly OCMessageWithParts[]) =>
  messages.filter((message) => message.info.id.startsWith("msg_fallback_")).map(textOf);

test("history names a fallback after the turn's failed reply, past a compaction OmO made for the switch", () => {
  // A switch to a smaller model can compact first (core/agent-session.js `_reduceForSwitchTarget`).
  const compaction = { type: "compaction", summary: "Earlier work", firstKeptEntryId: "e0", tokensBefore: 10 };
  const messages = parsePiSessionText(
    session(),
    "OmO",
    transcript(user("go"), refused, compaction, fallback(), retried),
  );
  assert.deepEqual(notices(messages), [`${refusal}\n\n${switched}`]);
  const order = messages.map((message) => (message.info.id.startsWith("msg_fallback_") ? "notice" : message.info.role));
  assert.ok(order.indexOf("notice") > order.lastIndexOf("user") && order.at(-1) === "assistant", order.join(","));
});

test("history names no fallback for a switch before a prompt or one that keeps the model", () => {
  // OmO routes a new prompt around a held model before storing it, after the last turn failed; it stores
  // `duringTurn` only when true (core/session-manager.js `appendModelChange`).
  const preflight = transcript(user("go"), refused, fallback({ duringTurn: undefined }), user("again"), retried);
  assert.deepEqual(notices(parsePiSessionText(session(), "OmO", preflight)), []);
  // A rung that only changes the thinking level stays on the model (core/retry-fallback/candidates.js).
  const effort = transcript(user("go"), refused, fallback({ modelId: "claude-opus-5-5" }), retried);
  assert.deepEqual(notices(parsePiSessionText(session(), "OmO", effort)), []);
});
