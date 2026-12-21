import { getAgentName } from "./agent-name.js";
import type { ConversationQueue } from "./conversation-queue.js";
import type { SessionLifecycle } from "./lifecycle.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import { RPC_COMMAND_TIMEOUT_MS, type PiRpcClient } from "./pi-rpc.js";
import type { SessionMessageCache } from "./session-message-cache.js";
import type { ScannedSession } from "./session-store.js";
import {
  bindMessageEntries,
  forkConversation,
  getEntries,
  navigate,
  readSessionTree,
  restoredLeaf,
  revertConversation,
  SessionTreeError,
  unrevertConversation,
} from "./session-tree.js";
import { inheritReplyRuns } from "./session-commands.js";
import type { OCSession } from "./types.js";

interface SessionTreeOperationsServices {
  readonly get: (sessionId: string) => ManagedSession | undefined;
  readonly operations: Pick<ConversationQueue, "run">;
  readonly cache: Pick<SessionMessageCache, "ensureMessages" | "refreshMessageCache">;
  readonly revive: (s: ManagedSession) => Promise<void>;
  readonly persistMeta: (s: ManagedSession) => void;
  readonly emit: EventSink;
  readonly lifecycle: Pick<SessionLifecycle, "run" | "dormant" | "touch">;
  readonly adopt: (sc: ScannedSession) => ManagedSession;
  readonly markOwned: (piSessionId: string, directory: string) => void;
  readonly wirePi: (s: ManagedSession, pi: PiRpcClient) => void;
}

export class SessionTreeOperations {
  constructor(private readonly services: SessionTreeOperationsServices) {}

  async fork(sessionId: string, messageID?: string): Promise<OCSession> {
    // Admission must see either the parent or child owner throughout the transfer.
    return this.treeSession(sessionId, (s, pi) =>
      this.services.lifecycle.run(async () => {
        const tree = await this.syncTree(s, true);
        const state = await forkConversation(s, pi, tree, messageID);
        this.services.markOwned(state.sessionId, s.info.directory);
        const now = Date.now();
        const child = this.services.adopt({
          piSessionId: state.sessionId,
          piPath: state.sessionFile,
          directory: s.info.directory,
          title: `${s.info.title} (fork)`,
          created: now,
          updated: now,
        });
        child.pi = pi;
        child.piPath = state.sessionFile;
        child.piSessionId = state.sessionId;
        delete child.restored;
        child.model = s.model;
        // The fork's replies are announced with the level OmO runs it at.
        if (state.thinkingLevel !== undefined) child.thinkingLevel = state.thinkingLevel;
        child.info.parentID = s.info.id;
        if (messageID !== undefined) child.info.parentMessageID = messageID;
        child.info.agent = s.info.agent ?? getAgentName();
        if (s.info.metadata !== undefined) child.info.metadata = structuredClone(s.info.metadata);
        if (s.instructions !== undefined) child.instructions = structuredClone(s.instructions);
        const childTree = await getEntries(pi);
        child.tree.leafId = childTree.leafId;
        inheritReplyRuns(s, child, childTree.entries);
        this.services.cache.ensureMessages(child);
        this.services.wirePi(child, pi);
        this.services.lifecycle.touch(child);
        this.services.persistMeta(child);
        this.services.emit(child.info.directory, { type: "session.created", properties: { info: child.info } });
        return child.info;
      }),
    );
  }

  async revert(sessionId: string, messageID: string): Promise<OCSession> {
    return this.treeSession(sessionId, async (s, pi) => {
      const tree = await this.syncTree(s, true);
      // OpenChamber renders its own reverted-message dock from session.revert.
      if (!(await revertConversation(s, pi, tree, messageID))) return s.info;
      this.services.persistMeta(s);
      this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
      this.services.emit(s.info.directory, {
        type: "session.revert.staged",
        properties: { sessionID: s.info.id, revert: { messageID } },
      });
      return s.info;
    });
  }

  async unrevert(sessionId: string): Promise<OCSession> {
    return this.treeSession(sessionId, async (s, pi) => {
      await this.syncTree(s, true);
      if (!(await unrevertConversation(s, pi))) return s.info;
      this.services.persistMeta(s);
      this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
      this.services.emit(s.info.directory, { type: "session.revert.cleared", properties: { sessionID: s.info.id } });
      return s.info;
    });
  }

  async commitRevert(sessionId: string): Promise<void> {
    await this.treeSession(sessionId, async (s, pi) => {
      await this.commitRevertLive(s, pi);
      return s.info;
    });
  }

  private async treeSession(
    sessionId: string,
    action: (s: ManagedSession, pi: PiRpcClient) => Promise<OCSession>,
  ): Promise<OCSession> {
    const s = this.services.get(sessionId);
    if (!s) throw new SessionTreeError(`unknown session: ${sessionId}`);
    return this.services.operations.run(s, async () => {
      if (s.status.type !== "idle" || s.hasPendingInteraction()) {
        throw new SessionTreeError("Session is busy; stop the turn before changing the conversation");
      }
      // Stopping the turn does not stop a background subagent; it ends on its own or when cancelled.
      if (s.hasRunningChildren()) {
        throw new SessionTreeError(
          "A subagent of this session is still running; wait for it to finish before changing the conversation",
        );
      }
      // OmO hands a queued continuation to whatever branch is live when a turn takes it, even after a restart
      // (core/lifecycle-session-binding.js), so the conversation must not move under it. History drops records the
      // transcript already holds.
      this.services.cache.ensureMessages(s);
      if (Object.keys(s.tree.queuedInputs ?? {}).length > 0) {
        throw new SessionTreeError(
          "A continuation is still queued for the agent's next turn; send a message to deliver it before changing the conversation",
        );
      }
      if (!s.pi) await this.services.revive(s);
      const pi = s.pi;
      if (!pi) throw new SessionTreeError("Session cannot be resumed");
      return action(s, pi);
    });
  }

  async syncTree(s: ManagedSession, treeOperation = false) {
    const pi = s.pi;
    if (!pi) throw new SessionTreeError("Session has no OmO process");
    if (treeOperation) this.services.cache.refreshMessageCache(s);
    else this.services.cache.ensureMessages(s);
    const admissions = s.tree.localShellTurns?.length;
    // Outside a tree operation this runs after every admitted steer, mid-turn.
    let tree = await getEntries(pi, undefined, !treeOperation);
    if (treeOperation && s.piPath !== undefined) {
      const disk = readSessionTree(s.piPath);
      const known = new Set(tree.entries.map((entry) => entry.id));
      if (tree.unverifiedPrefix || disk.leafId !== tree.leafId || disk.entries.some((entry) => !known.has(entry.id))) {
        // Only idle user tree operations can replace a stale native runtime.
        const saved = s.tree.leafId;
        const response = await pi.command<{ cancelled?: boolean }>(
          { type: "switch_session", sessionPath: s.piPath },
          RPC_COMMAND_TIMEOUT_MS,
        );
        if (!response.success || response.data?.cancelled)
          throw new SessionTreeError(response.error ?? "Native tree refresh was cancelled");
        try {
          const leaf = saved === undefined ? undefined : await navigate(pi, saved);
          tree = await getEntries(pi);
          if (leaf !== undefined && !restoredLeaf(tree, leaf))
            throw new SessionTreeError("Native tree refresh did not restore the saved navigation");
          if (leaf !== undefined) s.tree.leafId = leaf;
        } catch (error) {
          await this.services.lifecycle.dormant(s);
          throw error;
        }
      }
    }
    bindMessageEntries(s, tree);
    if (admissions) this.services.cache.refreshMessageCache(s);
    this.services.persistMeta(s);
    return tree;
  }

  async commitRevertLive(s: ManagedSession, pi: PiRpcClient): Promise<void> {
    const revert = s.tree.revert;
    if (revert === undefined) return;
    const boundary = s.messages?.findIndex((message) => message.info.id === revert.messageID) ?? -1;
    if (boundary >= 0) {
      for (const message of s.messages?.splice(boundary) ?? []) {
        this.services.emit(s.info.directory, {
          type: "message.removed",
          properties: { sessionID: s.info.id, messageID: message.info.id },
        });
      }
    }
    delete s.tree.revert;
    delete s.info.revert;
    bindMessageEntries(s, await getEntries(pi));
    this.services.persistMeta(s);
    this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    this.services.emit(s.info.directory, {
      type: "session.revert.committed",
      properties: { sessionID: s.info.id, to: revert.messageID },
    });
  }
}
