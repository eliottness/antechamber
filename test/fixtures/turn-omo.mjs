#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const rebind = process.argv.indexOf("--rebind");
const resume = rebind < 0 ? process.argv.indexOf("--session") : rebind;
const dir = join(
  process.env.PI_CODING_AGENT_DIR,
  "sessions",
  `--${process
    .cwd()
    .replace(/^[/\\]+/, "")
    .replace(/[\\/:\u0000]/g, "-")}--`,
);
mkdirSync(dir, { recursive: true });
function openSession() {
  // OmO 5.1.111 RPC probe (2026-12-18): --rebind <source.jsonl> in the target cwd moves the existing
  // file under its basename, rewrites header.cwd and reports the same ID with the new sessionFile and cwd.
  if (rebind >= 0) {
    const source = process.argv[rebind + 1];
    const [first, ...rest] = readFileSync(source, "utf8").split("\n");
    const header = JSON.parse(first);
    if (header.type !== "session" || !header.id) throw new Error("Invalid session header");
    const target = join(dir, basename(source));
    const updated = JSON.stringify({ ...header, cwd: process.cwd() });
    writeFileSync(target, [updated, ...rest].join("\n"), { flag: "wx" });
    unlinkSync(source);
    return target;
  }
  if (resume >= 0) return process.argv[resume + 1];
  const sessionId = randomUUID();
  const sessionFile = join(dir, `${sessionId}.jsonl`);
  // OmO opens a session file with the level it starts at, next to its opening model_change (main and child files of
  // omo-ai 5.1.111, checked 2026-12-17), so history knows the level of replies sent before any change.
  writeFileSync(
    sessionFile,
    `${[
      { type: "session", id: sessionId, cwd: process.cwd(), timestamp: "2026-10-13T00:00:00.000Z" },
      { type: "thinking_level_change", id: randomUUID(), parentId: null, timestamp: 0, thinkingLevel: "medium" },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );
  return sessionFile;
}
const sessionFile = openSession();
const [header, ...history] = readFileSync(sessionFile, "utf8").trim().split("\n").map(JSON.parse);
const sessionId = header.id;
let entries = history;
let leaf = entries.at(-1)?.id ?? null;
let name = entries.filter((e) => e.type === "session_info").at(-1)?.name ?? process.env.ANTECHAMBER_TEST_NATIVE_TITLE;
let active;
let thinkingLevel = entries.filter((e) => e.type === "thinking_level_change").at(-1)?.thinkingLevel ?? "medium";
let nestedEntries;
// OmO cancels a compaction when its tool set changes (e.g. MCP servers connecting after startup).
let cancelledCompacts = Number(process.env.ANTECHAMBER_TEST_CANCELLED_COMPACTS ?? 0);
// OmO's MCP servers start out "connecting"; each one's tools register later, announced by loaded_surfaces_changed,
// and a registration cancels a running compaction (setActiveTools -> abortCompaction, senpi chunks/chunk-NNQ7DPUD.js).
// Live probe 2026-10-28: three servers connecting at get_state, all connected within about a second.
const mcpTotal = Number(process.env.ANTECHAMBER_TEST_CONNECTING_MCP ?? 0);
let connectingMcp = mcpTotal;
const connectMcp = () => {
  connectingMcp--;
  send({ type: "loaded_surfaces_changed" });
};
let heldCompact;
let evalCells;
let firedGoal = 0;
let resumeTurn = resume < 0 ? undefined : process.env.ANTECHAMBER_TEST_RESUME_TURN;
const queued = [];
const commands = [];
const send = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);
const record = (type, fields, time = 2000) => {
  const entry = { type, id: randomUUID(), parentId: leaf, timestamp: time, ...fields };
  entries.push(entry);
  leaf = entry.id;
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
};
const user = (cmd) => {
  const message = {
    role: "user",
    content: [{ type: "text", text: cmd.message }],
    timestamp: 1000,
    clientMessageId: cmd.clientMessageId,
  };
  record("message", { message }, 1000);
  send({ type: "message_start", message, clientMessageId: cmd.clientMessageId });
  send({ type: "message_end", message, clientMessageId: cmd.clientMessageId });
};
const assistant = (reason, cmd, usage = true) => {
  const message = {
    role: "assistant",
    content: [{ type: "text", text: "result" }],
    provider: "fake",
    model: "requested",
    responseModel: "served",
    timestamp: 1100,
    stopReason: reason,
    ...(usage
      ? { usage: { input: 111, output: 22, reasoning: 3, cacheRead: 44, cacheWrite: 5, cost: { total: 0.0123 } } }
      : {}),
    ...(reason === "error" ? { errorMessage: "provider failed" } : {}),
  };
  send({ type: "message_start", message, clientMessageId: cmd.clientMessageId });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "result" } });
  // OmO stamps the finished reply, not its start, with the level the request was sent with (senpi session-worker.js
  // `Object.assign(await response.result(), {thinkingLevel})`; omo-rpc/run1.jsonl). The knob stands for a request OmO
  // sent at another level than the selection, such as its reasoning baseline.
  const sent = { ...message, thinkingLevel: process.env.ANTECHAMBER_TEST_REPLY_LEVEL ?? thinkingLevel };
  record("message", { message: sent });
  send({ type: "message_end", message: sent, clientMessageId: cmd.clientMessageId });
};
const start = (cmd) => {
  active = cmd;
  send({ type: "agent_start" });
  user(cmd);
  // OmO's model fallback after a refusal, as a refused prompt recorded it on 2026-12-08 (omo 5.1.83, senpi
  // 2026.11.23): the refused reply ends in error, agent_end says the run is retried (core/agent-session.js
  // `_willRetryAfterAgentEnd`), the switch is stored as a `model_change` entry with reason `fallback` and announced
  // as `retry_fallback_applied` (core/retry-fallback/controller.js `applyCandidate`), then the retry runs on the
  // fallback model.
  if (cmd.message === "refusal-fallback") {
    const refused = {
      role: "assistant",
      content: [],
      provider: "anthropic",
      model: "claude-opus-5-5",
      timestamp: 1100,
      stopReason: "error",
      stopDetails: { type: "refusal" },
      errorMessage: "Cyber safeguards flagged this message.",
    };
    send({ type: "message_start", message: refused, clientMessageId: cmd.clientMessageId });
    record("message", { message: refused });
    send({ type: "message_end", message: refused, clientMessageId: cmd.clientMessageId });
    send({ type: "agent_end", willRetry: true });
    record("model_change", {
      provider: "anthropic",
      modelId: "claude-fable-5-2",
      reason: "fallback",
      originalProvider: "anthropic",
      originalModelId: "claude-opus-5-5",
      source: "fallback",
      duringTurn: true,
    });
    send({
      type: "retry_fallback_applied",
      from: "anthropic/claude-opus-5-5",
      to: "anthropic/claude-fable-5-2",
      chainKey: "anthropic/claude-opus-5-5",
      reason: "refusal",
    });
    // The retry handler announces the retry after the switch (core/agent-session.js `_handleRetryableError`).
    send({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: refused.errorMessage });
    send({ type: "agent_start" });
    const retried = {
      role: "assistant",
      content: [{ type: "text", text: "retried" }],
      provider: "anthropic",
      model: "claude-fable-5-2",
      timestamp: 1200,
      stopReason: "stop",
    };
    send({ type: "message_start", message: retried, clientMessageId: cmd.clientMessageId });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "retried" } });
    record("message", { message: retried });
    send({ type: "message_end", message: retried, clientMessageId: cmd.clientMessageId });
    send({ type: "agent_end" });
    active = undefined;
    send({ type: "agent_idle" });
    return;
  }
  if (cmd.message === "background-results") {
    // Raw RPC capture of installed omo-ai 5.1.33 / senpi runtime, 2026-10-17.
    const calls = [
      { type: "toolCall", id: "detached-cell", name: "eval", arguments: { language: "js", code: 'print("done")' } },
      {
        type: "toolCall",
        id: "background-launch",
        name: "eval",
        arguments: {
          language: "js",
          code: 'print(await tool.bash({ command: "echo nested", run_in_background: true }))',
        },
      },
      {
        type: "toolCall",
        id: "direct-launch",
        name: "bash",
        arguments: { command: "echo direct", run_in_background: true },
      },
    ];
    const message = {
      role: "assistant",
      content: calls,
      provider: "fake",
      model: "served",
      timestamp: 1100,
      stopReason: "toolUse",
    };
    send({ type: "message_start", message });
    for (const [contentIndex, toolCall] of calls.entries())
      send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall } });
    record("message", { message });
    send({ type: "message_end", message });
    const texts = [
      "Eval cell detached-cell detached and is running in the js kernel (0 other live cells).",
      "Command running in background with ID: bash_2\n\nfirst line",
      "Command running in background with ID: bash_20",
    ];
    const toolResults = calls.map((call, index) => {
      send({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
      const result = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: texts[index] }],
        ...(call.id === "background-launch"
          ? {
              details: {
                toolCalls: [
                  {
                    name: "bash",
                    ok: true,
                    durationMs: 1,
                    callId: "nested-launch",
                    args: { command: "echo nested", run_in_background: true },
                    resultPreview: "Command running in background with ID: bash_2 first line",
                  },
                ],
              },
            }
          : {}),
        isError: false,
        timestamp: 2100,
      };
      record("message", { message: result }, 2100);
      send({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result, isError: false });
      return result;
    });
    send({ type: "turn_end", message, toolResults });
    send({ type: "agent_end" });
    active = undefined;
    send({ type: "agent_idle" });
    return;
  }
  if (cmd.message === "nested-eval" || cmd.message === "nested-final") {
    // Frame shapes: raw RPC capture of installed omo-ai 5.1.33 / senpi runtime, 2026-10-17.
    // Nested calls have no execution frames of their own; previews arrive after each call finishes.
    nestedEntries = readFileSync(new URL("./eval-nested.jsonl", import.meta.url), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    const message = nestedEntries.find((entry) => entry.id === "nested-assistant").message;
    send({ type: "message_start", message, clientMessageId: cmd.clientMessageId });
    for (const [contentIndex, block] of message.content.entries()) {
      send({
        type: "message_update",
        assistantMessageEvent:
          block.type === "toolCall"
            ? { type: "toolcall_end", contentIndex, toolCall: block }
            : { type: "text_end", contentIndex, content: block.text },
      });
    }
    record("message", { message }, 2000);
    send({ type: "message_end", message });
    const args = message.content[1].arguments;
    send({ type: "tool_execution_start", toolCallId: "eval-parent", toolName: "eval", args });
    if (cmd.message === "nested-eval") {
      const result = nestedEntries.find((entry) => entry.id === "nested-result").message;
      const partialResult = {
        content: [{ type: "text", text: "1/1 cells running\n[1] js Nested calls running" }],
        details: {
          ...result.details,
          durationMs: 0,
          toolCallCount: 2,
          toolCalls: result.details.toolCalls.slice(0, 2),
          cells: result.details.cells.map((cell) => ({ ...cell, status: "running", output: "", durationMs: 0 })),
        },
      };
      for (let update = 0; update < 2; update++)
        send({ type: "tool_execution_update", toolCallId: "eval-parent", toolName: "eval", args, partialResult });
    }
    return;
  }
  if (cmd.message === "interrupted-work") {
    const message = {
      role: "assistant",
      content: [{ type: "toolCall", id: "checkpoint-tool", name: "bash", arguments: { command: "echo checkpoint" } }],
      provider: "fake",
      model: "served",
      timestamp: 1100,
      stopReason: "toolUse",
    };
    send({ type: "message_start", message, clientMessageId: cmd.clientMessageId });
    record("message", { message });
    send({ type: "message_end", message, clientMessageId: cmd.clientMessageId });
    const toolResult = {
      role: "toolResult",
      toolCallId: "checkpoint-tool",
      toolName: "bash",
      content: [{ type: "text", text: "checkpoint\n" }],
      isError: false,
      timestamp: 1200,
    };
    record("message", { message: toolResult });
    send({ type: "turn_end", message, toolResults: [toolResult] });
    assistant("toolUse", cmd);
    return;
  }
  if (cmd.message === "hold") {
    send({
      type: "message_start",
      message: { role: "assistant", provider: "fake", model: "served" },
      clientMessageId: cmd.clientMessageId,
    });
    send({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_end",
        contentIndex: 0,
        toolCall: { id: "held-tool", name: "bash", arguments: { command: "hold" } },
      },
    });
    return;
  }
  if (cmd.message === "steps") assistant("toolUse", cmd);
  assistant(
    ["error", "aborted", "length", "pending", "deferred"].includes(cmd.message) ? cmd.message : "stop",
    cmd,
    cmd.message !== "no-usage",
  );
  send({ type: "agent_end" });
  active = undefined;
  send({ type: "agent_idle" });
  if (cmd.message === "auto-compaction") {
    const firstKeptEntryId = entries.find((entry) => entry.type === "message")?.id ?? "none";
    const result = { summary: "Auto summary", firstKeptEntryId, tokensBefore: 1234 };
    send({ type: "compaction_start", reason: "overflow" });
    record("compaction", result, Date.now());
    send({ type: "compaction_end", reason: "overflow", result, aborted: false, willRetry: false });
  }
};
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const cmd = JSON.parse(line);
    commands.push(cmd);
    let data = {};
    let success = true;
    let error = "admission refused";
    const cancelCompaction = () => {
      send({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
      success = false;
      error = "Compaction cancelled";
    };
    if (cmd.type === "get_state") {
      data = {
        sessionId,
        sessionFile,
        cwd: process.cwd(),
        sessionName: name,
        model: { provider: "fake", id: "served" },
        thinkingLevel,
        isStreaming: !!active,
      };
      // OmO's goal session_start hook queues a turn after get_state's idle snapshot.
      // core/extensions/builtin/goal/index.js and lifecycle-helpers.js (2026-10-20).
      if (resumeTurn !== undefined) {
        active = { message: "native resume", clientMessageId: "native-resume" };
        if (resumeTurn === "descendant")
          record("custom_message", {
            customType: "goal-continuation",
            content: "Continue the active goal",
            display: false,
          });
        resumeTurn = undefined;
        send({ type: "agent_start" });
      }
    }
    // Real OmO appends the change as a tree entry on the active branch.
    if (cmd.type === "set_thinking_level") {
      thinkingLevel = cmd.level;
      record("thinking_level_change", { thinkingLevel });
      send({ type: "thinking_level_changed", level: thinkingLevel });
    }
    // OmO modes/rpc/connection-handler.js: get_entries accepts an exclusive `since` entry
    // and returns `not_found` when another client's append is absent from this runtime.
    if (cmd.type === "get_entries") {
      const index = cmd.since === undefined ? -1 : entries.findIndex((entry) => entry.id === cmd.since);
      if (cmd.since !== undefined && index === -1) {
        send({
          type: "response",
          id: cmd.id,
          command: cmd.type,
          success: false,
          error: `Entry not found: ${cmd.since}`,
          errorCode: "not_found",
        });
        return;
      }
      data = { entries: entries.slice(index + 1), leafId: leaf };
    }
    if (cmd.type === "append_session_entry") record(cmd.entry.type, cmd.entry);
    if (cmd.type === "switch_session") {
      entries = readFileSync(cmd.sessionPath, "utf8").trim().split("\n").map(JSON.parse).slice(1);
      leaf = entries.at(-1)?.id ?? null;
      data = { cancelled: false };
    }
    if (cmd.type === "navigate_tree") {
      // core/agent-session.js navigateTree rejects even a no-op navigation while streaming.
      if (active) {
        send({
          type: "response",
          id: cmd.id,
          command: cmd.type,
          success: false,
          error: "Wait for the current response to finish before navigating the session tree.",
          errorCode: "streaming",
        });
        return;
      }
      const entry = entries.find((entry) => entry.id === cmd.targetId);
      success = entry !== undefined;
      if (entry) {
        leaf = cmd.intent === "resume" || entry.message?.role !== "user" ? entry.id : entry.parentId;
        data = { cancelled: false, leafId: leaf };
      }
    }
    if (cmd.type === "inspect")
      data = {
        commands,
        active: active?.clientMessageId,
        capabilities: [process.env.OMO_RPC_CLIENT_CAPABILITIES, process.env.SENPI_RPC_CLIENT_CAPABILITIES],
      };
    if (cmd.type === "set_session_name" || cmd.type === "native_title") {
      name = cmd.name;
      record("session_info", { name });
      send({ type: "session_info_changed", name });
    }
    if (cmd.type === "release") {
      if (active) assistant("stop", active);
      active = undefined;
      for (const next of queued.splice(0)) start(next);
      send({ type: "agent_end" });
      send({ type: "agent_idle" });
    }
    if (cmd.type === "send_custom_message") {
      // OmO persists a custom_message entry, then emits message_start/message_end
      // (senpi/dist/core/agent-session.js:6408-6418).
      const message = {
        role: "custom",
        customType: cmd.customType,
        content: cmd.content,
        display: cmd.display,
        details: cmd.details,
        timestamp: Date.now(),
      };
      record(
        "custom_message",
        {
          customType: message.customType,
          content: message.content,
          display: message.display,
          details: message.details,
        },
        message.timestamp,
      );
      send({ type: "message_start", message });
      send({ type: "message_end", message });
    }
    if (cmd.type === "nested_finish" && nestedEntries) {
      const result = nestedEntries.find((entry) => entry.id === "nested-result").message;
      const sibling = nestedEntries.find((entry) => entry.id === "sibling-result").message;
      if (cmd.via !== "turn") {
        const { details, ...withoutDetails } = result;
        send({
          type: "tool_execution_end",
          toolCallId: result.toolCallId,
          toolName: result.toolName,
          result: cmd.via === "late" ? withoutDetails : result,
          isError: false,
        });
      }
      record("message", { message: result }, 12000);
      record("message", { message: sibling }, 12001);
      send({ type: "turn_end", toolResults: [result, sibling] });
      assistant("stop", active);
      active = undefined;
      nestedEntries = undefined;
      send({ type: "agent_end" });
      send({ type: "agent_idle" });
    }
    // Replays an arbitrary agent frame, e.g. an extension_event OmO would publish.
    if (cmd.type === "emit") send(cmd.frame);
    // Detached eval cells as senpi-codemode answers eval_cells.list/peek/stop
    // (senpi-codemode/src/extension/eval-cells-rpc.ts, omo-ai 5.1.33); `set_eval_cells` seeds them.
    if (cmd.type === "set_eval_cells") evalCells = cmd.cells;
    if (cmd.type === "eval_cells.list") {
      if (evalCells === undefined) {
        success = false;
        error = "Eval cell controls are unavailable in this session";
      } else data = evalCells.map(({ outputTail: _tail, ...cell }) => cell);
    }
    if (cmd.type === "eval_cells.peek" || cmd.type === "eval_cells.stop") {
      const cell = evalCells?.find((candidate) => candidate.cellId === cmd.cellId);
      if (cell === undefined) {
        send({
          type: "response",
          id: cmd.id,
          command: cmd.type,
          success: false,
          error: `Unknown eval cell: ${cmd.cellId}`,
          errorCode: "eval_cell_not_found",
        });
        return;
      }
      if (cmd.type === "eval_cells.stop") cell.state = "cancelled";
      data = { ...cell, outputTail: (cell.outputTail ?? "").slice(-(cmd.tailBytes ?? 8192)) };
    }
    if (cmd.type === "extension_request" && cmd.name === "goal_continuation_fire_now") firedGoal++;
    if (cmd.type === "inspect" && data !== undefined) data = { ...data, firedGoal };
    if (cmd.type === "background_notification") {
      // Raw RPC capture of installed omo-ai 5.1.33 / senpi runtime, 2026-10-17: the custom message
      // frames carry no entry ID and OmO persists the entry without any entry_appended frame.
      const fields = { customType: cmd.customType, content: cmd.content, display: false };
      const timestamp = cmd.timestamp ?? 3000;
      const message = { role: "custom", ...fields, timestamp };
      send({ type: "message_start", message });
      send({ type: "message_end", message });
      record("custom_message", { ...fields, id: cmd.entryID }, timestamp);
    }
    if (cmd.type === "exit") process.exit(3);
    if (cmd.type === "inject") {
      if (cmd.message === "interrupted-work") start(cmd);
      else {
        const injected = { message: cmd.message };
        user(injected);
        assistant("stop", injected);
      }
    }
    if (cmd.type === "compact") {
      // OmO: compaction_start, persisted entry, compaction_end with the result, then the reply.
      send({ type: "compaction_start", reason: "manual" });
      // A session with no compactable history still emits a failed end before rejecting
      // (senpi/dist/core/agent-session.js:7967-7992).
      if (!entries.some((entry) => entry.type === "message")) {
        send({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
        send({
          type: "response",
          id: cmd.id,
          command: cmd.type,
          success: false,
          error: "Nothing to compact (session too small)",
        });
        return;
      }
      // Extension compaction feedback can emit partial summary fragments before compaction_end
      // (senpi/dist/core/agent-session.js:8150-8160).
      if (process.env.ANTECHAMBER_TEST_COMPACT_PROGRESS === "1")
        send({
          type: "compaction_progress",
          reason: "manual",
          delta: "native summary fragment",
          text: "native summary fragment",
        });
      if (process.env.ANTECHAMBER_TEST_HOLD_COMPACT === "1") {
        heldCompact = cmd;
        return;
      }
      if (connectingMcp > 0) {
        connectMcp();
        cancelCompaction();
      } else if (cancelledCompacts > 0) {
        cancelledCompacts--;
        cancelCompaction();
      }
    }
    if (cmd.type === "compact" && success) {
      const firstKeptEntryId = entries.find((e) => e.type === "message")?.id ?? "none";
      record("compaction", { summary: "Summary of earlier work", firstKeptEntryId, tokensBefore: 1234 }, 3000);
      data = { summary: "Summary of earlier work", firstKeptEntryId, tokensBefore: 1234 };
      send({ type: "compaction_end", reason: "manual", result: data, aborted: false, willRetry: false });
    }
    if (cmd.type === "abort" && heldCompact) {
      cancelCompaction();
      send({ type: "response", id: heldCompact.id, command: "compact", success, error });
      heldCompact = undefined;
      success = true;
    }
    if (cmd.type === "prompt") {
      if (active && !cmd.streamingBehavior) return;
      if (cmd.message === "reject") success = false;
      else if (active) {
        queued.push(cmd);
        record("custom", {
          customType: "rpc_client_message_admission",
          data: {
            durableSessionId: sessionId,
            clientMessageId: cmd.clientMessageId,
            state: "queued",
            disposition: "queued",
            prepared: { text: cmd.message, mode: cmd.streamingBehavior, enqueueOrder: queued.length },
          },
        });
        data = { disposition: "queued" };
      } else {
        start(cmd);
        data = { disposition: "started" };
      }
    }
    if (cmd.type === "get_loaded_surfaces" && process.env.ANTECHAMBER_TEST_CONNECTING_MCP !== undefined)
      data = {
        mcpServers: Array.from({ length: mcpTotal }, (_, index) => ({
          name: `mcp${index}`,
          status: index < connectingMcp ? "connecting" : "connected",
        })),
      };
    send({
      type: "response",
      id: cmd.id,
      command: cmd.type,
      success,
      data,
      ...(!success ? { error } : {}),
    });
    // The next server finishes connecting while the adapter waits.
    if (cmd.type === "get_loaded_surfaces" && connectingMcp > 0) connectMcp();
  })
  .on("close", () => process.exit(0));
