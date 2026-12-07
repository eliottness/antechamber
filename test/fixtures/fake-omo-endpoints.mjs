#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// A revived agent resumes the session file it is given (`--session`), as OmO does.
const sessionArg = process.argv.indexOf("--session");
const resumedFile =
  sessionArg >= 0 && existsSync(process.argv[sessionArg + 1]) ? process.argv[sessionArg + 1] : undefined;
const resumed =
  resumedFile === undefined
    ? []
    : readFileSync(resumedFile, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line));
const sessionId = resumed[0]?.id ?? randomUUID();
const sessionFile = resumedFile ?? join(process.cwd(), `fake-endpoints-${sessionId}.jsonl`);
const noSession = process.argv.includes("--no-session");
let leaf = resumed.at(-1)?.type === "session" ? undefined : resumed.at(-1)?.id;
let rejectedInstructions = false;
let selectedModel = { provider: "fake", id: "fake-model" };
// Startup overrides initialize agent state without writing defaults (senpi dist/cli/args.js:93-104,
// main.js:561-576, core/sdk.js:125,292-298). set_model below deliberately does persist them.
const providerArg = process.argv.indexOf("--provider");
const modelArg = process.argv.indexOf("--model");
if (providerArg !== -1 && modelArg !== -1)
  selectedModel = { provider: process.argv[providerArg + 1], id: process.argv[modelArg + 1] };
let timestamp = Date.now();
let hasPrompt = false;
let pendingBash;
let holdEntries = false;
let pendingEntries;
let failNextEntries = false;
// A turn the test holds open (`fixture-turn-held`), and the triggered sends OmO steered into it. OmO stores queued
// input and restores it after a restart, to ride the next turn (core/lifecycle-session-binding.js), so it is kept
// beside the session file.
let streaming = false;
const steeredFile = `${sessionFile}.steered.json`;
const steered = existsSync(steeredFile) ? JSON.parse(readFileSync(steeredFile, "utf8")) : [];
const keepSteered = () => writeFileSync(steeredFile, JSON.stringify(steered));
/** A turn takes the steered input: OmO stores each message and the loop announces it. */
function takeSteered() {
  if (steered.length === 0) return [];
  const taken = steered.splice(0).map((message) => {
    const entry = { ...message, id: randomUUID(), parentId: leaf, timestamp: timestamp++ };
    leaf = entry.id;
    entries.push(entry);
    appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
    send({ type: "message_start", message: { ...entry, role: "custom" } });
    send({ type: "message_end", message: { ...entry, role: "custom" } });
    return entry;
  });
  keepSteered();
  return taken;
}
let compactions = 0;
const entries = resumed.slice(1);
const generationLog = (event) => {
  if (noSession && process.env.FAKE_OMO_GENERATION_LOG)
    appendFileSync(process.env.FAKE_OMO_GENERATION_LOG, `${JSON.stringify({ event, pid: process.pid })}\n`);
};
generationLog("spawn");
process.on("exit", () => generationLog("exit"));
// Subscribe before looking for the release; a file created before watch delivery is still a release (issue #95).
// Replies held until the test sends the `echo RELEASE_HELD` bash control; the release is sticky, so a control that
// arrives first releases a later hold at once. It goes over RPC because fs.watch can miss a file made right after it.
const held = [];
let heldReleased = false;
function hold(action) {
  if (heldReleased) action();
  else held.push(action);
}
function released(action) {
  const path = join(process.cwd(), "release-generation");
  let done = false;
  const check = () => {
    if (done || !existsSync(path)) return;
    done = true;
    watcher.close();
    action();
  };
  const watcher = watch(process.cwd(), check);
  check();
}
if (process.env.FAKE_OMO_SPAWN_LOG) appendFileSync(process.env.FAKE_OMO_SPAWN_LOG, `${process.pid}\n`);
const catalogState = () => {
  const file = join(process.cwd(), ".catalog-state.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
};

if (!noSession && resumedFile === undefined) {
  writeFileSync(
    sessionFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      cwd: process.cwd(),
      timestamp: new Date().toISOString(),
    })}\n`,
  );
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function reply(command, success, data, error) {
  send({
    type: "response",
    id: command.id,
    command: command.type,
    success,
    ...(data !== undefined ? { data } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

function recordMessage(role, text, plain = false, clientMessageId = undefined) {
  const entry = {
    type: "message",
    id: randomUUID(),
    parentId: leaf,
    timestamp: timestamp++,
    message: {
      role,
      // pi also stores plain-string content (extensions, append_user_message).
      content: plain ? text : [{ type: "text", text }],
      provider: "fake",
      model: "fake-model",
      ...(clientMessageId === undefined ? {} : { clientMessageId }),
    },
  };
  leaf = entry.id;
  entries.push(entry);
  if (!noSession) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  return entry.message;
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const command = JSON.parse(line);
  switch (command.type) {
    case "get_state":
      reply(command, true, {
        model:
          process.env.FAKE_THINKING_LEVEL === undefined
            ? selectedModel
            : {
                provider: "fake",
                id: "fake-model",
                reasoning: true,
                supportedThinkingLevels: ["low", "medium", "high"],
              },
        ...(process.env.FAKE_THINKING_LEVEL === undefined ? {} : { thinkingLevel: process.env.FAKE_THINKING_LEVEL }),
        sessionId,
        sessionFile,
        isStreaming: false,
      });
      return;
    case "get_available_models":
      reply(command, true, { models: catalogState().models ?? [] });
      return;
    case "get_entries":
      if (failNextEntries) {
        failNextEntries = false;
        reply(command, false, undefined, "fixture fails this history read");
        return;
      }
      if (holdEntries && noSession) {
        // The release let the turn finish; hold this separate RPC until the test cancels the agent.
        generationLog("read");
        return;
      }
      if (holdEntries) {
        pendingEntries = command;
        send({ type: "fixture_entries_pending" });
        return;
      }
      reply(command, true, { entries, leafId: leaf ?? null });
      return;
    case "get_commands":
      reply(command, true, {
        commands: catalogState().commands ?? [
          { name: "fixture", description: "Fixture command", template: "Original template" },
        ],
      });
      return;
    case "prompt": {
      const text = command.message;
      hasPrompt = true;
      if (text === "fixture-generation-fail") {
        reply(command, false, undefined, "Generation refused");
        return;
      }
      // OmO's prompt ack is gated by preflightResult, separately from agent_start/completion:
      // senpi dist/modes/rpc/client-input-handler.js:38-72; connection-handler.js:987-995.
      // Hold that ack after agent_start to reproduce the reviewer's pending admission.
      if (text === "fixture-generation-admission") {
        send({ type: "agent_start" });
        released(() => {
          reply(command, true, {});
          send({ type: "agent_end" });
        });
        generationLog("admission");
        return;
      }
      if (text === "fixture-generation-startup") {
        released(() => {
          reply(command, true, {});
          send({ type: "agent_end" });
        });
        generationLog("startup");
        return;
      }
      // A turn held open until the test releases it; a triggered send meanwhile is steered into it, as OmO does
      // (core/agent-session.js `sendCustomMessage`), and stays queued until a turn takes it.
      if (text === "fixture-turn-held") {
        streaming = true;
        // The loop announces the prompt it runs (pi-agent-core agent-loop.js `runAgentLoop`).
        const user = recordMessage("user", text, false, command.clientMessageId);
        send({ type: "agent_start" });
        send({ type: "message_start", message: user, clientMessageId: command.clientMessageId });
        send({ type: "message_end", message: user, clientMessageId: command.clientMessageId });
        reply(command, true, {});
        hold(() => {
          streaming = false;
          send({ type: "agent_end" });
          // The agent drains queued steers after the run's end, in a run of their own (pi-agent-core agent.js).
          if (steered.length > 0) {
            send({ type: "agent_start" });
            for (const entry of takeSteered()) {
              const assistant = recordMessage("assistant", `continued: ${entry.content?.[0]?.text ?? ""}`);
              send({ type: "message_start", message: assistant });
              send({
                type: "message_update",
                assistantMessageEvent: { type: "text_end", contentIndex: 0, content: assistant.content[0].text },
              });
              send({ type: "message_end", message: assistant });
            }
            send({ type: "agent_end" });
          }
          send({ type: "agent_idle" });
        });
        return;
      }
      if (text === "fixture-generation-running" || text === "fixture-generation-read") {
        send({ type: "agent_start" });
        reply(command, true, {});
        recordMessage("assistant", "finished generation");
        holdEntries = text === "fixture-generation-read";
        released(() => send({ type: "agent_end" }));
        generationLog("running");
        return;
      }
      // OmO can acknowledge a follow-up admission before its queued turn begins
      // (installed omo-task.js:2, rpc_client_message_admission).
      if (text === "fixture-hold-input") {
        const entry = {
          type: "custom",
          id: randomUUID(),
          parentId: leaf,
          timestamp: timestamp++,
          customType: "rpc_client_message_admission",
          data: {
            durableSessionId: sessionId,
            clientMessageId: command.clientMessageId,
            state: "queued",
            disposition: "queued",
            prepared: { text, mode: command.streamingBehavior, enqueueOrder: 1 },
          },
        };
        entries.push(entry);
        leaf = entry.id;
        appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
        reply(command, true, { disposition: "queued" });
        return;
      }
      if (text === "/notify-fixture") {
        send({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message: "Print-only command output",
          notifyType: "info",
        });
        reply(command, true, { disposition: "handled" });
        return;
      }
      if (text.startsWith("/impeccable")) {
        send({
          type: "response",
          id: command.id,
          command: command.type,
          success: false,
          error:
            'Unknown command /impeccable. Did you mean /skill:impeccable? Resend with "unknownCommandAsText": true to send it as text.',
          errorCode: "unknown_command",
          errorData: { command: "impeccable", suggestions: ["skill:impeccable"], reason: "unknown" },
        });
        return;
      }
      if (text === "/fixture") {
        recordMessage("assistant", "Slash command output without agent events");
        reply(command, true, {});
        return;
      }
      send({ type: "agent_start" });
      // Input OmO restored after a restart rides this turn.
      takeSteered();
      // OmO stores the prompt's clientMessageId on its user message (observed in a real session file, 2026-11-19).
      recordMessage("user", text, text.startsWith("plain-content:"), command.clientMessageId);
      const assistant = recordMessage(
        "assistant",
        text === "fixture-generation-model" ? `${selectedModel.provider}/${selectedModel.id}` : `reply: ${text}`,
      );
      send({ type: "message_start", message: assistant });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: assistant.content[0].text },
      });
      send({ type: "message_end", message: assistant });
      send({ type: "agent_end" });
      send({ type: "agent_idle" });
      reply(command, true, {});
      return;
    }
    case "compact":
      if (!hasPrompt) {
        reply(command, false, undefined, "Nothing to compact (session too small)");
        return;
      }
      compactions++;
      if (process.env.FAKE_OMO_BROKEN_V2_COMPACT === "1" && compactions === 2) {
        reply(command, true, true);
        return;
      }
      recordMessage("assistant", `Compacted summary ${compactions}`);
      if (entries.some((entry) => entry.customType === "antechamber.instructions")) {
        // OmO appends a compaction entry that keeps the newest turn (from its last user message) after the summary.
        const kept = entries.findLast((entry) => entry.type === "message" && entry.message?.role === "user")?.id;
        const compaction = {
          type: "compaction",
          id: randomUUID(),
          parentId: leaf,
          timestamp: timestamp++,
          summary: `Compacted summary ${compactions}`,
          firstKeptEntryId: kept,
        };
        leaf = compaction.id;
        entries.push(compaction);
        appendFileSync(sessionFile, `${JSON.stringify(compaction)}\n`);
        send({ type: "compaction_start", reason: "manual" });
        send({
          type: "compaction_end",
          reason: "manual",
          aborted: false,
          result: {
            summary: `Compacted summary ${compactions}`,
            firstKeptEntryId: entries.find((entry) => entry.type === "message")?.id,
          },
        });
      }
      reply(command, true, true);
      return;
    case "bash": {
      if (command.command === "fixture-reload-pending") holdEntries = true;
      // A test control, not a command: it changes nothing in the conversation.
      if (command.command === "echo RELEASE_HELD") {
        heldReleased = true;
        for (const action of held.splice(0)) action();
        reply(command, true, { output: "", exitCode: 0, cancelled: false, truncated: false });
        return;
      }
      if (command.command === "echo RELEASE_ENTRIES") {
        holdEntries = false;
        if (pendingEntries !== undefined) {
          reply(pendingEntries, true, { entries, leafId: leaf ?? null });
          pendingEntries = undefined;
        }
      }
      // An OmO `user_bash` extension may answer without an exit code (core/extensions/runner.js); JSONL drops it.
      if (command.command === "fixture-unknown-exit") {
        const entry = {
          type: "message",
          id: randomUUID(),
          parentId: leaf,
          timestamp: timestamp++,
          message: {
            role: "bashExecution",
            command: command.command,
            output: "done",
            cancelled: false,
            truncated: false,
          },
        };
        leaf = entry.id;
        entries.push(entry);
        if (!noSession) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
        reply(command, true, { output: "done", cancelled: false, truncated: false });
        return;
      }
      if (command.command === "fixture-cancelled") {
        reply(command, true, { output: "", cancelled: true, truncated: false });
        return;
      }
      // Real OmO records a user shell as a bashExecution entry (agent-session.js executeBash), which history binds to
      // the shell's card; `fixture-run <text>` prints <text> and exits 0.
      // `fixture-run-refresh-fails <text>` runs like `fixture-run`, then fails the history read that follows.
      if (command.command.startsWith("fixture-run-refresh-fails ")) failNextEntries = true;
      if (command.command.startsWith("fixture-run ") || command.command.startsWith("fixture-run-refresh-fails ")) {
        const result = {
          output: command.command.slice(command.command.indexOf(" ") + 1),
          exitCode: 0,
          cancelled: false,
          truncated: false,
        };
        const entry = {
          type: "message",
          id: randomUUID(),
          parentId: leaf,
          timestamp: timestamp++,
          message: { role: "bashExecution", command: command.command, ...result },
        };
        leaf = entry.id;
        entries.push(entry);
        if (!noSession) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
        reply(command, true, result);
        return;
      }
      // Real OmO streams user bash output as bash_execution_update frames, keyed by the request's executionId,
      // before the reply (agent-session.js executeBash; RPC probe 2026-10-28).
      if (command.command === "fixture-login") {
        send({
          type: "bash_execution_update",
          id: command.executionId,
          delta: "Open https://login.example.test/device\n",
        });
        send({ type: "bash_execution_update", id: "another-shell", delta: "NOT_THIS_SHELL\n" });
        send({ type: "bash_execution_update", id: command.executionId, delta: "Waiting for login...\n" });
      }
      // Repetitive output larger than the adapter's live tail: three increments of 72 KiB.
      if (command.command === "fixture-progress")
        for (let chunk = 0; chunk < 3; chunk++)
          send({ type: "bash_execution_update", id: command.executionId, delta: "progress\n".repeat(8192) });
      if (
        command.command === "sleep 600" ||
        command.command === "sleep 600 late" ||
        command.command === "fixture-login" ||
        command.command === "fixture-progress"
      ) {
        pendingBash = command;
        send({ type: "fixture_bash_pending" });
        return;
      }
      if (command.command === "echo RELEASE_LATE" && pendingBash !== undefined) {
        reply(pendingBash, true, { output: "STALE_SUCCESS", exitCode: 0, cancelled: false, truncated: false });
        pendingBash = undefined;
      }
      const match = command.command.match(/^exit\s+(\d+)$/);
      recordMessage("assistant", `Persisted shell output: ${command.command}`);
      reply(command, true, {
        output: "SHELL_OUTPUT",
        exitCode: match ? Number(match[1]) : 0,
        cancelled: false,
        truncated: false,
      });
      return;
    }
    case "abort_bash":
      send({ type: "fixture_abort_bash" });
      if (
        pendingBash !== undefined &&
        (pendingBash.command === "sleep 600" ||
          pendingBash.command === "fixture-login" ||
          pendingBash.command === "fixture-progress")
      ) {
        const bash = pendingBash;
        pendingBash = undefined;
        // OmO records a stopped command with what it printed (core/agent-session.js executeBash, bash-executor.js).
        const output =
          bash.command === "fixture-login" ? "Open https://login.example.test/device\nWaiting for login...\n" : "";
        if (bash.command === "fixture-login") {
          const entry = {
            type: "message",
            id: randomUUID(),
            parentId: leaf,
            timestamp: timestamp++,
            message: { role: "bashExecution", command: bash.command, output, cancelled: true, truncated: false },
          };
          leaf = entry.id;
          entries.push(entry);
          if (!noSession) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
        }
        reply(bash, true, { output, cancelled: true, truncated: false });
      }
      reply(command, true, true);
      return;
    case "abort":
      // OmO clears queued input only when asked (modes/rpc/effect-commands.js `clearQueue`).
      if (command.clearQueue === true) {
        steered.length = 0;
        keepSteered();
      }
      reply(command, true, true);
      return;
    case "set_model":
      // OmO's get_state reports the session's selected model after set_model (senpi core/agent-session.js setModel).
      selectedModel = { provider: command.provider, id: command.modelId };
      // OmO persists even with --no-session: dist/modes/rpc/effect-commands.js:218 ->
      // core/agent-session.js:6913-6914,7338-7339. This file stands in for shared model settings.
      if (process.env.FAKE_OMO_DEFAULT_MODEL)
        writeFileSync(process.env.FAKE_OMO_DEFAULT_MODEL, JSON.stringify(selectedModel));
      reply(command, true, { provider: command.provider, id: command.modelId });
      return;
    case "send_custom_message": {
      // Idle OmO with triggerTurn:false appends the message to the conversation without a turn. With triggerTurn:true
      // it appends it, runs the agent on it and answers when that turn ends (senpi 2026.11.23 core/agent-session.js
      // `sendCustomMessage`: "Not streaming + triggerTurn: appends to state/session, starts new turn").
      if (command.triggerTurn !== false && command.triggerTurn !== true) {
        reply(command, false, undefined, "fixture only admits context without a turn");
        return;
      }
      const text = command.content?.[0]?.text ?? "";
      if (text === "fixture-reject-context") {
        reply(command, false, undefined, "fixture rejects this context");
        return;
      }
      // The same refusal, held until the test releases it.
      if (text === "fixture-reject-context-held") {
        hold(() => reply(command, false, undefined, "fixture rejects this context"));
        return;
      }
      if (command.triggerTurn === true && streaming) {
        steered.push({
          type: "custom_message",
          customType: command.customType,
          content: command.content,
          display: command.display,
          details: command.details,
        });
        keepSteered();
        reply(command, true, {});
        return;
      }
      // An unrelated turn starts; once the test releases it, it ends and OmO refuses this send.
      if (command.triggerTurn === true && text === "fixture-start-then-refuse") {
        send({ type: "agent_start" });
        hold(() => {
          send({ type: "agent_end" });
          send({ type: "agent_idle" });
          reply(command, false, undefined, "fixture refuses this continuation");
        });
        return;
      }
      if (
        command.customType === "antechamber.instructions" &&
        process.env.FAKE_OMO_REJECT_INSTRUCTIONS === "once" &&
        !rejectedInstructions
      ) {
        rejectedInstructions = true;
        reply(command, false, undefined, "fixture rejects instruction context");
        return;
      }
      const entry = {
        type: "custom_message",
        id: randomUUID(),
        parentId: leaf,
        timestamp: timestamp++,
        customType: command.customType,
        content: command.content,
        display: command.display,
        details: command.details,
      };
      leaf = entry.id;
      entries.push(entry);
      appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
      if (command.triggerTurn !== true) {
        reply(command, true, {});
        return;
      }
      const assistant = recordMessage("assistant", `continued: ${text}`);
      // The loop announces its input messages first (pi-agent-core agent-loop.js runAgentLoop).
      send({ type: "agent_start" });
      send({ type: "message_start", message: { ...entry, role: "custom" } });
      send({ type: "message_end", message: { ...entry, role: "custom" } });
      const finishTurn = () => {
        send({ type: "message_start", message: assistant });
        send({
          type: "message_update",
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: assistant.content[0].text },
        });
        send({ type: "message_end", message: assistant });
        send({ type: "agent_end" });
        send({ type: "agent_idle" });
        reply(command, true, {});
      };
      // A turn held open until the test releases it.
      if (text === "fixture-held-continuation") hold(finishTurn);
      else finishTurn();
      return;
    }
    default:
      reply(command, true, {});
  }
});

input.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
