import { waitForOperation, type ConversationQueue } from "./conversation-queue.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import { waitForMcpServers } from "./mcp.js";
import { compactionRecord, type PiEventTranslator } from "./pi-event-translation.js";
import { COMPACT_RPC_TIMEOUT_MS, RPC_COMMAND_TIMEOUT_MS, type PiRpcCommand, type PiRpcResponse } from "./pi-rpc.js";
import type { SessionMessageCache } from "./session-message-cache.js";
import { bindMessageEntries, getEntries, navigate, SessionTreeError } from "./session-tree.js";
import type { OCMessageWithParts, OCSession } from "./types.js";

/** OmO's reply when a compaction is aborted (`CompactionCancelledError`). */
const OMO_COMPACTION_CANCELLED = "Compaction cancelled";
// Real revivals took two cancels before the third attempt committed (OmO compaction.log, 2026-10-27),
// so two retries left no margin for one more MCP server connecting late.
const COMPACT_CANCEL_RETRIES = 4;
/** Longest a compaction waits for connecting MCP servers; a stuck server falls back to the retries. */
const MCP_SETTLE_WAIT_MS = 10_000;

interface SessionRpcOperationsServices {
  readonly get: (sessionId: string) => ManagedSession | undefined;
  readonly operations: Pick<ConversationQueue, "run">;
  readonly cache: Pick<SessionMessageCache, "ensureMessages" | "refreshMessageCache">;
  readonly revive: (s: ManagedSession) => Promise<void>;
  readonly emit: EventSink;
  readonly touch: (s: ManagedSession) => void;
  readonly events: Pick<PiEventTranslator, "releaseCompactionEnd" | "emitPart">;
  readonly publishUpdate: (sessionId: string) => Promise<OCSession | undefined>;
}

export class SessionRpcOperations {
  constructor(private readonly services: SessionRpcOperationsServices) {}

  compaction(sessionId: string, messageID: string) {
    const s = this.services.get(sessionId);
    if (s === undefined) return undefined;
    const history = this.services.cache.ensureMessages(s);
    const index = history.findIndex(
      (message) =>
        message.parts.some((part) => part.type === "compaction") &&
        (message.info.id === messageID ||
          s.tree.messageEntries[messageID] === message.info.id.replace(/^msg_compaction_/, "")),
    );
    const completed = compactionRecord(s, history, index);
    if (completed !== undefined) return completed;
    if (s.compactionID !== messageID) return undefined;
    return {
      id: messageID,
      type: "compaction" as const,
      time: { created: s.tree.compactionAdmissions?.[messageID] ?? s.info.time.compacting ?? Date.now() },
      status: "running" as const,
      reason: "manual" as const,
      summary: "",
    };
  }

  /** Synchronous admission owns the ID before any native work can yield to another request. */
  admitCompaction(sessionId: string, messageID: string) {
    const s = this.services.get(sessionId);
    if (s === undefined) throw new SessionTreeError(`unknown session: ${sessionId}`);
    const history = this.services.cache.ensureMessages(s);
    const owner = history.find((message) => message.info.id === messageID);
    if (
      (owner !== undefined && !owner.parts.some((part) => part.type === "compaction")) ||
      Object.keys(s.tree.idleBoundaries ?? {}).some((key) => `msg_idle_${key.replace(/^msg_/, "")}` === messageID)
    )
      return { kind: "conflict" as const };
    const exact = this.compaction(sessionId, messageID);
    if (exact !== undefined) return { kind: "existing" as const, item: exact };
    if (s.tree.messageEntries[messageID] !== undefined) return { kind: "conflict" as const };
    if (s.compactionID !== undefined)
      return { kind: "existing" as const, item: this.compaction(sessionId, s.compactionID)! };
    s.compactionID = messageID;
    (s.tree.compactionAdmissions ??= {})[messageID] = Date.now();
    return { kind: "admitted" as const, item: this.compaction(sessionId, messageID)! };
  }

  async sessionRpc<T = unknown>(
    sessionId: string,
    command: Omit<PiRpcCommand, "id">,
    signal?: AbortSignal,
    onDispatch?: () => void,
    onResponse?: (response: PiRpcResponse<T>) => void,
  ): Promise<PiRpcResponse<T>> {
    const s = this.services.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    signal?.throwIfAborted();
    const pending = this.services.operations.run(s, async () => {
      signal?.throwIfAborted();
      if (s.pi === undefined) await this.services.revive(s);
      const pi = s.pi;
      if (pi === undefined) throw new Error(`session cannot be resumed: ${sessionId}`);
      this.services.touch(s);
      // A user shell runs until its command exits or the user stops it (`PiRpcClient.abortBash`).
      const timeout =
        command.type === "compact"
          ? COMPACT_RPC_TIMEOUT_MS
          : command.type === "bash"
            ? undefined
            : RPC_COMMAND_TIMEOUT_MS;
      // OmO cancels a compaction whenever an MCP server's tools register, which a freshly revived agent
      // does for about a second; start it once they have. The retries below remain the backstop.
      if (command.type === "compact") await waitForMcpServers(pi, MCP_SETTLE_WAIT_MS, signal);
      signal?.throwIfAborted();
      const abortsBefore = s.abortRequests ?? 0;
      // The translator holds back a cancellation this loop may retry, so the UI shows one compaction.
      if (command.type === "compact") s.compactRetry = { left: COMPACT_CANCEL_RETRIES, aborts: abortsBefore };
      let response: PiRpcResponse<T>;
      try {
        response = await pi.command<T>(command, timeout, undefined, onDispatch);
        // OmO cancels a running compaction whenever its active tool set changes. On a session
        // just revived for this request, MCP servers finish connecting a moment after startup
        // and cancel it although nobody asked. Retry unless the user sent an abort meanwhile.
        for (
          let retry = 0;
          retry < COMPACT_CANCEL_RETRIES &&
          command.type === "compact" &&
          !response.success &&
          response.error === OMO_COMPACTION_CANCELLED &&
          (s.abortRequests ?? 0) === abortsBefore &&
          !signal?.aborted &&
          s.pi === pi;
          retry++
        ) {
          if (s.compactRetry) s.compactRetry.left--;
          response = await pi.command<T>(command, timeout);
        }
      } finally {
        if (command.type === "compact") {
          delete s.compactRetry;
          this.services.events.releaseCompactionEnd(s);
        }
      }
      onResponse?.(response);
      if (!signal?.aborted && response.success && (command.type === "compact" || command.type === "bash"))
        await this.reloadMessagesLive(s, signal);
      return response;
    });
    return waitForOperation(pending, signal);
  }

  async reloadMessages(sessionId: string, signal?: AbortSignal): Promise<OCMessageWithParts[] | undefined> {
    const s = this.services.get(sessionId);
    if (!s) return undefined;
    return waitForOperation(
      this.services.operations.run(s, () => this.reloadMessagesLive(s, signal)),
      signal,
    );
  }

  /** Called only within the conversation operation queue, including RPC refreshes. */
  private async reloadMessagesLive(s: ManagedSession, signal?: AbortSignal): Promise<OCMessageWithParts[]> {
    const sessionId = s.info.id;
    signal?.throwIfAborted();
    if (!s.pi) await this.services.revive(s);
    const pi = s.pi;
    if (!pi) throw new SessionTreeError("Session cannot be resumed");
    const tree = await getEntries(pi);
    signal?.throwIfAborted();
    bindMessageEntries(s, tree);
    // Compact/bash and extension slash commands can append without agent_end.
    // Binding follows new descendants, never a stale ancestor of the selection.
    if (s.tree.revert && s.tree.leafId !== undefined && tree.leafId !== s.tree.leafId)
      await navigate(pi, s.tree.leafId);
    signal?.throwIfAborted();
    const previous = s.messages ?? [];
    const messages = this.services.cache.refreshMessageCache(s);
    const ids = new Set(messages.map((message) => message.info.id));
    for (const message of previous) {
      if (!ids.has(message.info.id)) {
        this.services.emit(s.info.directory, {
          type: "message.removed",
          properties: { sessionID: sessionId, messageID: message.info.id },
        });
      }
    }
    // Clients hold every message they were sent. OpenChamber 2.x puts one an event names but its loaded window lacks
    // at the end of the transcript, so announcing the whole history again moved old turns below the newest one.
    // A history read during the operation can already hold a new row (`SessionManager.messages`); it was not sent.
    const sent = new Map(previous.map((message) => [message.info.id, message]));
    const unannounced = s.unannounced;
    delete s.unannounced;
    for (const message of messages) {
      if (sent.get(message.info.id) === message && !unannounced?.has(message.info.id)) continue;
      this.services.emit(s.info.directory, { type: "message.updated", properties: { info: message.info } });
      for (const part of message.parts) this.services.events.emitPart(s, part);
    }
    await this.services.publishUpdate(sessionId);
    return messages;
  }
}
