import { statSync } from "node:fs";
import { getAgentName } from "./agent-name.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import type { MonitorSessions } from "./monitor-sessions.js";
import { syncSessionCost } from "./pi-event-translation.js";
import { parsePiSessionFile } from "./session-history.js";
import { replayStop } from "./session-stop-notices.js";
import { sameUsage, type SessionStore } from "./session-store.js";
import { followExternalAppends } from "./session-tree.js";
import type { SubagentBridge } from "./subagents.js";
import type { OCMessageWithParts } from "./types.js";

interface SessionMessageCacheServices {
  readonly subagents: Pick<SubagentBridge, "owns" | "messages" | "discover">;
  readonly monitors: Pick<MonitorSessions, "owns" | "messages">;
  readonly store: Pick<SessionStore, "get">;
  readonly persistMeta: (s: ManagedSession) => void;
  readonly emit: EventSink;
}

/**
 * What a client draws of a message: its text and each tool's state with its output or error (a detached eval's card
 * stays completed while its launch notice becomes the cell's result), not ids or times a re-parse may renumber.
 */
function shown(message: OCMessageWithParts): string {
  return JSON.stringify(
    message.parts.map((part) => {
      if (part.type === "text" || part.type === "reasoning") return [part.type, part.text];
      if (part.type !== "tool") return [part.type];
      const { state } = part;
      const result = state.status === "completed" ? state.output : state.status === "error" ? state.error : "";
      return [part.callID, state.status, result];
    }),
  );
}

export class SessionMessageCache {
  constructor(private readonly services: SessionMessageCacheServices) {}

  /** `reparse` rebuilds from the JSONL while `s.messages` stays visible, so the binder can reuse live ids. */
  ensureMessages(s: ManagedSession, reparse = false): OCMessageWithParts[] {
    if (this.services.subagents.owns(s.info.id)) return this.services.subagents.messages(s.info.id);
    if (this.services.monitors.owns(s.info.id)) return this.services.monitors.messages(s.info.id);
    if (s.pi !== undefined) delete s.historyFileSize;
    const dormantPath = s.pi === undefined ? s.restored?.piPath : undefined;
    const fileSize = dormantPath === undefined ? undefined : statSync(dormantPath, { throwIfNoEntry: false })?.size;
    const cachedFileSize = s.historyFileSize ?? s.tree.fileSize;
    if (!reparse && s.messages !== undefined && fileSize !== undefined && fileSize !== cachedFileSize)
      return this.refreshMessageCache(s, true);
    if (s.messages === undefined || reparse) {
      // A dormant session may have been continued by another OmO client since the last save.
      if (s.pi === undefined && s.restored !== undefined) followExternalAppends(s, s.restored.piPath);
      const admissions = s.tree.localShellTurns?.length;
      s.messages = parsePiSessionFile(s, getAgentName());
      if (s.lastStop !== undefined) replayStop(s, s.messages, s.lastStop);
      if (fileSize !== undefined) s.historyFileSize = fileSize;
      this.services.subagents.discover(s, s.messages);
      const costChanged = syncSessionCost(s);
      if (admissions || !sameUsage(this.services.store.get(s.info.id)?.usage, s.info)) this.services.persistMeta(s);
      if (costChanged) this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    }
    return s.messages;
  }

  refreshMessageCache(s: ManagedSession, replaceNative = false): OCMessageWithParts[] {
    const loaded = s.messages !== undefined;
    const previous = s.messages ?? [];
    const known = new Map(previous.map((message) => [message.info.id, message]));
    const added = (messages: OCMessageWithParts[]): OCMessageWithParts[] => {
      // Rows this refresh adds to a history clients already hold, or whose shown content it changed (another writer
      // finished a cached tool); a refresh that announces them clears this.
      if (loaded)
        for (const message of messages) {
          const before = known.get(message.info.id);
          if (before === undefined || (before !== message && shown(before) !== shown(message)))
            (s.unannounced ??= new Set()).add(message.info.id);
        }
      return messages;
    };
    // Keep the live list during the re-parse: with a pending shell turn the parse binds entries to visible
    // messages, and an empty list would give every unbound live reply a second, restored `_r` copy.
    const native = this.ensureMessages(s, true);
    if (replaceNative) {
      // Legacy compaction IDs can collide; retain every parsed native row.
      let index = 0;
      for (const message of previous) {
        let next = index;
        while (next < native.length && native[next]?.info.id !== message.info.id) next++;
        if (next < native.length) index = next + 1;
        else if (s.tree.messageEntries[message.info.id] === undefined) native.splice(index++, 0, message);
      }
      return added(native);
    }
    const parsed = new Map(native.map((message) => [message.info.id, message]));
    s.messages = previous.flatMap((message) => {
      const restored = parsed.get(message.info.id);
      parsed.delete(message.info.id);
      if (!restored) return s.tree.messageEntries[message.info.id] === undefined ? [message] : [];
      return [message];
    });
    s.messages.push(...parsed.values());
    return added(s.messages);
  }
}
