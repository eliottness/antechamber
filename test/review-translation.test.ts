import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, type ManagedSession } from "../src/sessions.js";
import { SessionStore } from "../src/session-store.js";
import { AdapterServer } from "../src/server.js";
import { flattenTodos, type TodoUpdated } from "../src/todo-bridge.js";
import type { OCEvent } from "../src/types.js";
import { V2EventTranslator } from "../src/v2.js";
import { bugHarness } from "./bug-harness.js";

/** A live session fed raw pi events, recording the v1 events and the v2 frames they translate to. */
function replaySession(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "antechamber-tool-completion-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: (OCEvent | TodoUpdated)[] = [];
  const frames: string[] = [];
  const translator = new V2EventTranslator();
  const manager = new SessionManager((directory, event) => {
    events.push(structuredClone(event));
    for (const frame of translator.translate(directory, event as OCEvent)) frames.push(frame.type);
  }, new SessionStore(dir));
  t.after(() => manager.disposeAll());
  const live: ManagedSession = {
    info: {
      id: "ses_tools",
      projectID: dir,
      directory: dir,
      title: "Tools",
      version: "test",
      time: { created: 0, updated: 0 },
    },
    pi: undefined,
    messages: [],
    status: { type: "idle" },
    model: undefined,
    streaming: undefined,
    toolByCallId: new Map(),
    tree: { messageEntries: {} },
    hasPendingInteraction: () => false,
    hasRunningChildren: () => false,
  };
  const feed = (...piEvents: Record<string, unknown>[]) => {
    for (const event of piEvents) manager["onPiEvent"](live, event);
  };
  return { manager, live, events, frames, feed };
}

const assistantStart = { type: "message_start", message: { role: "assistant" } };
const toolCall = (id: string, name: string, args: Record<string, unknown>) => [
  { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id, toolName: name } },
  {
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id, name, arguments: args } },
  },
];
const assistantEnd = (stopReason: string) => ({ type: "message_end", message: { role: "assistant", stopReason } });

test("a retried provider error keeps its tool-call message completed, so v2 reports the retry's success", (t) => {
  const { frames, feed } = replaySession(t);
  feed(
    { type: "agent_start" },
    assistantStart,
    ...toolCall("call_retry", "bash", { command: "true" }),
    assistantEnd("error"),
    { type: "agent_end", willRetry: true },
    { type: "auto_retry_start", attempt: 1, errorMessage: "overloaded", delayMs: 0 },
    assistantStart,
    assistantEnd("stop"),
    { type: "agent_end" },
    { type: "agent_idle" },
  );
  assert.ok(frames.includes("session.execution.succeeded"), frames.join(","));
  assert.ok(!frames.includes("session.execution.failed"), frames.join(","));
});

// OmO can announce a retry and then find no model to switch to (core/agent-session.js `_emitFallbackExhausted`): no
// further agent_end or auto_retry_start comes before the session settles.
test("a retry OmO announced but never started leaves its step failed", (t) => {
  const { events, frames, feed } = replaySession(t);
  feed(
    { type: "agent_start" },
    assistantStart,
    {
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "weekly usage limit reached" },
    },
    { type: "agent_end", willRetry: true },
    {
      type: "retry_fallback_exhausted",
      chainKey: "anthropic/claude-opus-5-5",
      errorMessage: "weekly usage limit reached",
    },
    { type: "agent_idle" },
  );
  const last = events.findLast((event) => event.type === "message.updated");
  assert.ok(last?.type === "message.updated" && last.properties.info.role === "assistant");
  assert.equal(last.properties.info.error?.data.message, "weekly usage limit reached");
  assert.ok(last.properties.info.time.completed !== undefined);
  assert.ok(frames.includes("session.step.failed") && frames.includes("session.execution.failed"), frames.join(","));
  assert.ok(!frames.includes("session.execution.succeeded"), frames.join(","));
});

/** The row a model fallback adds after the reply it retried. */
function fallbackRows(events: readonly (OCEvent | TodoUpdated)[]): string[] {
  return events.flatMap((event) =>
    event.type === "message.part.updated" &&
    event.properties.part.type === "text" &&
    event.properties.part.messageID.startsWith("msg_fallback_")
      ? [event.properties.part.text]
      : [],
  );
}

const switchTo = (failed: Record<string, unknown>, from: string, to: string) => [
  { type: "agent_start" },
  assistantStart,
  { type: "message_end", message: { role: "assistant", ...failed } },
  { type: "agent_end", willRetry: true },
  { type: "retry_fallback_applied", from, to, chainKey: from, reason: "refusal" },
  { type: "auto_retry_start", attempt: 1, delayMs: 0, errorMessage: "retrying" },
  { type: "agent_start" },
  assistantStart,
  assistantEnd("stop"),
  { type: "agent_end" },
  { type: "agent_idle" },
];

// Not every reply OmO retries ends in error (pi-agent-core assistant-terminal-state.js `shouldTerminateAssistantTurn`).
test("a provider timeout or a refusal stopped on a tool call names its fallback too", (t) => {
  // A transport timeout can arrive as an untagged abort (pi-ai utils/retry.js); OmO retries no user Stop, so a
  // fallback after an abort names it.
  const timeout = replaySession(t);
  timeout.feed(...switchTo({ stopReason: "aborted", errorMessage: "Request timed out." }, "a/x", "b/y"));
  assert.deepEqual(fallbackRows(timeout.events), ["Request timed out.\n\nOmO switched from a/x to b/y and retried."]);
  // A refused reply's tools never run: its card ends at once, and its step ends once.
  const refused = replaySession(t);
  const [start, began, ended, ...rest] = switchTo(
    { stopReason: "toolUse", stopDetails: { type: "refusal" } },
    "a/x",
    "b/y",
  );
  refused.feed(
    start ?? {},
    began ?? {},
    ...toolCall("call_refused", "bash", { command: "true" }),
    ended ?? {},
    ...rest,
  );
  assert.deepEqual(fallbackRows(refused.events), [
    "The model declined this request.\n\nOmO switched from a/x to b/y and retried.",
  ]);
  const card = refused.events.findLast(
    (event) => event.type === "message.part.updated" && event.properties.part.type === "tool",
  );
  assert.ok(card?.type === "message.part.updated" && card.properties.part.type === "tool");
  assert.equal(card.properties.part.state.status, "error");
  // The refused reply, the row and the retry.
  assert.equal(refused.frames.filter((type) => type === "session.step.started").length, 3, refused.frames.join(","));
});

/** OmO compacts before it decides whether to retry (core/agent-session.js `_runPrePromptCompaction`). */
const compactedRetry = (reason: string, summary: boolean, after: Record<string, unknown>[]) => [
  { type: "agent_start" },
  assistantStart,
  { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "overloaded" } },
  { type: "agent_end", willRetry: true },
  { type: "compaction_start", reason },
  {
    type: "compaction_end",
    reason,
    ...(summary ? { result: { summary: "Earlier work", firstKeptEntryId: "e0", tokensBefore: 10 } } : {}),
    aborted: !summary,
    willRetry: true,
  },
  ...after,
];
const retryOn = (to?: string) => [
  ...(to === undefined
    ? []
    : [{ type: "retry_fallback_applied", from: "a/x", to, chainKey: "a/x", reason: "transient" }]),
  { type: "auto_retry_start", attempt: 1, delayMs: 0, errorMessage: "retrying" },
  { type: "agent_start" },
  assistantStart,
  assistantEnd("stop"),
  { type: "agent_end" },
  { type: "agent_idle" },
];

test("a failure OmO compacts before retrying ends failed, and a fallback after it still names it", (t) => {
  // The compaction fails, so OmO never retries: the run failed.
  for (const reason of ["threshold", "overflow"]) {
    const blocked = replaySession(t);
    blocked.feed(...compactedRetry(reason, false, [{ type: "agent_idle" }]));
    assert.ok(blocked.frames.includes("session.step.failed"), `${reason}: ${blocked.frames.join(",")}`);
    assert.ok(blocked.frames.includes("session.execution.failed"), `${reason}: ${blocked.frames.join(",")}`);
    assert.ok(!blocked.frames.includes("session.execution.succeeded"), `${reason}: ${blocked.frames.join(",")}`);
  }
  // The compaction succeeds and OmO falls back: the reply failed once, then the row and the retry.
  const switched = replaySession(t);
  switched.feed(...compactedRetry("threshold", true, retryOn("b/y")));
  assert.deepEqual(fallbackRows(switched.events), ["overloaded\n\nOmO switched from a/x to b/y and retried."]);
  assert.equal(switched.frames.filter((type) => type === "session.step.failed").length, 1, switched.frames.join(","));
  assert.equal(switched.frames.filter((type) => type === "session.step.started").length, 3, switched.frames.join(","));
  assert.ok(switched.frames.includes("session.execution.succeeded"), switched.frames.join(","));
});

// A retry on the same model after the compaction OmO ran first is still a same-model retry.
test("a failure OmO retries on the same model after a compaction stays hidden", (t) => {
  for (const reason of ["threshold", "overflow"]) {
    const { events, frames, feed } = replaySession(t);
    feed(...compactedRetry(reason, true, retryOn()));
    assert.ok(!frames.includes("session.step.failed"), `${reason}: ${frames.join(",")}`);
    assert.ok(frames.includes("session.execution.succeeded"), `${reason}: ${frames.join(",")}`);
    const failed = events.filter(
      (event) => event.type === "message.updated" && "error" in event.properties.info && event.properties.info.error,
    );
    assert.deepEqual(failed, [], reason);
  }
});

// A rung that only changes the thinking level stays on the model (core/retry-fallback/candidates.js).
test("a fallback that keeps the model is a same-model retry", (t) => {
  const { events, frames, feed } = replaySession(t);
  feed(...switchTo({ stopReason: "error", errorMessage: "overloaded" }, "a/x", "a/x"));
  assert.deepEqual(fallbackRows(events), []);
  assert.ok(!frames.includes("session.step.failed"), frames.join(","));
});

test("a provider error OmO retries is never shown as a failed message or step", (t) => {
  const { events, frames, feed } = replaySession(t);
  const rejected = {
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.15: ..."}}',
    },
  };
  feed(
    { type: "agent_start" },
    assistantStart,
    rejected,
    { type: "agent_end", willRetry: true },
    { type: "auto_retry_start", attempt: 1, errorMessage: "Retried without web search replay data", delayMs: 0 },
    assistantStart,
    assistantEnd("stop"),
    { type: "agent_end" },
    { type: "agent_idle" },
  );
  const failed = events.filter(
    (event) => event.type === "message.updated" && "error" in event.properties.info && event.properties.info.error,
  );
  assert.deepEqual(failed, []);
  assert.ok(!frames.includes("session.step.failed"), frames.join(","));
  assert.ok(frames.includes("session.execution.succeeded"), frames.join(","));

  // The same error without a retry still fails the message, the step and the run.
  const { events: lastEvents, frames: lastFrames, feed: feedLast } = replaySession(t);
  feedLast({ type: "agent_start" }, assistantStart, rejected, { type: "agent_end" }, { type: "agent_idle" });
  const shown = lastEvents.findLast((event) => event.type === "message.updated");
  const info = shown?.type === "message.updated" ? shown.properties.info : undefined;
  assert.ok(info?.role === "assistant");
  assert.equal(info.finish, "error");
  assert.ok(info.time.completed !== undefined);
  assert.ok(lastFrames.includes("session.step.failed"), lastFrames.join(","));
  assert.ok(lastFrames.includes("session.execution.failed"), lastFrames.join(","));
});

test("a background task's step completes before the next step, so v2 never reopens it", (t) => {
  const { frames, feed } = replaySession(t);
  feed(
    { type: "agent_start" },
    assistantStart,
    ...toolCall("call_bg", "task", { prompt: "explore", description: "background", run_in_background: true }),
    assistantEnd("toolUse"),
    { type: "tool_execution_start", toolCallId: "call_bg", toolName: "task", args: {} },
    {
      type: "tool_execution_end",
      toolCallId: "call_bg",
      toolName: "task",
      result: { content: [{ type: "text", text: "started" }], details: { status: "running" } },
      isError: false,
    },
    assistantStart,
    assistantEnd("error"),
    { type: "agent_end" },
    { type: "agent_idle" },
  );
  assert.equal(frames.filter((type) => type === "session.step.started").length, 2, frames.join(","));
  assert.ok(frames.includes("session.execution.failed"), frames.join(","));
  assert.ok(!frames.includes("session.execution.succeeded"), frames.join(","));
});

test("an auto-compaction between steps closes the waiting step first, so v2 never reopens it", (t) => {
  const { frames, feed } = replaySession(t);
  feed(
    { type: "agent_start" },
    assistantStart,
    ...toolCall("call_bg", "task", { prompt: "explore", description: "background", run_in_background: true }),
    assistantEnd("toolUse"),
    {
      type: "tool_execution_end",
      toolCallId: "call_bg",
      toolName: "task",
      result: { content: [{ type: "text", text: "started" }], details: { status: "running" } },
      isError: false,
    },
    { type: "compaction_start", reason: "threshold" },
    { type: "compaction_end", reason: "threshold", result: { summary: "earlier work", firstKeptEntryId: "e1" } },
    assistantStart,
    assistantEnd("stop"),
    { type: "agent_end" },
    { type: "agent_idle" },
  );
  // The tool step and the reply after the compaction; the summary reaches v2 only as the compaction record.
  assert.equal(frames.filter((type) => type === "session.step.started").length, 2, frames.join(","));
  const stepEnded = frames.indexOf("session.step.ended");
  assert.ok(stepEnded >= 0 && stepEnded < frames.indexOf("session.compaction.started"), frames.join(","));
});

test("an assistant message stays incomplete until its tools settle, so OpenChamber never marks them Interrupted", (t) => {
  const { live, events, feed } = replaySession(t);
  const rpc = readFileSync("test/fixtures/omo-rpc/run1.jsonl", "utf8").trim().split("\n");
  // The recorded run ends 21 assistant messages with stopReason toolUse.
  const states = new Map<string, string>();
  let completedWithTools = 0;
  for (const line of rpc) {
    feed(JSON.parse(line));
    for (const event of events.splice(0)) {
      if (event.type === "message.part.updated" && event.properties.part.type === "tool") {
        const part = event.properties.part;
        states.set(`${part.messageID}|${part.callID}`, part.state.status);
      }
      if (event.type !== "message.updated" || event.properties.info.role !== "assistant") continue;
      const info = event.properties.info;
      if (info.time.completed === undefined) continue;
      const active = [...states].filter(
        ([key, status]) => key.startsWith(`${info.id}|`) && (status === "pending" || status === "running"),
      );
      assert.deepEqual(active, [], `message ${info.id} completed with active tools`);
      if ([...states.keys()].some((key) => key.startsWith(`${info.id}|`))) completedWithTools++;
    }
  }
  assert.ok(completedWithTools > 0, "the recording completes messages that carried tools");
  const unfinished = live.messages?.filter((m) => m.info.role === "assistant" && m.info.time.completed === undefined);
  assert.deepEqual(
    unfinished?.map((m) => m.info.id),
    [],
    "every assistant message is completed by the end of the run",
  );
});

test("R-006: provider errors produce failed v2 terminal frames", () => {
  const translator = new V2EventTranslator();
  const directory = "/tmp/antechamber-review-v2";
  const message = {
    id: "msg_provider_error",
    sessionID: "ses_provider_error",
    role: "assistant",
    time: { created: 1, completed: 2 },
    modelID: "model",
    providerID: "provider",
    mode: "build",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "error",
  };

  const frames = [
    ...translator.translate(directory, {
      type: "message.updated",
      properties: { info: message },
    } as unknown as OCEvent),
    ...translator.translate(directory, {
      type: "session.idle",
      properties: { sessionID: "ses_provider_error" },
    } as unknown as OCEvent),
  ];

  assert.ok(frames.some((frame) => frame.type === "session.step.failed"));
  assert.ok(frames.some((frame) => frame.type === "session.execution.failed"));
  assert.ok(!frames.some((frame) => frame.type === "session.execution.succeeded"));
});

test("R-007: restored parts preserve live identities after restart", { timeout: 20_000 }, async (t: TestContext) => {
  const harness = bugHarness(t);
  const session = await harness.manager.create(harness.root);

  await harness.manager.prompt(session.id, "restart identity", undefined, false, "msg_r007_optimistic");
  const live = harness.manager.messages(session.id);
  if (live === undefined) throw new TypeError("live session returned no messages");
  const livePartIDs = new Map(live.map((message) => [message.info.id, message.parts.map((part) => part.id)]));

  await harness.restart();

  const restored = harness.manager.messages(session.id);
  if (restored === undefined) throw new TypeError("restored session returned no messages");
  const restoredPartIDs = new Map(restored.map((message) => [message.info.id, message.parts.map((part) => part.id)]));
  assert.deepEqual(restoredPartIDs, livePartIDs);
});

test("R-021: selected history hydrates todos only from its ancestor chain", {
  timeout: 20_000,
}, async (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "antechamber-r021-"));
  const piPath = join(root, "branched-todos.jsonl");
  const selectedState = {
    phases: [{ name: "Selected", tasks: [{ content: "keep branch A", status: "in_progress" }] }],
  };
  const siblingState = {
    phases: [{ name: "Sibling", tasks: [{ content: "hide branch B", status: "completed" }] }],
  };
  writeFileSync(
    piPath,
    [
      { type: "session", id: "pi_r021", cwd: root, timestamp: 0 },
      {
        type: "message",
        id: "entry_user",
        parentId: null,
        timestamp: 1,
        message: { role: "user", content: [{ type: "text", text: "start" }] },
      },
      {
        type: "message",
        id: "entry_assistant_a",
        parentId: "entry_user",
        timestamp: 2,
        message: { role: "assistant", content: [{ type: "text", text: "branch A" }] },
      },
      {
        type: "custom",
        id: "entry_todo_a",
        parentId: "entry_assistant_a",
        timestamp: 3,
        customType: "senpi.todo-state",
        data: selectedState,
      },
      {
        type: "message",
        id: "entry_assistant_b",
        parentId: "entry_user",
        timestamp: 4,
        message: { role: "assistant", content: [{ type: "text", text: "branch B" }] },
      },
      {
        type: "custom",
        id: "entry_todo_b",
        parentId: "entry_assistant_b",
        timestamp: 5,
        customType: "senpi.todo-state",
        data: siblingState,
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  const session: ManagedSession = {
    info: {
      id: "ses_r021",
      projectID: root,
      directory: root,
      title: "Branching todos",
      version: "test",
      time: { created: 0, updated: 0 },
    },
    pi: undefined,
    messages: undefined,
    status: { type: "idle" },
    model: undefined,
    streaming: undefined,
    toolByCallId: new Map(),
    tree: { messageEntries: {}, leafId: "entry_todo_a" },
    piPath,
    hasPendingInteraction: () => false,
    hasRunningChildren: () => false,
  };
  const events: Array<OCEvent | TodoUpdated> = [];
  const manager = new SessionManager(
    (_directory, event) => events.push(event),
    new SessionStore(join(root, "state", "sessions.json")),
  );
  t.after(async () => {
    await manager.disposeAll();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(manager, "get", (sessionID: string) => (sessionID === session.info.id ? session : undefined));

  const visible = manager.messages(session.info.id);
  assert.deepEqual(
    visible?.map((message) =>
      message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
    ),
    ["start", "branch A"],
  );
  const update = events.findLast((event): event is TodoUpdated => event.type === "todo.updated");
  if (update === undefined) throw new TypeError("history hydration did not publish todo.updated");
  const expected = flattenTodos(session.info.id, selectedState);
  assert.deepEqual(
    { route: manager.todos(session.info.id), event: update.properties.todos },
    { route: expected, event: expected },
  );
});
