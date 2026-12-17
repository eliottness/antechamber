/** Reconstruct OpenCode history from pi JSONL session files. */

import { readFileSync } from "node:fs";
import type { ManagedSession } from "./sessions.js";
import type { OCAssistantMessage, OCMessageWithParts, OCModelRef, OCPart, OCToolPart, OCUserMessage } from "./types.js";
import {
  applyProviderToolResults,
  finishProviderToolParts,
  mapTool,
  nestedToolParts,
  providerToolParts,
} from "./tool-map.js";
import { TodoBridge } from "./todo-bridge.js";
import { userMessageModel } from "./thinking-levels.js";
import { contextMessageID } from "./prompt-parts.js";
import { bindMessageEntries, type Entries, type TreeEntry } from "./session-tree.js";
import { evalAgentSession, taskParts, updateTaskParts, taskCompletions } from "./subagents.js";
import { shellTitle, shellUserMessage } from "./session-commands.js";
import {
  compactionMessages,
  fallbackNotice,
  piModelId,
  piStopReason,
  retriedFailure,
  textOf,
  type PiUsage,
} from "./pi-event-translation.js";
import {
  backgroundID,
  backgroundMessage,
  backgroundResult,
  completeBackgroundEval,
  finishToolPart,
  releaseBackground,
  settleBackground,
} from "./background-results.js";

// ----------------------------------------------------------------------
// Restored-session history: pi JSONL file → OpenCode messages + parts
// ----------------------------------------------------------------------

interface PiFileEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string | number;
  provider?: string;
  modelId?: string;
  /** `model_change` entries: `fallback` when OmO's model fallback switched away from the original model */
  reason?: string;
  originalProvider?: string;
  originalModelId?: string;
  /** `model_change` entries: true for a switch retrying a reply of the turn, absent otherwise (session-manager.js) */
  duringTurn?: boolean;
  /** `thinking_level_change` entries */
  thinkingLevel?: string;
  message?: PiFileMessage;
  customType?: string;
  details?: unknown;
  /** `custom_message` entries */
  content?: unknown;
  /** `compaction` entries */
  summary?: string;
  firstKeptEntryId?: string;
  data?: {
    durableSessionId?: string;
    clientMessageId?: string;
    state?: string;
    prepared?: { text?: string; mode?: string; enqueueOrder?: number };
  };
}

export interface PiFileMessage {
  clientMessageId?: string;
  role?: string;
  content?: string | Array<Record<string, unknown>>;
  usage?: PiUsage;
  provider?: string;
  model?: string;
  responseModel?: string;
  stopReason?: string;
  errorMessage?: string;
  stopDetails?: { type?: string };
  /** Assistant replies: the level OmO sent the request with (senpi session-worker.js stamps every finished reply). */
  thinkingLevel?: string;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  command?: string;
  output?: string;
  exitCode?: number | null;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
}

function entryTime(e: PiFileEntry): number {
  if (typeof e.timestamp === "number") return e.timestamp;
  if (typeof e.timestamp === "string") {
    const t = Date.parse(e.timestamp);
    if (!Number.isNaN(t)) return t;
  }
  if (typeof e.message?.timestamp === "number") return e.message.timestamp;
  return 0;
}

/**
 * Rebuild OpenCode messages from a pi session file for a dormant session.
 * pi entries form a tree (id/parentId); the active branch is the walk from
 * the newest message entry up to the root. Part ids are deterministic
 * (`prt_r<entry>_<block>`) so re-parsing reconciles in the UI instead of
 * duplicating. Never throws: unreadable/corrupt input degrades to [].
 */
export function parsePiSessionFile(s: ManagedSession, agentName: string): OCMessageWithParts[] {
  const piPath = s.piPath ?? s.restored?.piPath;
  if (piPath === undefined) return [];
  let raw: string;
  try {
    raw = readFileSync(piPath, "utf8");
  } catch {
    return [];
  }
  return parsePiSessionText(s, agentName, raw);
}

function parseEntries(raw: string): PiFileEntry[] {
  const entries: PiFileEntry[] = [];
  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    try {
      const value = JSON.parse(line) as PiFileEntry | null;
      if (value !== null && typeof value === "object") entries.push(value);
    } catch {
      /* torn trailing write — ignore */
    }
  }
  return entries;
}

function nativeTree(entries: readonly PiFileEntry[], leaf: PiFileEntry | undefined): Entries {
  return {
    leafId: leaf?.id ?? null,
    entries: entries.flatMap((entry): TreeEntry[] => {
      if (entry.id === undefined || entry.type === undefined) return [];
      const message = entry.message;
      return [
        {
          type: entry.type,
          id: entry.id,
          parentId: entry.parentId ?? null,
          ...(message?.role === undefined
            ? {}
            : {
                message: {
                  role: message.role,
                  ...(message.clientMessageId === undefined ? {} : { clientMessageId: message.clientMessageId }),
                  ...(message.role === "user" ? { content: [{ type: "text", text: textOf(message.content) }] } : {}),
                  ...(message.command === undefined ? {} : { command: message.command }),
                  ...(message.output === undefined ? {} : { output: message.output }),
                  ...(message.exitCode === undefined ? {} : { exitCode: message.exitCode }),
                  ...(message.cancelled === undefined ? {} : { cancelled: message.cancelled }),
                },
              }),
        },
      ];
    }),
  };
}

function activeChain(
  s: ManagedSession,
  entries: readonly PiFileEntry[],
): { chain: PiFileEntry[]; nativeTree: Entries } {
  const byId = new Map<string, PiFileEntry>();
  for (const entry of entries) if (typeof entry.id === "string") byId.set(entry.id, entry);
  let leaf = entries.findLast((entry) => entry.type !== "session" && typeof entry.id === "string");
  let selectedLeaf = s.tree.revert ? s.tree.revert.previousLeafId : s.tree.leafId;
  if (!s.tree.revert && s.tree.localShellTurns?.length) {
    // Follow a newly recorded descendant, never a sibling of the selected native branch.
    if (selectedLeaf === null) selectedLeaf = undefined;
    for (
      let entry = leaf;
      entry !== undefined;
      entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined
    ) {
      if (entry.id === selectedLeaf) {
        selectedLeaf = undefined;
        break;
      }
    }
  }
  if (selectedLeaf !== undefined) leaf = selectedLeaf === null ? undefined : byId.get(selectedLeaf);
  const chain: PiFileEntry[] = [];
  const seen = new Set<PiFileEntry>();
  for (let entry = leaf; entry !== undefined && !seen.has(entry); ) {
    seen.add(entry);
    chain.push(entry);
    entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined;
  }
  chain.reverse();
  return { chain, nativeTree: nativeTree(entries, leaf) };
}

export function parsePiSessionText(s: ManagedSession, agentName: string, raw: string): OCMessageWithParts[] {
  const sessionID = s.info.id;
  const directory = s.info.directory;

  const entries = parseEntries(raw);

  // Older binders assigned synthetic compaction IDs to unrelated native replies.
  for (const entry of entries) {
    if (entry.type !== "compaction" || entry.id === undefined) continue;
    for (const messageID of [`msg_compaction_${entry.id}`, `msg_compaction_${entry.id}_summary`]) {
      if (s.tree.messageEntries[messageID] === undefined) continue;
      delete s.tree.messageEntries[messageID];
      delete s.tree.messageParts?.[messageID];
    }
  }

  const indexOf = new Map<PiFileEntry, number>();
  entries.forEach((e, i) => indexOf.set(e, i));
  const { chain, nativeTree } = activeChain(s, entries);
  if (s.tree.localShellTurns?.length) bindMessageEntries(s, nativeTree);

  const out: OCMessageWithParts[] = [];
  const toolParts = new Map<string, OCToolPart[]>();
  let currentModel: OCModelRef = { providerID: "unknown", modelID: "unknown" };
  let currentThinkingLevel: string | undefined;
  let lastUserId = "";
  // When the newest user-role record (prompt, context, compaction, user shell) was created. A reply must sort after it.
  let userAt = Number.NEGATIVE_INFINITY;
  // Like live agent_end, a new user turn closes the previous run: its own
  // unresolved provider cards end with that run's stop reason.
  let runAssistant: PiFileEntry | undefined;
  const endRun = (): void => {
    if (runAssistant === undefined) return;
    finishProviderToolParts(
      [...toolParts.values()].flat(),
      entryTime(runAssistant),
      runAssistant.message?.stopReason === "aborted" ? "Cancelled" : "No result",
    );
    runAssistant = undefined;
  };

  let lastAt = 0;
  // This turn's last reply when it failed in a way OmO retries, for a model fallback that follows it.
  let failedAttempt: { info: OCAssistantMessage; failure: string } | undefined;
  for (const e of chain) {
    lastAt = Math.max(lastAt, entryTime(e));
    if (e.type === "model_change" && typeof e.provider === "string" && typeof e.modelId === "string") {
      currentModel = { providerID: e.provider, modelID: e.modelId };
      // OmO's model fallback retries this turn's failed reply on the new model (pi-event-translation.ts
      // `fallbackNotice`). OmO stores `duringTurn` only when true (core/session-manager.js `appendModelChange`):
      // a switch before a prompt, or one to the same model, retries no reply.
      const from = `${e.originalProvider}/${e.originalModelId}`;
      const to = `${e.provider}/${e.modelId}`;
      const switched = e.reason === "fallback" && e.duringTurn === true && e.originalModelId !== undefined;
      if (switched && failedAttempt !== undefined && from !== to)
        out.push(fallbackNotice(failedAttempt.info, failedAttempt.failure, from, to, entryTime(e)));
      if (switched) failedAttempt = undefined;
      continue;
    }
    if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string") {
      currentThinkingLevel = e.thinkingLevel;
      continue;
    }
    if (e.type === "compaction" && typeof e.summary === "string" && typeof e.firstKeptEntryId === "string") {
      const compaction = compactionMessages(
        s,
        e.id ?? `r${indexOf.get(e) ?? 0}`,
        e.summary,
        entryTime(e),
        currentModel,
        currentThinkingLevel,
      );
      out.push(...compaction);
      lastUserId = compaction[0].info.id;
      userAt = compaction[0].info.time.created;
      continue;
    }
    if (e.type === "custom_message") {
      const result = backgroundResult(e.customType, e.content);
      if (result?.kind === "terminal") releaseBackground(out, result.callID, entryTime(e));
      if (result !== undefined && completeBackgroundEval(out, result, entryTime(e)) === undefined) {
        const message = backgroundMessage({ info: s.info, messages: out }, result, {
          id: backgroundID(out, result),
          created: entryTime(e),
          model: currentModel,
          variant: currentThinkingLevel,
          agent: agentName,
        });
        if (e.id !== undefined) s.tree.messageEntries[message.info.id] = e.id;
        out.push(message);
      }
    }
    const contextID = contextMessageID(e);
    if (contextID !== undefined) {
      endRun();
      const content = Array.isArray(e.content)
        ? (e.content as Array<Record<string, unknown>>)
        : typeof e.content === "string"
          ? [{ type: "text", text: e.content }]
          : [];
      const time = entryTime(e);
      userAt = time;
      if (e.id) s.tree.messageEntries[contextID] = e.id;
      out.push({
        info: {
          id: contextID,
          sessionID,
          role: "user",
          time: { created: time },
          agent: agentName,
          model: userMessageModel(currentModel, currentThinkingLevel),
          synthetic: true,
          ...(s.tree.promptDescriptions?.[contextID] !== undefined
            ? { description: s.tree.promptDescriptions[contextID] }
            : {}),
        },
        parts: [
          {
            id: `prt_${contextID}_context`,
            sessionID,
            messageID: contextID,
            type: "text",
            text: textOf(content),
            time: { start: time, end: time },
          },
        ],
      });
      continue;
    }
    if (e.type !== "message") continue;
    const m = e.message;
    if (m === undefined) continue;
    const idx = indexOf.get(e) ?? 0;
    const created = entryTime(e);

    if (m.role === "user") {
      endRun();
      const text = textOf(m.content);
      // An empty prompt antechamber sent (chat quotes alone) is a real turn; its reply answers it.
      if (text === "" && m.clientMessageId === undefined) continue;
      const msgId =
        m.clientMessageId ??
        Object.keys(s.tree.messageEntries).find((key) => s.tree.messageEntries[key] === e.id) ??
        `msg_${sessionID}_r${idx}`;
      if (e.id) s.tree.messageEntries[msgId] = e.id;
      lastUserId = msgId;
      userAt = created;
      const info: OCUserMessage = {
        id: msgId,
        sessionID,
        role: "user",
        time: { created },
        agent: agentName,
        model: userMessageModel(currentModel, currentThinkingLevel),
      };
      const parts: OCPart[] = [
        {
          id: `prt_${sessionID}_r${idx}_0`,
          sessionID,
          messageID: msgId,
          type: "text",
          text,
          time: { start: created, end: created },
        },
      ];
      out.push({ info, parts });
      failedAttempt = undefined;
      continue;
    }

    if (m.role === "bashExecution") {
      const mappedIds = Object.keys(s.tree.messageEntries).filter((key) => s.tree.messageEntries[key] === e.id);
      const userId = mappedIds.find((key) => key.endsWith("u"));
      const stem = userId?.slice(0, -1) ?? mappedIds[0] ?? `msg_${sessionID}_r${idx}`;
      const msgId = `${stem}z`;
      lastUserId = `${stem}u`;
      userAt = created;
      if (e.id) {
        s.tree.messageEntries[msgId] = e.id;
        s.tree.messageEntries[lastUserId] = e.id;
      }
      const command = m.command ?? "";
      const input = { command, description: command };
      const metadata = {
        exitCode: m.exitCode ?? null,
        cancelled: m.cancelled === true,
        truncated: m.truncated === true,
        ...(m.fullOutputPath !== undefined ? { fullOutputPath: m.fullOutputPath } : {}),
        // OmO keeps what a stopped command printed (core/agent-session.js `executeBash`), as the live card does.
        ...(m.cancelled === true && typeof m.output === "string" && m.output !== "" ? { output: m.output } : {}),
      };
      const info: OCAssistantMessage = {
        id: msgId,
        sessionID,
        role: "assistant",
        time: { created, completed: created },
        parentID: lastUserId,
        modelID: currentModel.modelID,
        providerID: currentModel.providerID,
        mode: agentName,
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      const part: OCToolPart = {
        id: `prt_${sessionID}_r${idx}_0`,
        sessionID,
        messageID: msgId,
        type: "tool",
        tool: "bash",
        callID: `call_${sessionID}_r${idx}_0`,
        state:
          m.cancelled === true
            ? { status: "error", input, error: "Command cancelled", metadata, time: { start: created, end: created } }
            : {
                status: "completed",
                input,
                output: m.output ?? "",
                title: shellTitle(command),
                metadata,
                time: { start: created, end: created },
              },
      };
      const message = { info, parts: [part] } satisfies import("./session-commands.js").ShellMessage;
      out.push(shellUserMessage(message), message);
      continue;
    }

    if (m.role === "assistant") {
      runAssistant = e;
      const responseModel = piModelId(m.responseModel, m.model);
      if (typeof m.provider === "string" && typeof responseModel === "string") {
        currentModel = { providerID: m.provider, modelID: responseModel };
      }
      const msgId =
        Object.keys(s.tree.messageEntries).find((key) => s.tree.messageEntries[key] === e.id) ??
        `msg_${sessionID}_r${idx}`;
      if (e.id) s.tree.messageEntries[msgId] = e.id;
      // The reply starts when its request starts (`m.timestamp`), which can be a few ms before pi writes the prompt
      // entry that `userAt` comes from. OpenChamber 2.x groups turns by creation time, so a reply created before its
      // prompt would move into the previous turn, or vanish before the first one.
      const started = Math.max(
        typeof m.timestamp === "number" && Number.isFinite(m.timestamp) && m.timestamp <= created
          ? m.timestamp
          : created,
        userAt + 1,
      );
      // A file from an OmO that did not stamp its replies falls back to the branch's level.
      const level = typeof m.thinkingLevel === "string" ? m.thinkingLevel : currentThinkingLevel;
      const info: OCAssistantMessage = {
        id: msgId,
        sessionID,
        role: "assistant",
        time: { created: started, completed: Math.max(created, started) },
        parentID: lastUserId,
        modelID: currentModel.modelID,
        providerID: currentModel.providerID,
        ...(level !== undefined ? { variant: level } : {}),
        mode: agentName,
        path: { cwd: directory, root: directory },
        cost: m.usage?.cost?.total ?? 0,
        tokens: {
          input: m.usage?.input ?? 0,
          output: m.usage?.output ?? 0,
          reasoning: m.usage?.reasoning ?? 0,
          cache: { read: m.usage?.cacheRead ?? 0, write: m.usage?.cacheWrite ?? 0 },
        },
        ...piStopReason(m.stopReason, m.errorMessage),
      };
      const parts: OCPart[] = [];
      const blocks = Array.isArray(m.content) ? m.content : [];
      const providerParts = providerToolParts(
        blocks,
        sessionID,
        msgId,
        typeof m.timestamp === "number" ? m.timestamp : created,
      );
      blocks.forEach((block, b) => {
        const partId = `prt_${sessionID}_r${idx}_${b}`;
        const kind = block?.type;
        if (kind === "text" && typeof block.text === "string") {
          parts.push({
            id: partId,
            sessionID,
            messageID: msgId,
            type: "text",
            text: block.text,
            time: { start: created, end: created },
          });
        } else if (kind === "thinking" && typeof block.thinking === "string") {
          parts.push({
            id: partId,
            sessionID,
            messageID: msgId,
            type: "reasoning",
            text: block.thinking,
            time: { start: created, end: created },
          });
        } else if (kind === "providerNative") {
          const part = providerParts.get(b);
          if (part !== undefined) {
            parts.push(part);
            toolParts.set(part.callID, [part]);
          }
        } else if (kind === "toolCall") {
          const callID = typeof block.id === "string" ? block.id : `call_r${idx}_${b}`;
          const tool = typeof block.name === "string" ? block.name : "unknown";
          const args = block.arguments;
          const input = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
          const mapped = mapTool(tool, input);
          const part: OCToolPart = {
            id: partId,
            sessionID,
            messageID: msgId,
            type: "tool",
            callID,
            tool: mapped.tool,
            state: {
              status: "running",
              input: mapped.input,
              title: mapped.title,
              ...(mapped.metadata !== undefined ? { metadata: mapped.metadata } : {}),
              time: { start: created },
            },
          };
          const mappedParts = tool === "task" ? taskParts(part, input) : [part];
          toolParts.set(callID, mappedParts);
          parts.push(...mappedParts);
        }
      });
      applyProviderToolResults(
        blocks,
        (function* () {
          for (const mapped of toolParts.values()) yield* mapped;
        })(),
        typeof m.timestamp === "number" ? m.timestamp : created,
      );
      out.push({ info, parts });
      const failure = retriedFailure(m);
      failedAttempt = failure === undefined ? undefined : { info, failure };
      continue;
    }

    if (m.role === "toolResult") {
      const callID = typeof m.toolCallId === "string" ? m.toolCallId : undefined;
      const matching = callID !== undefined ? toolParts.get(callID) : undefined;
      const part = matching?.[0];
      if (part === undefined) continue; // result without a visible call (abandoned branch)
      if (part.tool === "task" && matching !== undefined) {
        updateTaskParts(matching, m, true, created);
        continue;
      }
      if (callID !== undefined) finishToolPart(part, m, callID, created);
      const nested = nestedToolParts(part, m.details, {
        agent: (args, claimed, after) =>
          evalAgentSession(s.piSessionId ?? s.restored?.piSessionId, args, claimed, after),
      });
      const owner = out.find((message) => message.info.id === part.messageID);
      if (owner !== undefined) {
        for (const card of nested) {
          const existing = owner.parts.findIndex((item) => item.id === card.id);
          if (existing >= 0) owner.parts.splice(existing, 1);
        }
        owner.parts.splice(owner.parts.indexOf(part) + 1, 0, ...nested);
      }
    }
    // system / custom entries are not rendered
  }
  const lastAssistant = chain.findLast((entry) => entry.message?.role === "assistant");
  const stopReason = lastAssistant?.message?.stopReason;
  if (lastAssistant !== undefined && ["stop", "length", "error", "aborted"].includes(stopReason ?? "")) {
    finishProviderToolParts(
      [...toolParts.values()].flat(),
      entryTime(lastAssistant),
      stopReason === "aborted" ? "Cancelled" : "No result",
    );
  }
  s.todoBridge = new TodoBridge(sessionID);
  // Tree-less snapshots predate branch selection and have no competing ancestor chain.
  const todoEntries = chain.length === 0 && s.tree.leafId === undefined && !s.tree.revert ? entries : chain;
  s.todoBridge.restore(
    todoEntries,
    new Map([...toolParts].flatMap(([callID, parts]) => (parts[0] ? [[callID, parts[0]] as const] : []))),
  );
  // Completions can be appended after the newest message, outside its ancestor chain.
  for (const entry of entries) {
    if (entry.customType !== "omo-senpi:wake") continue;
    for (const data of taskCompletions(entry.details)) {
      for (const parts of toolParts.values()) {
        for (const part of parts) {
          if (part.tool === "task" && part.state.status !== "pending" && part.state.metadata?.taskID === data.task_id) {
            updateTaskParts([part], { details: data }, true, entryTime(entry));
          }
        }
      }
    }
  }
  const admissions = new Map<string, PiFileEntry>();
  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === "rpc_client_message_admission" &&
      entry.data !== undefined &&
      entry.data?.durableSessionId === (s.piSessionId ?? s.restored?.piSessionId) &&
      typeof entry.data.clientMessageId === "string"
    )
      admissions.set(entry.data.clientMessageId, entry);
  }
  for (const [messageID, entry] of [...admissions].sort(
    (a, b) => (a[1].data?.prepared?.enqueueOrder ?? 0) - (b[1].data?.prepared?.enqueueOrder ?? 0),
  )) {
    const data = entry.data;
    if (
      data?.state !== "queued" ||
      typeof data.prepared?.text !== "string" ||
      out.some((message) => message.info.id === messageID)
    )
      continue;
    const text = data.prepared.text;
    const delivery = data.prepared.mode === "followUp" ? "queue" : "steer";
    out.push({
      info: {
        id: messageID,
        sessionID,
        role: "user",
        time: { created: entryTime(entry) },
        agent: agentName,
        model: userMessageModel(currentModel, currentThinkingLevel),
      },
      parts: [{ id: `prt_${messageID}_pending`, sessionID, messageID, type: "text", text }],
    });
    (s.inputs ??= new Map()).set(messageID, { text, delivery, accepted: true, delivered: false });
  }
  // Continuations OmO holds in its queue, not yet in the transcript; one the transcript holds was taken.
  for (const [messageID, input] of Object.entries(s.tree.queuedInputs ?? {})) {
    if (out.some((message) => message.info.id === messageID)) {
      delete s.tree.queuedInputs?.[messageID];
      continue;
    }
    const description = s.tree.promptDescriptions?.[messageID];
    out.push({
      info: {
        id: messageID,
        sessionID,
        role: "user",
        time: { created: input.created },
        agent: agentName,
        model: userMessageModel(currentModel, currentThinkingLevel),
        synthetic: true,
        ...(description !== undefined ? { description } : {}),
      },
      parts: [{ id: `prt_${messageID}_pending`, sessionID, messageID, type: "text", text: input.text }],
    });
  }
  for (const message of out) {
    const metadata = s.tree.promptMetadata?.[message.info.id];
    if (message.info.role === "user" && metadata !== undefined) message.info.metadata = metadata;
    const inputParts = s.tree.promptParts?.[message.info.id];
    if (message.info.role === "user" && inputParts !== undefined)
      message.parts = inputParts.map((part, index) => ({
        ...part,
        id: part.id ?? `prt_${message.info.id}_${index}`,
        sessionID,
        messageID: message.info.id,
      }));
    const nestedIDs = new Set(
      message.parts.flatMap((part) =>
        part.type === "tool" && part.state.status !== "pending" && part.state.metadata?.nested === true
          ? [part.id]
          : [],
      ),
    );
    const identities = s.tree.messageParts?.[message.info.id]?.filter((identity) => !nestedIDs.has(identity));
    for (const [index, part] of message.parts.filter((part) => !nestedIDs.has(part.id)).entries()) {
      const identity = identities?.[index];
      if (identity !== undefined) part.id = identity;
    }
  }
  // The agent that ran these shells is gone by the time history is rebuilt.
  settleBackground(out, lastAt);
  return out;
}
