import { statSync } from "node:fs";
import { getAgentName, getExposedAgentNames } from "./agent-name.js";
import { RequestBodyError } from "./http.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import { sessionUsageEntry, type SessionStore } from "./session-store.js";
import { durableShellTree } from "./session-tree.js";
import type { OCSession } from "./types.js";

interface SessionMetadataServices {
  readonly get: (sessionId: string) => ManagedSession | undefined;
  readonly emit: EventSink;
  readonly saveChild: (sessionId: string) => boolean;
  readonly isOwned: (piSessionId: string) => boolean;
  readonly writeRecord: SessionStore["set"];
}

/** The fields a session update may change; an absent field keeps its current value. */
export interface SessionPatch {
  title?: string | undefined;
  archived?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  agent?: string | undefined;
}

export class SessionMetadata {
  constructor(private readonly services: SessionMetadataServices) {}

  applyNativeTitle(s: ManagedSession, value: unknown): void {
    if (s.titleSource === "user" || typeof value !== "string") return;
    const title = value.trim().replace(/\s+/g, " ");
    if (title === "" || title === s.info.title) return;
    s.info.title = title;
    s.titleSource = "native";
    s.info.time.updated = Date.now();
    this.persistMeta(s);
    this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    this.services.emit(s.info.directory, { type: "session.renamed", properties: { sessionID: s.info.id, title } });
  }

  /**
   * PATCH /session/{id} — rename and/or archive. OpenChamber archives with
   * `{ time: { archived: Date.now() } }` and unarchives with `archived: 0`
   * (SDK v2 session.update); `title` is only touched when actually sent,
   * otherwise an archive-only PATCH would blank the title.
   */
  async update(sessionId: string, patch: SessionPatch): Promise<OCSession | undefined> {
    const s = this.services.get(sessionId);
    if (!s) return undefined;
    if (patch.agent !== undefined && !getExposedAgentNames().includes(patch.agent))
      throw new RequestBodyError(400, `unknown agent: ${patch.agent}`);
    const previousTitle = s.info.title;
    const previousAgent = s.info.agent ?? getAgentName();
    const wasArchived = s.info.time.archived !== undefined;
    if (typeof patch.title === "string" && patch.title.trim() !== "") {
      const title = patch.title.trim().replace(/\s+/g, " ");
      if (s.pi !== undefined) {
        const renamed = await s.pi.command({ type: "set_session_name", name: title });
        if (!renamed.success) throw new Error(renamed.error ?? "session rename rejected");
      }
      s.info.title = title;
      s.titleSource = "user";
    }
    if (patch.metadata !== undefined) s.info.metadata = patch.metadata;
    if (patch.agent !== undefined) s.info.agent = patch.agent;
    if (patch.archived !== undefined) {
      if (patch.archived > 0) s.info.time.archived = patch.archived;
      else delete s.info.time.archived; // 0 = unarchive
    }
    s.info.time.updated = Date.now();
    // Child sessions have no pi path of their own, so persistMeta would skip them.
    if (!this.services.saveChild(s.info.id)) this.persistMeta(s);
    this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    if (s.info.title !== previousTitle)
      this.services.emit(s.info.directory, {
        type: "session.renamed",
        properties: { sessionID: sessionId, title: s.info.title },
      });
    if ((s.info.agent ?? getAgentName()) !== previousAgent)
      this.services.emit(s.info.directory, {
        type: "session.agent.selected",
        properties: { sessionID: sessionId, agent: s.info.agent ?? getAgentName(), previous: previousAgent },
      });
    if ((s.info.time.archived !== undefined) !== wasArchived)
      this.services.emit(s.info.directory, {
        type: s.info.time.archived !== undefined ? "session.archived" : "session.unarchived",
        properties: { sessionID: sessionId },
      });
    return s.info;
  }

  /** Mark only the idle boundary that the caller actually observed. */
  view(sessionId: string, idle: number): void {
    const s = this.services.get(sessionId);
    if (
      s === undefined ||
      s.info.time.idle === undefined ||
      idle > s.info.time.idle ||
      (s.info.time.viewed !== undefined && s.info.time.viewed >= idle)
    )
      return;
    s.info.time.viewed = idle;
    this.persistMeta(s);
    this.services.emit(s.info.directory, { type: "session.viewed", properties: { sessionID: sessionId, idle } });
  }

  putInstruction(sessionId: string, key: string, value: unknown): void {
    const s = this.services.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const previous = s.instructions?.[key];
    if (
      previous?.removed !== true &&
      previous !== undefined &&
      JSON.stringify(previous.value) === JSON.stringify(value)
    )
      return;
    (s.instructions ??= {})[key] = { value };
    this.persistMeta(s);
  }

  removeInstruction(sessionId: string, key: string): void {
    const s = this.services.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const instructions = s.instructions;
    const previous = instructions?.[key];
    if (instructions === undefined || previous === undefined || previous.removed) return;
    instructions[key] = { value: null, removed: true };
    this.persistMeta(s);
  }

  /** Registry write for adapter-owned metadata (title override, pi path). */
  persistMeta(s: ManagedSession): void {
    for (const message of s.messages ?? []) {
      if (s.localMessageIds?.has(message.info.id)) continue;
      (s.tree.messageParts ??= {})[message.info.id] = message.parts.map((part) => part.id);
    }
    const piPath = s.piPath ?? s.restored?.piPath;
    const piSessionId = s.piSessionId ?? s.restored?.piSessionId;
    if (piPath === undefined || piSessionId === undefined) return;
    // Only a live runtime vouches for the file contents; dormant saves keep the previous marker.
    if (s.pi !== undefined) {
      const size = statSync(piPath, { throwIfNoEntry: false })?.size;
      if (size !== undefined) s.tree.fileSize = size;
    }
    this.services.writeRecord(s.info.id, {
      ...(this.services.isOwned(piSessionId) ? { connectorOwned: true } : {}),
      tree: durableShellTree(s.tree),
      piSessionId,
      piPath,
      directory: s.info.directory,
      // "New session" is a placeholder — let the scan-derived title win.
      ...(s.info.title !== "New session" ? { title: s.info.title } : {}),
      ...(s.titleSource !== undefined ? { titleSource: s.titleSource } : {}),
      ...(s.info.time.archived !== undefined ? { archived: s.info.time.archived } : {}),
      ...(s.info.time.viewed !== undefined ? { viewed: s.info.time.viewed } : {}),
      ...(s.info.metadata !== undefined ? { metadata: s.info.metadata } : {}),
      ...(s.instructions !== undefined ? { instructions: s.instructions } : {}),
      ...(s.info.agent !== undefined ? { agent: s.info.agent } : {}),
      ...(s.info.parentID !== undefined ? { parentID: s.info.parentID } : {}),
      ...(s.info.parentMessageID !== undefined ? { parentMessageID: s.info.parentMessageID } : {}),
      ...(s.model !== undefined ? { model: { providerID: s.model.providerID, modelID: s.model.modelID } } : {}),
      ...(s.lastStop !== undefined ? { lastStop: s.lastStop } : {}),
      ...sessionUsageEntry(s.info),
      created: s.info.time.created,
      updated: s.info.time.updated,
    });
  }
}
