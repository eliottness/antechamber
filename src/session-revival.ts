import { existsSync } from "node:fs";
import type { ApprovalBridge } from "./approvals.js";
import type { SessionLifecycle } from "./lifecycle.js";
import type { ManagedSession } from "./managed-session.js";
import { PiRpcClient } from "./pi-rpc.js";
import { syncRecordVariant, type SessionModels } from "./session-models.js";
import type { SessionStopNotices } from "./session-stop-notices.js";
import {
  bindMessageEntries,
  branchEntries,
  getEntries,
  navigate,
  readSessionTree,
  restoredLeaf,
  SessionTreeError,
} from "./session-tree.js";
import { setThinkingLevel, type ThinkingState } from "./thinking-levels.js";

export interface PiState {
  /** pi reports `null` before a model is resolved. */
  model: { id: string; provider: string } | null;
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  thinkingLevel?: string;
  pendingQuestions?: unknown;
}

interface SessionRevivalServices {
  readonly lifecycle: Pick<SessionLifecycle, "run" | "makeRoom" | "clock" | "touch">;
  readonly isRegistered: (s: ManagedSession) => boolean;
  readonly refreshMessageCache: (s: ManagedSession) => void;
  readonly approvalsFor: (s: ManagedSession) => ApprovalBridge;
  readonly wirePi: (s: ManagedSession, pi: PiRpcClient) => void;
  readonly applyNativeTitle: (s: ManagedSession, value: unknown) => void;
  readonly models: Pick<SessionModels, "applyPiModel">;
  readonly persistMeta: (s: ManagedSession) => void;
  readonly stops: Pick<SessionStopNotices, "reportRevivalStop">;
}

export class SessionRevival {
  constructor(private readonly services: SessionRevivalServices) {}

  /** Spawn pi against the session's JSONL file and adopt it as live. */
  async revive(s: ManagedSession): Promise<void> {
    return this.services.lifecycle.run(() => this.reviveLive(s));
  }

  private async reviveLive(s: ManagedSession): Promise<void> {
    if (!this.services.isRegistered(s)) throw new Error(`session was deleted: ${s.info.id}`);
    if (s.pi !== undefined) return; // Concurrent prompts share one revival.
    const restored = s.restored;
    if (restored === undefined) throw new Error(`session is not restorable: ${s.info.id}`);
    if (!existsSync(restored.piPath)) throw new Error(`pi session file is gone: ${restored.piPath}`);
    this.services.refreshMessageCache(s);
    await this.services.lifecycle.makeRoom();
    const resumedLeaf = readSessionTree(restored.piPath).leafId;
    const pi = new PiRpcClient({
      cwd: s.info.directory,
      args: ["--session", restored.piPath],
      clock: this.services.lifecycle.clock,
    });
    s.pi = pi;
    s.approvals = this.services.approvalsFor(s);
    this.services.wirePi(s, pi);
    try {
      const state = await pi.command<PiState>({ type: "get_state" });
      if (!state.success || !state.data) throw new Error(`pi get_state failed on resume: ${state.error ?? "no data"}`);
      s.approvals.hydrate(state.data.pendingQuestions);
      if (s.titleSource === "user") {
        const renamed = await pi.command({ type: "set_session_name", name: s.info.title });
        if (!renamed.success) throw new Error(renamed.error ?? "session rename rejected");
      } else {
        this.services.applyNativeTitle(s, state.data.sessionName);
      }
      // Restore selection before publishing a runtime that prompts can use.
      const thinking: ThinkingState =
        state.data.thinkingLevel === undefined ? {} : { thinkingLevel: state.data.thinkingLevel };
      // Startup reads: an agent that does not answer them is hung, so their timeout stops it.
      await setThinkingLevel(thinking, pi, s.thinkingLevel, true);
      let tree = await getEntries(pi, undefined, true);
      const saved = s.tree.leafId;
      // Resume hooks can already be streaming on this branch. Navigating back would
      // discard their progress, and OmO rejects even a no-op navigation while streaming.
      if (
        saved !== undefined &&
        saved !== tree.leafId &&
        (s.tree.revert || resumedLeaf !== saved || !branchEntries(tree).some((entry) => entry.id === saved))
      ) {
        const leaf = await navigate(pi, saved);
        tree = await getEntries(pi, undefined, true);
        if (!restoredLeaf(tree, leaf)) throw new SessionTreeError("Revival did not restore the saved navigation");
        s.tree.leafId = leaf;
      }
      bindMessageEntries(s, tree);
      if (thinking.thinkingLevel !== undefined) s.thinkingLevel = thinking.thinkingLevel;
      s.piPath = restored.piPath;
      s.piSessionId = restored.piSessionId;
      this.services.models.applyPiModel(s, state.data.model?.provider, state.data.model?.id);
      syncRecordVariant(s);
      this.services.refreshMessageCache(s);
      this.services.persistMeta(s);
      delete s.restored;
      this.services.lifecycle.touch(s);
    } catch (error) {
      s.unwirePi?.();
      s.pi = undefined;
      delete s.approvals;
      await pi.dispose();
      // Unwired above, so onExit cannot report a stop that ended the revival (crash, cold-start timeout).
      // Read the reason after dispose: a closed stdout is corrected to the exit status once the exit arrives.
      this.services.stops.reportRevivalStop(s, pi, error);
      throw error;
    }
  }
}
