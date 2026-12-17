/** Pi message/part translation and the live event bridge, with explicit manager services. */

import { randomUUID } from "node:crypto";
import type {
  OCAssistantMessage,
  OCMessageWithParts,
  OCModelRef,
  OCEvent,
  OCSessionStatus,
  OCPart,
  OCTextPart,
  OCReasoningPart,
  OCToolPart,
  OCToolStatePending,
} from "./types.js";
import type { ManagedSession } from "./sessions.js";
import type { PiFileMessage } from "./session-history.js";
import type { SessionStore } from "./session-store.js";
import { evalAgentSession, type SubagentBridge } from "./subagents.js";
import { MONITOR_NOTIFICATION, type MonitorSessions } from "./monitor-sessions.js";
import type { WorkStatusBridge } from "./work-status.js";
import { type OmoShells, terminalShellId } from "./omo-shells.js";
import {
  applyProviderToolResults,
  finishProviderToolParts,
  mapTool,
  nestedToolParts,
  providerToolParts,
  resultText,
  toolFailed,
} from "./tool-map.js";
import { TodoBridge, type TodoUpdated } from "./todo-bridge.js";
import { FALLBACK_NOTICE_PREFIX, readSessionTree, recordTurn } from "./session-tree.js";
import { touchedFiles } from "./session-diff.js";
import { getAgentName } from "./agent-name.js";
import { userMessageModel } from "./thinking-levels.js";
import { debugLog } from "./misc-routes.js";
import { envSetting } from "./config.js";
import { isRecord } from "./guards.js";
import {
  backgroundID,
  backgroundMessage,
  backgroundResult,
  completeBackgroundEval,
  finishToolPart,
  releaseBackground,
  settleBackground,
} from "./background-results.js";

export interface PiUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

export function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

/**
 * pi reports the requested `model` and, once the provider has answered, the
 * concrete `responseModel` it actually served. The latter is the truth.
 */
export function piModelId(responseModel: unknown, model: unknown): unknown {
  return typeof responseModel === "string" && responseModel !== "" ? responseModel : model;
}

export function piStopReason(
  stopReason: string | undefined,
  errorMessage?: string,
): Pick<OCAssistantMessage, "finish" | "error"> {
  switch (stopReason) {
    case "stop":
    case "length":
      return { finish: stopReason };
    case "toolUse":
      return { finish: "tool-calls" };
    case "error":
    case "aborted":
      return {
        finish: "error",
        error: {
          name: stopReason === "aborted" ? "MessageAbortedError" : "UnknownError",
          data: { message: errorMessage ?? (stopReason === "aborted" ? "Cancelled" : "Provider error") },
        },
      };
    default:
      return {};
  }
}

/** A refusal that stopped on a tool call; OmO ends the turn without running its tools (pi-ai utils/stop-details.js). */
function isRefusedToolUse(message: { stopReason?: string; stopDetails?: { type?: string } }): boolean {
  const type = message.stopDetails?.type;
  return message.stopReason === "toolUse" && (type === "refusal" || type === "sensitive");
}

/**
 * The failure a model fallback after this reply names, or undefined for a reply that finished: the replies that end
 * OmO's turn (pi-agent-core assistant-terminal-state.js `shouldTerminateAssistantTurn`). An abort counts: OmO retries
 * none after a user's Stop (core/agent-session.js `_willRetryAfterAgentEnd`), so a fallback after one proves the
 * provider stopped it, and a transport timeout can arrive as an untagged abort (pi-ai utils/retry.js).
 */
export function retriedFailure(message: {
  stopReason?: string;
  errorMessage?: string;
  stopDetails?: { type?: string };
}): string | undefined {
  if (message.stopReason === "error") return message.errorMessage ?? "Provider error";
  if (message.stopReason === "aborted") return message.errorMessage ?? "The provider stopped the reply.";
  if (isRefusedToolUse(message)) return message.errorMessage ?? "The model declined this request.";
  return undefined;
}

/**
 * OmO's model fallback answers a refusal or a provider failure by retrying the reply on the next model of its chain
 * (core/retry-fallback/controller.js `applyCandidate`). OpenChamber shows no error on a reply another reply follows
 * (2.9 components/chat/ChatMessage.tsx `isFollowedByAssistant`), so the failed reply is followed by this row: why it
 * failed and which model retried it. Live it comes from `retry_fallback_applied`, in history from the `model_change`
 * entry with reason `fallback`; its id follows the failed reply's, which keeps it across a restart.
 */
export function fallbackNotice(
  failed: OCAssistantMessage,
  failure: string,
  from: string,
  to: string,
  at: number,
): { info: OCAssistantMessage; parts: OCTextPart[] } {
  const stem = failed.id.replace(/^msg_/, "");
  const id = `${FALLBACK_NOTICE_PREFIX}${stem}`;
  const info: OCAssistantMessage = {
    id,
    sessionID: failed.sessionID,
    role: "assistant",
    time: { created: at, completed: at },
    parentID: failed.parentID,
    modelID: failed.modelID,
    providerID: failed.providerID,
    ...(failed.variant !== undefined ? { variant: failed.variant } : {}),
    mode: failed.mode,
    path: failed.path,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "stop",
  };
  const part: OCTextPart = {
    id: `prt_fallback_${stem}`,
    sessionID: failed.sessionID,
    messageID: id,
    type: "text",
    text: `${failure}\n\nOmO switched from ${from} to ${to} and retried.`,
    time: { start: at, end: at },
  };
  return { info, parts: [part] };
}

export function textOf(content: string | Array<Record<string, unknown>> | undefined): string {
  // pi allows plain-string message content (extensions, append_user_message).
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
}

function newPart(kind: "text" | "reasoning", sessionID: string, messageID: string): OCPart {
  const base = {
    id: id("prt"),
    sessionID,
    messageID,
    text: "",
    time: { start: Date.now() },
  };
  return kind === "text"
    ? ({ ...base, type: "text" } satisfies OCTextPart)
    : ({ ...base, type: "reasoning" } satisfies OCReasoningPart);
}

function applyUsage(msg: OCAssistantMessage, usage: PiUsage | undefined): void {
  if (!usage) return;
  msg.tokens = {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    reasoning: usage.reasoning ?? 0,
    cache: { read: usage.cacheRead ?? 0, write: usage.cacheWrite ?? 0 },
  };
  if (usage.cost?.total !== undefined) msg.cost = usage.cost.total;
}

/**
 * Recompute the session's own spend from its loaded assistant messages. Subagent
 * spend stays on the child sessions: OpenChamber sums the parentID subtree, so
 * folding it in here would count it twice. Returns whether the value changed.
 */
export function syncSessionCost(s: ManagedSession): boolean {
  if (s.messages === undefined) return false;
  let cost = 0;
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  for (const message of s.messages)
    if (message.info.role === "assistant") {
      cost += message.info.cost;
      tokens.input += message.info.tokens.input;
      tokens.output += message.info.tokens.output;
      tokens.reasoning += message.info.tokens.reasoning;
      tokens.cache.read += message.info.tokens.cache.read;
      tokens.cache.write += message.info.tokens.cache.write;
    }
  s.info.tokens = tokens;
  if ((s.info.cost ?? 0) === cost) return false; // absent means zero; avoid no-op updates
  s.info.cost = cost;
  return true;
}

/**
 * An OmO compaction as OpenCode shows one: a user turn holding a `compaction`
 * part (OpenChamber renders it as `/compact`) answered by a `summary` message.
 * IDs derive from the native compaction entry, not its retained boundary:
 * multiple compactions can retain the same entry.
 */
export function compactionMessages(
  s: ManagedSession,
  key: string,
  summary: string,
  created: number,
  model: OCModelRef | undefined,
  thinkingLevel: string | undefined,
): [OCMessageWithParts, OCMessageWithParts] {
  const sessionID = s.info.id;
  const userID = `msg_compaction_${key}`;
  const summaryID = `${userID}_summary`;
  const served = model ?? { providerID: "unknown", modelID: "unknown" };
  return [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        time: { created },
        agent: getAgentName(),
        model: userMessageModel(served, thinkingLevel),
      },
      parts: [{ id: `prt_compaction_${key}`, sessionID, messageID: userID, type: "compaction", auto: false }],
    },
    {
      info: {
        id: summaryID,
        sessionID,
        role: "assistant",
        time: { created, completed: created },
        parentID: userID,
        modelID: served.modelID,
        providerID: served.providerID,
        mode: getAgentName(),
        path: { cwd: s.info.directory, root: s.info.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
        summary: true,
      },
      parts: [
        {
          id: `prt_compaction_${key}_summary`,
          sessionID,
          messageID: summaryID,
          type: "text",
          text: summary,
          time: { start: created, end: created },
        },
      ],
    },
  ];
}

/**
 * The v2 `compaction` record of the completed compaction whose marker is `history[index]`, as the message list shows
 * it: the admitted ID when a compact request named one, else the marker's own.
 */
export function compactionRecord(s: ManagedSession, history: OCMessageWithParts[], index: number) {
  const message = history[index];
  const summary = history[index + 1];
  if (message === undefined || summary?.info.role !== "assistant" || !summary.info.summary) return undefined;
  const entryID = message.info.id.replace(/^msg_compaction_/, "");
  const admittedID =
    Object.keys(s.tree.messageEntries).find(
      (key) => key !== message.info.id && s.tree.messageEntries[key] === entryID,
    ) ?? message.info.id;
  const content = summary.parts.find((part) => part.type === "text");
  return {
    id: admittedID,
    type: "compaction" as const,
    time: { created: s.tree.compactionAdmissions?.[admittedID] ?? message.info.time.created },
    status: "completed" as const,
    reason: s.tree.compactionReasons?.[entryID] ?? "manual",
    summary: content?.type === "text" ? content.text : "",
  };
}

/**
 * Events after which OmO's background work may have started or ended: monitor and wake-source snapshots,
 * tool results that launch work, and the custom messages OmO sends when a background session finishes.
 */
const SHELL_SYNC_EVENTS = new Set([
  "extension_event",
  "tool_execution_end",
  "turn_end",
  "agent_end",
  "agent_idle",
  "message_end",
]);

interface PiEventServices {
  readonly emit: (directory: string, event: OCEvent | TodoUpdated) => void;
  readonly subagents: SubagentBridge;
  readonly monitors: MonitorSessions;
  readonly workStatus: Pick<WorkStatusBridge, "observe">;
  readonly shells: Pick<OmoShells, "sync" | "noteEnding">;
  readonly store: Pick<SessionStore, "update">;
  readonly dirtyDiffs: Set<string>;
  readonly ensureMessages: (s: ManagedSession) => OCMessageWithParts[];
  readonly applyNativeTitle: (s: ManagedSession, value: unknown) => void;
  readonly applyPiModel: (s: ManagedSession, provider: unknown, modelId: unknown) => boolean;
  readonly emitDiff: (s: ManagedSession) => void;
  readonly persistMeta: (s: ManagedSession) => void;
}

/** Translates per-session events; registry and lifecycle operations stay with SessionManager. */
export class PiEventTranslator {
  /** Ended assistant messages whose completion waits on their tools. */
  private awaitingTools = new WeakSet<OCMessageWithParts["info"]>();
  /**
   * Errored assistant messages held open until agent_end says whether OmO retries them. OpenChamber prints a
   * completed message's error as "failed to send message", and v2 cannot retract a `session.step.failed`.
   */
  private heldFailures = new WeakMap<OCMessageWithParts["info"], Pick<OCAssistantMessage, "finish" | "error">>();
  /** Held failures OmO said it retries (`agent_end` `willRetry`), until it says how. */
  private retriedFailures = new WeakSet<OCMessageWithParts["info"]>();
  /** The run's last reply when it failed in a way OmO retries, until the next reply starts or the session settles. */
  private failedAttempts = new WeakMap<ManagedSession, { info: OCAssistantMessage; failure: string }>();

  constructor(private services: PiEventServices) {}

  /** Close dead-runtime UI state before an error or idle event can reach the client. */
  finishInterruptedRun(s: ManagedSession, error: NonNullable<OCAssistantMessage["error"]>): void {
    const now = Date.now();
    s.approvals?.finishTurn();
    for (const part of s.streaming?.parts.values() ?? []) {
      if (part.type === "tool") s.toolByCallId.set(part.callID, part);
      else if (
        (part.type === "text" || part.type === "reasoning") &&
        part.time !== undefined &&
        part.time.end === undefined
      ) {
        part.time.end = now;
        this.emitPart(s, part);
      }
    }
    this.finalizeDanglingTools(s);
    this.services.subagents.finishCalls(s.info.id);
    if (s.streaming !== undefined) {
      const message = s.streaming.message;
      message.finish = "error";
      message.error = error;
      message.time.completed = now;
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: message } });
      this.finishStreaming(s);
    }
    delete s.compactingFromIdle;
    delete s.info.time.compacting;
    // A compaction the run never finished must not stay "running": a later Compact would join it and report
    // success for work that will never happen.
    if (s.compactionID !== undefined) {
      const inputID = s.compactionID;
      const reason = s.compactionReason ?? "manual";
      delete s.compactionID;
      delete s.compactionReason;
      delete s.heldCompactionEnd;
      this.services.emit(s.info.directory, {
        type: "session.compaction.failed",
        properties: {
          sessionID: s.info.id,
          inputID,
          reason,
          error: { name: "CompactionError", data: { message: error.data.message } },
        },
      });
    }
  }

  setStatus(s: ManagedSession, status: OCSessionStatus): void {
    s.status = status;
    this.services.emit(s.info.directory, {
      type: "session.status",
      properties: { sessionID: s.info.id, status },
    });
    if (status.type === "idle") {
      s.info.time.idle = Date.now();
      // Restored as time.idle after a restart, so /view can still accept the watermark a client saw.
      s.tree.lastIdle = s.info.time.idle;
      try {
        this.services.persistMeta(s);
      } catch (error) {
        console.error(`[session] could not save the idle time of ${s.info.id}:`, error);
      }
      const last = s.messages?.findLast(
        (message) => message.info.role === "assistant" && !message.info.id.startsWith("msg_background_"),
      );
      s.info.outcome =
        s.interruptRequested || (last?.info.role === "assistant" && last.info.error?.name === "MessageAbortedError")
          ? "interrupted"
          : last?.info.role === "assistant" && last.info.finish === "error"
            ? "failed"
            : "succeeded";
      this.services.emit(s.info.directory, { type: "session.idle", properties: { sessionID: s.info.id } });
    }
  }

  emitPart(s: ManagedSession, part: OCPart, delta?: string): void {
    this.services.emit(s.info.directory, {
      type: "message.part.updated",
      properties: delta === undefined ? { part } : { part, delta },
    });
  }

  deliverInput(s: ManagedSession, messageID: string, created?: number): void {
    this.services.emit(s.info.directory, {
      type: "session.inbox.delivered",
      properties: { sessionID: s.info.id, inboxID: messageID, ...(created !== undefined ? { created } : {}) },
    });
    s.inputs?.delete(messageID);
  }

  /** A turn took a continuation OmO had queued, maybe in an agent revived since: the loop announces it with its
   * `details` at `message_end`, when OmO stores it (pi-agent-core agent-loop.js `runAgentLoop`). */
  private deliverQueued(s: ManagedSession, message: unknown): void {
    if (!isRecord(message) || message.role !== "custom" || !isRecord(message.details)) return;
    const id = message.details.messageID;
    if (typeof id !== "string" || s.tree.queuedInputs?.[id] === undefined) return;
    delete s.tree.queuedInputs[id];
    this.deliverInput(s, id);
  }

  private reconcileUser(s: ManagedSession, ev: Record<string, unknown>): boolean {
    const message = ev.message as PiFileMessage | undefined;
    if (message?.role !== "user") return false;
    const text = textOf(message.content);
    const correlated = typeof ev.clientMessageId === "string" ? ev.clientMessageId : message.clientMessageId;
    const pending =
      correlated ?? [...(s.inputs ?? [])].find(([, input]) => !input.delivered && input.text === text)?.[0];
    const messageID = pending ?? (ev.type === "message_end" ? s.activeUserMessageID : undefined) ?? id("msg");
    let user = this.services.ensureMessages(s).find((item) => item.info.id === messageID);
    if (user === undefined) {
      user = {
        info: {
          id: messageID,
          sessionID: s.info.id,
          role: "user",
          time: { created: message.timestamp ?? Date.now() },
          agent: getAgentName(),
          model: userMessageModel(s.model ?? { providerID: "unknown", modelID: "unknown" }, s.thinkingLevel),
        },
        parts: [{ id: id("prt"), sessionID: s.info.id, messageID, type: "text", text }],
      };
      s.messages?.push(user);
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: user.info } });
      for (const part of user.parts) this.emitPart(s, part);
      if (pending === undefined) {
        this.services.emit(s.info.directory, {
          type: "session.inbox.enqueued",
          properties: {
            sessionID: s.info.id,
            inboxID: messageID,
            item: { type: "user", delivery: "steer", payload: { text } },
          },
        });
        this.deliverInput(s, messageID);
      }
    }
    s.activeUserMessageID = messageID;
    const input = s.inputs?.get(messageID);
    if (ev.type === "message_start" || (input && !input.delivered)) {
      const messages = s.messages ?? [];
      const boundary = messages.findIndex((item) => item.info.id === s.tree.revert?.messageID);
      const compaction = messages.findLast(
        (item, index) => (boundary < 0 || index < boundary) && item.parts.some((part) => part.type === "compaction"),
      );
      // Optimistic queued prompts can precede compactions that happened before delivery.
      if (compaction) (s.deliveredInputCompactions ??= new Map()).set(messageID, compaction.info.id);
      else s.deliveredInputCompactions?.delete(messageID);
    }
    if (input && !input.delivered) {
      input.delivered = true;
      if (input.accepted) this.deliverInput(s, messageID);
    }
    return true;
  }

  onPiEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    this.services.subagents.wake(s, ev);
    if (envSetting("DEBUG")) {
      const ame = (ev.assistantMessageEvent as { type?: string } | undefined)?.type;
      debugLog(`[pi-event] ${String(ev.type)}${ame ? `/${ame}` : ""} ${JSON.stringify(ev).slice(0, 300)}`);
    }
    if (ev.type === "message_end") this.deliverQueued(s, ev.message);
    switch (ev.type) {
      case "entry_appended":
        this.onTodoEntry(s, ev);
        this.onBackgroundEntry(s, ev.entry, "entry");
        break;
      case "session_info_changed":
        this.services.applyNativeTitle(s, ev.name);
        break;
      case "agent_start":
      case "agent_idle":
      case "agent_end":
      case "auto_retry_start":
      case "retry_fallback_applied":
      case "turn_end":
      case "extension_error":
        this.onLifecycleEvent(s, ev);
        break;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.onToolEvent(s, ev);
        break;
      case "message_start":
      case "message_update":
      case "message_end":
        this.onMessageEvent(s, ev);
        break;
      case "compaction_start":
      case "compaction_progress":
      case "compaction_end":
        this.onCompactionEvent(s, ev);
        break;
      case "extension_event":
        this.services.monitors.observe(s, ev);
        this.services.subagents.observe(s, ev);
        this.services.workStatus.observe(s, ev);
        break;
      default:
        break; // turn_start, queue_update — future milestones
    }
    if (SHELL_SYNC_EVENTS.has(String(ev.type))) this.services.shells.sync(s);
  }

  private onTodoEntry(s: ManagedSession, ev: Record<string, unknown>): void {
    s.todoBridge ??= new TodoBridge(s.info.id);
    const event = s.todoBridge.entry(ev.entry, (part) => this.emitPart(s, part));
    if (event !== undefined) this.services.emit(s.info.directory, event);
  }

  private onBackgroundEntry(s: ManagedSession, value: unknown, source: "message" | "entry" = "message"): void {
    if (value === null || typeof value !== "object") return;
    if (!("customType" in value) || !("content" in value)) return;
    const result = backgroundResult(value.customType, value.content);
    if (result === undefined) return;
    const messages = this.services.ensureMessages(s);
    const timestamp = "timestamp" in value ? value.timestamp : undefined;
    const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : timestamp;
    const created = typeof parsed === "number" && Number.isFinite(parsed) ? parsed : Date.now();
    const part = completeBackgroundEval(messages, result, created, s.pi?.startedAtMs);
    const prefix = `msg_background_${result.key}_`;
    const unbound = messages.findLast(
      (message) => message.info.id.startsWith(prefix) && s.tree.messageEntries[message.info.id] === undefined,
    );
    if (source === "message") this.services.shells.noteEnding(s, result);
    // A finished shell also ends the wait of the card that launched it (once, from the live message).
    if (result.kind === "terminal" && source === "message")
      for (const waiting of releaseBackground(messages, result.callID, created)) this.emitPart(s, waiting);
    if (part !== undefined) this.emitPart(s, part);
    else if (source === "entry" && unbound !== undefined) {
      // The live custom message already created this card; the entry only supplies its native ID.
      if ("id" in value && typeof value.id === "string") s.tree.messageEntries[unbound.info.id] = value.id;
    } else {
      const message = backgroundMessage(s, result, {
        id: backgroundID(messages, result),
        created,
        model: s.model ?? { providerID: "unknown", modelID: "unknown" },
        variant: s.thinkingLevel,
        agent: getAgentName(),
      });
      if (messages.some((existing) => existing.info.id === message.info.id)) return;
      if ("id" in value && typeof value.id === "string") s.tree.messageEntries[message.info.id] = value.id;
      const boundary = messages.findIndex((item) => item.info.id === s.tree.revert?.messageID);
      messages.splice(boundary < 0 ? messages.length : boundary, 0, message);
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: message.info } });
      for (const part of message.parts) this.emitPart(s, part);
    }
    if ("id" in value && typeof value.id === "string") {
      recordTurn(s);
      this.services.persistMeta(s);
    }
  }

  private onLifecycleEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    switch (ev.type) {
      case "agent_start":
        this.setStatus(s, { type: "busy" });
        return;
      case "agent_end":
        if (ev.willRetry === true) {
          // auto-retry keeps the session busy. A retry on the same model is not a failure to report, but a retry on
          // another model is (`retry_fallback_applied`): the failed step waits until OmO says which. A step ends once
          // in v2 (V2EventTranslator `finalizeStep`), so it cannot complete clean first and fail later.
          this.markRetried(s);
          return;
        }
        if (s.interruptRequested)
          this.finishInterruptedRun(s, { name: "MessageAbortedError", data: { message: "Cancelled" } });
        s.approvals?.finishTurn();
        this.finalizeDanglingTools(s);
        this.services.subagents.finishCalls(s.info.id);
        this.finishStreaming(s);
        this.services.emitDiff(s);
        s.info.time.updated = Date.now();
        this.services.persistMeta(s);
        this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
        if (s.piPath !== undefined) this.services.store.update(s.info.id, { updated: Date.now() });
        recordTurn(s);
        this.services.persistMeta(s);
        return;
      case "agent_idle":
        // A retry OmO announced but never started (its fallback found no model to switch to, core/agent-session.js
        // `_emitFallbackExhausted`) leaves the step failed, before the idle outcome reads it.
        this.failHeldFailures(s);
        this.failedAttempts.delete(s);
        // agent_end closes one run, not the session: OmO may still retry or
        // start a deferred continuation. Only agent_idle settles that work.
        if (s.interruptRequested) {
          this.finishInterruptedRun(s, { name: "MessageAbortedError", data: { message: "Cancelled" } });
          this.services.emit(s.info.directory, {
            type: "session.error",
            properties: {
              sessionID: s.info.id,
              error: { name: "MessageAbortedError", data: { message: "Cancelled" } },
            },
          });
          delete s.interruptRequested;
        }
        this.setStatus(s, { type: "idle" });
        return;
      case "turn_end": {
        s.approvals?.finishTurn();
        // pi delivers tool results here, matched back to parts by toolCallId.
        const results = ev.toolResults as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(results)) this.applyToolResults(s, results);
        this.services.emitDiff(s);
        return;
      }
      case "retry_fallback_applied":
        if (typeof ev.from === "string" && typeof ev.to === "string") this.completeFallback(s, ev.from, ev.to);
        return;
      case "auto_retry_start":
        // A retry on the same model: the failed step is not reported.
        this.completeHeldFailures(s, false);
        this.setStatus(s, {
          type: "retry",
          attempt: Number(ev.attempt ?? 1),
          message: String(ev.errorMessage ?? "retrying"),
          next: Date.now() + Number(ev.delayMs ?? 0),
        });
        return;
      case "extension_error":
        this.services.emit(s.info.directory, {
          type: "session.error",
          properties: {
            sessionID: s.info.id,
            error: { name: "UnknownError", data: { message: String(ev.error ?? "pi extension error") } },
          },
        });
        return;
      default:
        return;
    }
  }

  private onToolEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    switch (ev.type) {
      case "tool_execution_start": {
        if (typeof ev.toolCallId === "string" && typeof ev.toolName === "string") {
          s.approvals?.noteToolStart(ev.toolCallId, ev.toolName, ev.args);
        }
        if (ev.toolName === "task") return; // Expanded when the argument stream closes.
        const callID = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        const part = callID !== undefined ? s.toolByCallId.get(callID) : undefined;
        if (part === undefined) return;
        const name = typeof ev.toolName === "string" ? ev.toolName : part.tool;
        const mapped = mapTool(name, name === "todo" ? part.state.input : ev.args);
        part.tool = mapped.tool;
        part.state = {
          status: "running",
          input: mapped.input,
          title: mapped.title,
          ...(mapped.metadata !== undefined ? { metadata: mapped.metadata } : {}),
          time: { start: part.state.status !== "pending" ? part.state.time.start : Date.now() },
        };
        this.emitPart(s, part);
        return;
      }
      case "tool_execution_update": {
        if (
          typeof ev.toolCallId === "string" &&
          this.services.subagents.result(
            s,
            ev.toolCallId,
            ev.partialResult !== null && typeof ev.partialResult === "object" ? ev.partialResult : {},
            false,
          )
        )
          return;
        const part = typeof ev.toolCallId === "string" ? s.toolByCallId.get(ev.toolCallId) : undefined;
        if (part === undefined || part.state.status !== "running") return;
        const partial = ev.partialResult;
        let output = resultText(
          partial !== null && typeof partial === "object" && "content" in partial ? partial.content : undefined,
        );
        if (ev.toolName === "eval") {
          // raw RPC capture of installed omo-ai 5.1.33 / senpi runtime, 2026-10-17:
          // eval prefixes cumulative stdout with status lines, unlike its final result.
          const header = /^\d+\/(\d+) cells? (?:running|complete)\b[^\n]*(?:\n|$)/.exec(output);
          if (header !== null) {
            output = output.slice(header[0].length);
            if (header[1] === "1") output = output.replace(/^\[1\] \S+ [^\n]* (?:running|complete)(?:\r?\n|$)/, "");
          }
          if (/^waiting for the \w+ kernel to be ready$/.test(output.trim())) output = "";
        }
        if (output.trim() !== "") part.state.metadata = { ...part.state.metadata, output };
        this.emitPart(s, part);
        this.onNestedTools(
          s,
          part,
          partial !== null && typeof partial === "object" && "details" in partial ? partial.details : undefined,
        );
        return;
      }
      case "tool_execution_end": {
        if (typeof ev.toolCallId === "string") s.approvals?.noteToolEnd(ev.toolCallId);
        const result = ev.result !== null && typeof ev.result === "object" ? ev.result : {};
        this.applyToolResults(s, [{ ...result, toolCallId: ev.toolCallId, isError: ev.isError }]);
        return;
      }
      default:
        return;
    }
  }

  private onMessageEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    switch (ev.type) {
      case "message_start": {
        if (this.reconcileUser(s, ev)) return;
        const custom = ev.message as Record<string, unknown> | undefined;
        if (custom?.role === "custom" && custom.customType === MONITOR_NOTIFICATION) {
          this.services.monitors.notify(s, custom);
          return;
        }
        if (
          ev.message !== null &&
          typeof ev.message === "object" &&
          "role" in ev.message &&
          ev.message.role === "custom"
        ) {
          this.onBackgroundEntry(s, ev.message);
          return;
        }
        const msg = ev.message as
          | { role?: string; provider?: unknown; model?: unknown; responseModel?: unknown }
          | undefined;
        if (msg?.role !== "assistant") return; // user message already recorded at prompt()
        // pi starts the next step only after the previous step's tool results, so
        // close any earlier step still waiting on cards (e.g. a background task)
        // before this one opens; v2 clients must never see an ended step reopen.
        this.completeAwaitingTools(s);
        // The retry's reply started: a later switch is not about the reply before it.
        this.failedAttempts.delete(s);
        // pi stamps the assistant message with the model really serving it.
        // Trust that over our snapshot, which goes stale whenever pi switches on
        // its own side (subagent routing, an in-session /model, a resumed file).
        this.services.applyPiModel(s, msg.provider, piModelId(msg.responseModel, msg.model));
        const messages = s.messages ?? [];
        const inputID =
          typeof ev.clientMessageId === "string"
            ? ev.clientMessageId
            : (s.activeUserMessageID ?? messages.findLast((m) => m.info.role === "user")?.info.id ?? "");
        const inputIndex = Math.max(
          messages.findIndex((m) => m.info.id === inputID),
          messages.findIndex((m) => m.info.id === s.deliveredInputCompactions?.get(inputID)),
        );
        const boundary = messages.findIndex((m) => m.info.id === s.tree.revert?.messageID);
        // A compaction starts a display turn without changing the native prompt's identity.
        const compaction = messages.findLast(
          (m, index) =>
            index > inputIndex &&
            (boundary < 0 || index < boundary) &&
            m.info.role === "user" &&
            m.parts.some((part) => part.type === "compaction"),
        );
        const assistant: OCAssistantMessage = {
          id: id("msg"),
          sessionID: s.info.id,
          role: "assistant",
          time: { created: Date.now() },
          parentID: compaction?.info.id ?? inputID,
          modelID: s.model?.modelID ?? "unknown",
          providerID: s.model?.providerID ?? "unknown",
          ...(s.thinkingLevel !== undefined ? { variant: s.thinkingLevel } : {}),
          mode: getAgentName(),
          path: { cwd: s.info.directory, root: s.info.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        };
        s.streaming = { message: assistant, parts: new Map() };
        s.messages?.push({ info: assistant, parts: [] });
        this.services.emit(s.info.directory, { type: "message.updated", properties: { info: assistant } });
        return;
      }
      case "message_update":
        this.onMessageUpdate(s, ev);
        return;
      case "message_end": {
        if (this.reconcileUser(s, ev)) return;
        const ended = ev.message as
          | {
              role?: string;
              stopReason?: string;
              errorMessage?: string;
              stopDetails?: { type?: string };
              usage?: PiUsage;
              provider?: unknown;
              model?: unknown;
              responseModel?: unknown;
              thinkingLevel?: unknown;
            }
          | undefined;
        if (ended?.role !== "assistant" || !s.streaming) return;
        this.onProviderTools(s, ev.message);
        if (ended.stopReason === "aborted" || ended.stopReason === "error") {
          for (const part of finishProviderToolParts(
            s.toolByCallId.values(),
            Date.now(),
            ended.stopReason === "aborted" ? "Cancelled" : "No result",
          ))
            this.emitPart(s, part);
        }
        // Last chance to correct attribution: some providers only reveal the
        // concrete model once the stream has closed.
        if (
          this.services.applyPiModel(s, ended.provider, piModelId(ended.responseModel, ended.model)) &&
          s.model !== undefined
        ) {
          s.streaming.message.providerID = s.model.providerID;
          s.streaming.message.modelID = s.model.modelID;
        }
        applyUsage(s.streaming.message, ended.usage);
        // OmO stamps a finished reply with the level its request was sent with (senpi session-worker.js), which can
        // differ from the selection the step was announced with: its reasoning baseline, or a clamp. History reads it.
        if (typeof ended.thinkingLevel === "string") s.streaming.message.variant = ended.thinkingLevel;
        const stop = piStopReason(ended.stopReason, ended.errorMessage);
        if (ended.stopReason === "error") this.heldFailures.set(s.streaming.message, stop);
        else Object.assign(s.streaming.message, stop);
        // What a model fallback after this reply would name (`retry_fallback_applied`).
        const failure = retriedFailure(ended);
        if (failure === undefined) this.failedAttempts.delete(s);
        else this.failedAttempts.set(s, { info: s.streaming.message, failure });
        // A refused reply's tools never run, so its cards end now and it completes without waiting on them.
        if (isRefusedToolUse(ended)) this.endUnrunTools(s, s.streaming.message.id);
        // OpenCode completes an assistant message only after its tools settle, and
        // OpenChamber marks active tools under a completed message as Interrupted.
        // pi ends a toolUse message before executing its tool calls, so defer its
        // completion to the last tool result (applyToolResults), the next step, or
        // the run end. Errored/aborted messages never run their tools; an errored one completes at agent_end.
        if (ended.stopReason === "toolUse" && hasActiveTools(s, s.streaming.message.id))
          this.awaitingTools.add(s.streaming.message);
        else if (ended.stopReason !== "error") s.streaming.message.time.completed = Date.now();
        this.services.emit(s.info.directory, { type: "message.updated", properties: { info: s.streaming.message } });
        this.finishStreaming(s);
        if (syncSessionCost(s))
          this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
        return;
      }
      default:
        return;
    }
  }

  private onCompactionEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    switch (ev.type) {
      case "compaction_start":
        // sessionRpc retried a cancelled compaction: the UI still shows the first attempt running.
        if (s.heldCompactionEnd !== undefined) {
          delete s.heldCompactionEnd;
          return;
        }
        // An auto-compaction can fall between steps; its summary is a new step. A failure OmO said it retries stays
        // held: OmO compacts before it decides (core/agent-session.js `_runPrePromptCompaction`), and the retry, a
        // fallback or the session settling says how it ends. v2 announces no summary row as a step, so its step can
        // stay open across the compaction.
        this.completeAwaitingTools(s, true);
        s.compactionID ??= id("msg");
        s.compactionReason = typeof ev.reason === "string" ? ev.reason : "manual";
        this.services.emit(s.info.directory, {
          type: "session.compaction.started",
          properties: {
            sessionID: s.info.id,
            inputID: s.compactionID,
            reason: typeof ev.reason === "string" ? ev.reason : "manual",
          },
        });
        s.info.time.compacting = Date.now();
        this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
        // A manual /compact runs no agent turn, so nothing else marks the session busy.
        if (s.status.type === "idle") {
          s.compactingFromIdle = true;
          this.setStatus(s, { type: "busy" });
        }
        return;
      case "compaction_progress":
        // Extension compaction feedback carries actual partial summary fragments
        // (senpi/dist/core/agent-session.js _updateExtensionCompactionFeedback).
        if (s.compactionID !== undefined && typeof ev.delta === "string" && ev.delta !== "")
          this.services.emit(s.info.directory, {
            type: "session.compaction.delta",
            properties: { sessionID: s.info.id, text: ev.delta },
          });
        return;
      case "compaction_end": {
        const retry = s.compactRetry;
        if (ev.aborted === true && retry !== undefined && retry.left > 0 && (s.abortRequests ?? 0) === retry.aborts) {
          s.heldCompactionEnd = ev;
          return;
        }
        delete s.info.time.compacting;
        const result = ev.result as { summary?: unknown; firstKeptEntryId?: unknown } | undefined;
        const inputID = s.compactionID ?? id("msg");
        delete s.compactionID;
        delete s.compactionReason;
        this.services.emit(
          s.info.directory,
          ev.aborted === true || typeof result?.summary !== "string"
            ? {
                type: "session.compaction.failed",
                properties: {
                  sessionID: s.info.id,
                  inputID,
                  reason: typeof ev.reason === "string" ? ev.reason : "manual",
                  error: {
                    name: "CompactionError",
                    data: { message: ev.aborted === true ? "Compaction cancelled" : "Compaction failed" },
                  },
                },
              }
            : {
                type: "session.compaction.ended",
                properties: {
                  sessionID: s.info.id,
                  inputID,
                  reason: typeof ev.reason === "string" ? ev.reason : "manual",
                  text: result.summary,
                  recent: "",
                },
              },
        );
        if (ev.aborted !== true && typeof result?.summary === "string" && typeof result.firstKeptEntryId === "string") {
          recordTurn(s);
          const messages = this.services.ensureMessages(s);
          let key: string | undefined;
          // compaction_end follows persistence, but its result omits the entry ID.
          if (s.piPath !== undefined) {
            for (const entry of readSessionTree(s.piPath).entries) {
              if (entry.type === "compaction") key = entry.id;
            }
          }
          if (key !== undefined) {
            s.tree.messageEntries[inputID] ??= key;
            (s.tree.compactionReasons ??= {})[key] = ev.reason === "manual" ? "manual" : "auto";
          }
          for (const message of compactionMessages(
            s,
            key ?? id("compaction"),
            result.summary,
            Date.now(),
            s.model,
            s.thinkingLevel,
          )) {
            if (messages.some((item) => item.info.id === message.info.id)) continue;
            // Keep a hidden redo branch after the new turn, as appendMessage does.
            const boundary = messages.findIndex((item) => item.info.id === s.tree.revert?.messageID);
            messages.splice(boundary < 0 ? messages.length : boundary, 0, message);
            this.services.emit(s.info.directory, { type: "message.updated", properties: { info: message.info } });
            for (const part of message.parts) this.emitPart(s, part);
          }
          this.services.persistMeta(s);
        }
        this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
        if (s.compactingFromIdle) {
          delete s.compactingFromIdle;
          this.setStatus(s, { type: "idle" });
        }
        return;
      }
      default:
        return;
    }
  }

  /** Publishes a held compaction cancellation once sessionRpc will not retry it. */
  releaseCompactionEnd(s: ManagedSession): void {
    const ev = s.heldCompactionEnd;
    if (ev === undefined) return;
    delete s.heldCompactionEnd;
    this.onCompactionEvent(s, ev);
  }

  private finishStreaming(s: ManagedSession): void {
    if (s.streaming) s.streaming = undefined;
  }

  private onMessageUpdate(s: ManagedSession, ev: Record<string, unknown>): void {
    const streaming = s.streaming;
    if (!streaming) return;
    const ame = ev.assistantMessageEvent as
      | {
          type: string;
          partial?: unknown;
          contentIndex?: number;
          delta?: string;
          content?: string;
          id?: string;
          toolName?: string;
          toolCall?: { id?: string; name?: string; arguments?: Record<string, unknown> };
        }
      | undefined;
    this.onProviderTools(s, ev.message ?? ame?.partial);
    if (!ame || ame.contentIndex === undefined) return;

    if (ame.type.startsWith("toolcall_")) {
      this.onToolcallEvent(s, ame);
      return;
    }

    const dir = s.info.directory;
    // `wire` is pi's content-block name (thinking_* / text_*); `kind` is the
    // OpenCode part type we translate it into. Keep the two separate: deriving
    // the delta/end event names from `kind` produced "reasoning_delta"/"reasoning_end",
    // which pi never emits, so thinking content was silently dropped.
    const wire = ame.type.startsWith("thinking") ? "thinking" : ame.type.startsWith("text") ? "text" : null;
    if (!wire) return; // start / done / error wrappers — no part content
    const kind: "text" | "reasoning" = wire === "thinking" ? "reasoning" : "text";

    let part = streaming.parts.get(ame.contentIndex);
    if (part !== undefined && part.type === "tool") return; // defensive: slot holds a tool part
    if (!part) {
      part = newPart(kind, s.info.id, streaming.message.id);
      streaming.parts.set(ame.contentIndex, part);
      const record = s.messages?.find((m) => m.info.id === streaming.message.id);
      record?.parts.push(part);
      this.emitPart(s, part);
    }
    const textPart = part as OCTextPart | OCReasoningPart;

    if (ame.type === `${wire}_delta` && typeof ame.delta === "string") {
      textPart.text += ame.delta;
      this.services.emit(dir, {
        type: "message.part.delta",
        properties: {
          sessionID: s.info.id,
          messageID: textPart.messageID,
          partID: textPart.id,
          field: "text",
          delta: ame.delta,
        },
      });
      // Append before publishing the authoritative snapshot. Sending another
      // append delta on the snapshot would duplicate text in streaming clients.
      this.emitPart(s, textPart);
    } else if (ame.type === `${wire}_end`) {
      if (typeof ame.content === "string") textPart.text = ame.content;
      if (textPart.time) textPart.time.end = Date.now();
      this.emitPart(s, textPart);
    }
    this.services.emit(dir, { type: "message.updated", properties: { info: streaming.message } });
  }

  private onProviderTools(s: ManagedSession, message: unknown): void {
    const streaming = s.streaming;
    if (!streaming || message === null || typeof message !== "object") return;
    const snapshot = message as { content?: unknown; timestamp?: unknown };
    const timestamp = typeof snapshot.timestamp === "number" ? snapshot.timestamp : streaming.message.time.created;
    const mapped = providerToolParts(snapshot.content, s.info.id, streaming.message.id, timestamp);
    for (const [index, part] of mapped) {
      streaming.parts.set(index, part);
      s.toolByCallId.set(part.callID, part);
      this.emitPart(s, part);
    }
    for (const part of applyProviderToolResults(snapshot.content, s.toolByCallId.values(), timestamp)) {
      this.emitPart(s, part);
    }
    const owner = s.messages?.find((m) => m.info.id === streaming.message.id);
    if (owner && mapped.size > 0) {
      for (const part of mapped.values()) {
        const index = owner.parts.findIndex((existing) => existing.id === part.id);
        if (index < 0) owner.parts.push(part);
        else owner.parts[index] = part;
      }
      // Task expansion replaces the streaming placeholder with one or more
      // cards sharing its callID. Order those cards without reconstructing it.
      const indices = new Map(
        [...streaming.parts].map(([index, part]) => [part.type === "tool" ? part.callID : part.id, index]),
      );
      const order = (part: OCPart) => {
        const parent =
          part.type === "tool" && part.state.status !== "pending" ? part.state.metadata?.parentCallID : undefined;
        return (
          indices.get(typeof parent === "string" ? parent : part.type === "tool" ? part.callID : part.id) ?? Infinity
        );
      };
      owner.parts.sort((a, b) => order(a) - order(b));
    }
  }

  /**
   * pi toolcall events → OpenCode tool parts (M2). Live-observed shapes
   * (probe, 2026-09-21):
   *   toolcall_start {contentIndex, id, toolName}
   *   toolcall_delta {contentIndex, delta}          — JSON argument fragments
   *   toolcall_end   {contentIndex, toolCall:{id, name, arguments}}
   * Results arrive separately in turn_end.toolResults
   * [{toolCallId, toolName, content:[{type:"text",text}], isError}].
   */
  private onToolcallEvent(
    s: ManagedSession,
    ame: {
      type: string;
      contentIndex?: number;
      delta?: string;
      id?: string;
      toolName?: string;
      toolCall?: { id?: string; name?: string; arguments?: Record<string, unknown> };
    },
  ): void {
    const streaming = s.streaming;
    if (!streaming || ame.contentIndex === undefined) return;
    const contentIndex = ame.contentIndex;
    const dir = s.info.directory;

    let part = streaming.parts.get(contentIndex) as OCToolPart | undefined;
    if (!part) {
      const callID = ame.toolCall?.id ?? ame.id ?? `call_${contentIndex}`;
      part = {
        id: id("prt"),
        sessionID: s.info.id,
        messageID: streaming.message.id,
        type: "tool",
        callID,
        tool: ame.toolCall?.name ?? ame.toolName ?? "unknown",
        state: { status: "pending", input: {}, raw: "" },
      };
      streaming.parts.set(contentIndex, part);
      const record = s.messages?.find((m) => m.info.id === streaming.message.id);
      record?.parts.push(part);
    }

    if (ame.type === "toolcall_start") {
      if (part.tool === "task") return;
      this.emitPart(s, part);
      return;
    }

    if (ame.type === "toolcall_delta") {
      // Arguments stream as JSON fragments — accumulate in state.raw (the
      // OpenCode pending state is designed exactly for this).
      if (part.state.status === "pending" && typeof ame.delta === "string") {
        (part.state as OCToolStatePending).raw += ame.delta;
        if (part.tool !== "task") this.emitPart(s, part);
      }
      return;
    }

    if (ame.type === "toolcall_end") {
      const args = ame.toolCall?.arguments ?? {};
      const callID = ame.toolCall?.id ?? part.callID;
      const name = ame.toolCall?.name ?? part.tool;
      if (name === "task") {
        part.callID = callID;
        this.services.subagents.start(s, part, args);
        return;
      }
      const mapped = mapTool(name, args);
      part.callID = callID;
      part.tool = mapped.tool;
      part.state = {
        status: "running",
        input: mapped.input,
        title: mapped.title,
        ...(mapped.metadata !== undefined ? { metadata: mapped.metadata } : {}),
        time: { start: Date.now() },
      };
      s.toolByCallId.set(callID, part);
      s.todoBridge ??= new TodoBridge(s.info.id);
      s.todoBridge.track(part, args);
      this.emitPart(s, part);
      this.services.emit(dir, { type: "message.updated", properties: { info: streaming.message } });
      return;
    }

    if (ame.type === "toolcall_error") {
      part.state = {
        status: "error",
        input: part.state.input ?? {},
        error: ame.delta ?? "tool call errored",
        time: { start: Date.now(), end: Date.now() },
      };
      this.emitPart(s, part);
    }
  }

  /** turn_end.toolResults → finalize tool parts (completed / error). */
  private applyToolResults(s: ManagedSession, results: Array<Record<string, unknown>>): void {
    for (const tr of results) {
      const callID = typeof tr.toolCallId === "string" ? tr.toolCallId : undefined;
      if (callID !== undefined && this.services.subagents.result(s, callID, tr, true)) {
        const owner = s.messages?.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === callID));
        if (owner && this.completeSettled(s, owner.info))
          this.services.emit(s.info.directory, { type: "message.updated", properties: { info: owner.info } });
        continue;
      }
      const part = callID !== undefined ? s.toolByCallId.get(callID) : undefined;
      const parent =
        part ??
        s.messages
          ?.flatMap((message) => message.parts)
          .find((item): item is OCToolPart => item.type === "tool" && item.callID === callID);
      if (parent !== undefined) this.onNestedTools(s, parent, tr.details);
      if (!part || callID === undefined) continue;
      s.toolByCallId.delete(callID);
      s.todoBridge?.finish(part, toolFailed(tr));
      finishToolPart(part, tr, callID, Date.now(), s.pi?.startedAtMs);
      if (touchedFiles([part]).length > 0) this.services.dirtyDiffs.add(s.info.id);
      this.emitPart(s, part);
      const owner = s.messages?.find((m) => m.info.id === part.messageID);
      if (!owner) continue;
      this.completeSettled(s, owner.info);
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: owner.info } });
    }
  }

  /** The agent process is gone, and its background shells with it: end cards still waiting on them. */
  settleBackground(s: ManagedSession): void {
    for (const part of settleBackground(s.messages ?? [], Date.now())) this.emitPart(s, part);
  }

  private onNestedTools(s: ManagedSession, parent: OCToolPart, details: unknown): void {
    const nested = nestedToolParts(parent, details, {
      monitor: (args) => this.services.monitors.findChild(s.info.id, args),
      monitorShell: (childID) => {
        const bashId = this.services.monitors.terminalId(childID);
        const epoch = s.pi?.startedAtMs;
        return bashId !== undefined && epoch !== undefined ? terminalShellId(epoch, bashId) : undefined;
      },
      agent: (args, claimed, after) => evalAgentSession(s.piSessionId ?? s.restored?.piSessionId, args, claimed, after),
    });
    if (nested.length === 0) return;
    const owner = s.messages?.find((message) => message.info.id === parent.messageID);
    if (owner === undefined) return;
    for (const [index, part] of nested.entries()) {
      const existing = owner.parts.findIndex((item) => item.id === part.id);
      if (existing >= 0) owner.parts.splice(existing, 1);
      owner.parts.splice(owner.parts.indexOf(parent) + 1 + index, 0, part);
      this.emitPart(s, part);
    }
  }

  /** Complete an ended assistant message whose completion waited on its tools; true when it changed. */
  private completeSettled(s: ManagedSession, info: OCMessageWithParts["info"]): boolean {
    if (!this.awaitingTools.has(info) || info.role !== "assistant" || hasActiveTools(s, info.id)) return false;
    this.awaitingTools.delete(info);
    info.time.completed = Date.now();
    return true;
  }

  /** Tool parts that never received a result (abort, crash) must not spin forever. */
  private finalizeDanglingTools(s: ManagedSession): void {
    for (const part of finishProviderToolParts(s.toolByCallId.values(), Date.now())) this.emitPart(s, part);
    for (const part of s.toolByCallId.values()) {
      if (part.state.status === "completed" || part.state.status === "error") continue;
      const startedAt = part.state.status !== "pending" ? part.state.time.start : Date.now();
      part.state = {
        status: "error",
        input: part.state.input ?? {},
        error: "run ended without a tool result",
        time: { start: startedAt, end: Date.now() },
      };
      this.emitPart(s, part);
    }
    s.toolByCallId.clear();
    this.completeAwaitingTools(s); // the run is over
  }

  /**
   * Complete held errored messages: with their error when the run failed, without it when OmO retries the step on
   * the same model. A step OmO announced it retries completes without its error unless a model fallback took it, and
   * `holdRetried` leaves it held.
   */
  private completeHeldFailures(s: ManagedSession, failed: boolean, holdRetried = false): void {
    const now = Date.now();
    for (const { info } of s.messages ?? []) {
      const stop = this.heldFailures.get(info);
      if (stop === undefined || info.role !== "assistant" || (holdRetried && this.retriedFailures.has(info))) continue;
      this.heldFailures.delete(info);
      const retried = this.retriedFailures.delete(info);
      if (failed && !retried) Object.assign(info, stop);
      info.time.completed = now;
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info } });
    }
  }

  private markRetried(s: ManagedSession): void {
    for (const { info } of s.messages ?? []) if (this.heldFailures.has(info)) this.retriedFailures.add(info);
  }

  /**
   * OmO retries the failed reply on another model: the reply ends failed, and a row after it says why and which model
   * retried it. A rung that only changes the thinking level stays on the model (core/retry-fallback/candidates.js), so
   * it is a same-model retry.
   */
  private completeFallback(s: ManagedSession, from: string, to: string): void {
    const attempt = this.failedAttempts.get(s);
    this.failedAttempts.delete(s);
    if (attempt === undefined || from === to) return;
    const now = Date.now();
    const stop = this.heldFailures.get(attempt.info);
    if (stop !== undefined) {
      this.heldFailures.delete(attempt.info);
      this.retriedFailures.delete(attempt.info);
      Object.assign(attempt.info, stop);
      attempt.info.time.completed = now;
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: attempt.info } });
    }
    // Opened, filled, then completed, so its text is inside its v2 step (V2EventTranslator ends a step once).
    const notice = fallbackNotice(attempt.info, attempt.failure, from, to, now);
    const { info } = notice;
    delete info.time.completed;
    s.messages?.push(notice);
    this.services.emit(s.info.directory, { type: "message.updated", properties: { info } });
    for (const part of notice.parts) this.emitPart(s, part);
    info.time.completed = now;
    this.services.emit(s.info.directory, { type: "message.updated", properties: { info } });
  }

  /** End the cards of a reply whose tools OmO never runs. */
  private endUnrunTools(s: ManagedSession, messageID: string): void {
    const now = Date.now();
    for (const part of s.toolByCallId.values()) {
      if (part.messageID !== messageID || (part.state.status !== "pending" && part.state.status !== "running"))
        continue;
      const start = part.state.status === "pending" ? now : part.state.time.start;
      part.state = {
        status: "error",
        input: part.state.input ?? {},
        error: "Not run: the model refused this reply",
        time: { start, end: now },
      };
      this.emitPart(s, part);
    }
  }

  /** The session settled: every held failure, retried or not, ends with its error. */
  private failHeldFailures(s: ManagedSession): void {
    for (const { info } of s.messages ?? []) this.retriedFailures.delete(info);
    this.completeHeldFailures(s, true);
  }

  /** Complete every ended message of this session still waiting on its tools. */
  private completeAwaitingTools(s: ManagedSession, holdRetried = false): void {
    this.completeHeldFailures(s, true, holdRetried);
    const now = Date.now();
    for (const { info } of s.messages ?? []) {
      if (!this.awaitingTools.has(info) || info.role !== "assistant") continue;
      this.awaitingTools.delete(info);
      info.time.completed = now;
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info } });
    }
  }
}

/** A tool part of this message (including subagent task cards) still waiting for its result. */
function hasActiveTools(s: ManagedSession, messageID: string): boolean {
  const active = (part: OCMessageWithParts["parts"][number]) =>
    part.type === "tool" &&
    part.messageID === messageID &&
    (part.state.status === "pending" || part.state.status === "running");
  if ([...s.toolByCallId.values()].some(active)) return true;
  return s.messages?.find((m) => m.info.id === messageID)?.parts.some(active) ?? false;
}
