import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentName } from "./agent-name.js";
import type { ManagedSession } from "./managed-session.js";
import { durableShellTree } from "./session-tree.js";
import {
  emptyTokens,
  ocIdFor,
  piSessionDir,
  piSessionsRootMtime,
  readSessionFileMeta,
  scanAllPiSessions,
  scanPiSessions,
  type ScannedSession,
  type SessionSelection,
  type SessionStore,
} from "./session-store.js";
import type { OCModelRef, OCSession } from "./types.js";
import { ADAPTER_VERSION } from "./version.js";

const SESSION_SCAN_CACHE_TTL_MS = 5_000;
const PI_FILE_RESOLVE_ATTEMPTS = 10;
const PI_FILE_RESOLVE_RETRY_MS = 200;

/**
 * A dormant session's record as OmO will resume it. OpenChamber 2.x restores a reopened session's effort
 * from this record and resends it, so the model and level come together from the file; the registry only
 * fills in when the file records no model.
 */
function dormantModel(
  file: SessionSelection,
  registry: { providerID: string; modelID: string; variant?: string } | undefined,
): { model: OCModelRef; variant: string } | undefined {
  if (file.model !== undefined) return { model: file.model, variant: file.thinkingLevel ?? "default" };
  if (registry === undefined) return undefined;
  return {
    model: { providerID: registry.providerID, modelID: registry.modelID },
    variant: registry.variant ?? "default",
  };
}

/** pi writes `<ts>_<sessionId>.jsonl` at startup — poll briefly for it. */
export async function resolvePiFile(directory: string, piSessionId: string): Promise<string | undefined> {
  const dir = piSessionDir(directory);
  const suffix = `_${piSessionId}.jsonl`;
  for (let attempt = 0; attempt < PI_FILE_RESOLVE_ATTEMPTS; attempt++) {
    try {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(suffix)) return join(dir, name);
      }
    } catch {
      /* session dir may not exist until pi writes the first entry */
    }
    await new Promise((resolve) => setTimeout(resolve, PI_FILE_RESOLVE_RETRY_MS));
  }
  return undefined;
}

interface SessionDiscoveryServices {
  readonly sessions: Map<string, ManagedSession>;
  readonly store: Pick<SessionStore, "idFor" | "get" | "directories" | "batch">;
  readonly defaultDirectory: string | undefined;
  readonly markOwned: (piSessionId: string, directory: string) => void;
  readonly wireSession: (s: ManagedSession) => void;
  readonly restoreChildren: () => void;
  readonly applyNativeTitle: (s: ManagedSession, value: unknown) => void;
}

export class SessionDiscovery {
  /** directory → last scan freshness (pi dir mtime + wall clock). */
  private readonly scanCache = new Map<string, { mtimeMs: number; at: number }>();
  /** freshness of the all-directories scan (see listAll). */
  private scanAllCache: { mtimeMs: number; at: number } | undefined;

  constructor(private readonly services: SessionDiscoveryServices) {}

  list(directory?: string): OCSession[] {
    return this.services.store.batch(() => {
      this.refreshNativeTitles();
      this.services.restoreChildren();
      if (directory !== undefined) {
        this.ensureScanned(directory);
        return [...this.services.sessions.values()].filter((s) => s.info.directory === directory).map((s) => s.info);
      }
      // Unfiltered: keep the old semantics — live sessions only.
      return [...this.services.sessions.values()].filter((s) => s.restored === undefined).map((s) => s.info);
    });
  }

  /**
   * Every restorable session on disk (all directories) plus live ones. Backs the
   * directory-less `/experimental/session` list OpenChamber reads for its
   * global/recent view; `list(directory)` stays the per-project source of truth.
   */
  listAll(): OCSession[] {
    return this.services.store.batch(() => {
      this.refreshNativeTitles();
      this.ensureAllScanned();
      this.services.restoreChildren();
      // Dormant usage comes from the registry: parsing every transcript here stalled startup for minutes.
      return [...this.services.sessions.values()].map((s) => s.info);
    });
  }

  private refreshNativeTitles(): void {
    for (const s of this.services.sessions.values()) this.refreshNativeTitle(s);
  }

  refreshNativeTitle(s: ManagedSession): void {
    if (s.pi !== undefined || s.restored === undefined || !existsSync(s.restored.piPath)) return;
    const metadata = readSessionFileMeta(s.restored.piPath, s.restored.piSessionId);
    if (metadata.titleSource === "native") this.services.applyNativeTitle(s, metadata.title);
    // Not revived here yet, so nothing cached overrides what OmO will resume with, which another client may change.
    const resumed = s.thinkingLevel === undefined ? dormantModel(metadata, undefined) : undefined;
    if (resumed !== undefined) {
      s.model = resumed.model;
      s.info.model = { id: resumed.model.modelID, providerID: resumed.model.providerID, variant: resumed.variant };
    }
  }

  /** pi paths/ids already represented in memory — shared by both scans. */
  private knownSessionKeys(): { paths: Set<string>; piIds: Set<string> } {
    const paths = new Set<string>();
    const piIds = new Set<string>();
    for (const s of this.services.sessions.values()) {
      const p = s.piPath ?? s.restored?.piPath;
      if (p !== undefined) paths.add(p);
      if (s.piSessionId !== undefined) piIds.add(s.piSessionId);
      if (s.restored !== undefined) piIds.add(s.restored.piSessionId);
    }
    return { paths, piIds };
  }

  /** Adopt dormant sessions for pi files in `directory` not tracked yet. */
  ensureScanned(directory: string): void {
    const dirPath = piSessionDir(directory);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(dirPath).mtimeMs;
    } catch {
      return; // no sessions recorded for this directory yet
    }
    const cached = this.scanCache.get(directory);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && Date.now() - cached.at < SESSION_SCAN_CACHE_TTL_MS)
      return;
    this.scanCache.set(directory, { mtimeMs, at: Date.now() });

    const { paths, piIds } = this.knownSessionKeys();
    for (const sc of scanPiSessions(directory)) {
      if (paths.has(sc.piPath) || piIds.has(sc.piSessionId)) continue;
      this.adopt(sc);
    }
  }

  /** Adopt every restorable pi session on disk, regardless of directory. */
  private ensureAllScanned(): void {
    const mtimeMs = piSessionsRootMtime();
    if (mtimeMs === undefined) return; // no sessions recorded yet
    const cached = this.scanAllCache;
    if (cached !== undefined && cached.mtimeMs === mtimeMs && Date.now() - cached.at < SESSION_SCAN_CACHE_TTL_MS)
      return;
    this.scanAllCache = { mtimeMs, at: Date.now() };

    const { paths, piIds } = this.knownSessionKeys();
    for (const sc of scanAllPiSessions()) {
      if (paths.has(sc.piPath) || piIds.has(sc.piSessionId)) continue;
      this.adopt(sc);
    }
  }

  adopt(sc: ScannedSession): ManagedSession {
    const ocId = this.services.store.idFor(sc.piSessionId) ?? ocIdFor(sc.piSessionId);
    const reg = this.services.store.get(ocId);
    const titleSource =
      reg?.titleSource ??
      (reg?.title && reg.title !== "New session" && reg.title !== sc.fallbackTitle ? "user" : "fallback");
    const useRegistry = titleSource === "user" || (sc.titleSource !== "native" && titleSource === "generated");
    const resumed = dormantModel(sc, reg?.model);
    const tree: ManagedSession["tree"] = durableShellTree(reg?.tree ?? { messageEntries: {} });
    const info: OCSession = {
      id: ocId,
      projectID: sc.directory,
      directory: sc.directory,
      title: useRegistry ? (reg?.title ?? sc.title) : sc.title,
      agent: reg?.agent ?? getAgentName(),
      slug: sc.piSessionId,
      path: "",
      summary: { additions: 0, deletions: 0, files: 0 },
      tokens: reg?.usage !== undefined ? structuredClone(reg.usage.tokens) : emptyTokens(),
      ...(reg?.usage !== undefined ? { cost: reg.usage.cost } : {}),
      ...(reg?.metadata !== undefined ? { metadata: reg.metadata } : {}),
      ...(reg?.parentID !== undefined ? { parentID: reg.parentID } : {}),
      ...(reg?.parentMessageID !== undefined ? { parentMessageID: reg.parentMessageID } : {}),
      ...(resumed !== undefined
        ? {
            model: { id: resumed.model.modelID, providerID: resumed.model.providerID, variant: resumed.variant },
          }
        : {}),
      ...(reg?.tree?.revert ? { revert: { messageID: reg.tree.revert.messageID } } : {}),
      version: ADAPTER_VERSION,
      time: {
        created: sc.created,
        updated: Math.max(sc.updated, reg?.updated ?? 0),
        ...(reg?.archived ? { archived: reg.archived } : {}),
        ...(reg?.viewed !== undefined ? { viewed: reg.viewed } : {}),
        ...(tree.lastIdle !== undefined ? { idle: tree.lastIdle } : {}),
      },
    };
    const managed: ManagedSession = {
      tree,
      titleSource: useRegistry ? titleSource : (sc.titleSource ?? "fallback"),
      info,
      pi: undefined,
      messages: undefined,
      status: { type: "idle" },
      model: resumed?.model,
      streaming: undefined,
      toolByCallId: new Map(),
      restored: { piSessionId: sc.piSessionId, piPath: sc.piPath },
      hasPendingInteraction: () => false,
      hasRunningChildren: () => false,
      ...(reg?.lastStop !== undefined ? { lastStop: reg.lastStop } : {}),
      ...(reg?.instructions !== undefined ? { instructions: structuredClone(reg.instructions) } : {}),
    };
    this.services.sessions.set(ocId, managed);
    if (reg?.connectorOwned === true) this.services.markOwned(sc.piSessionId, sc.directory);
    this.services.wireSession(managed);
    return managed;
  }

  /** Resolve a bare session id (e.g. deep link after restart) via known directories. */
  resolveRestored(sessionId: string): ManagedSession | undefined {
    const reg = this.services.store.get(sessionId);
    // A child row's piPath is the adapter's own archive; only the subagent bridge may restore it.
    if (reg?.deleted || reg?.task) return undefined;
    if (reg && existsSync(reg.piPath)) {
      return this.adopt({
        piSessionId: reg.piSessionId,
        piPath: reg.piPath,
        directory: reg.directory,
        ...readSessionFileMeta(reg.piPath, reg.piSessionId),
        created: reg.created,
        updated: reg.updated,
      });
    }
    const dirs = new Set<string>([
      ...this.services.store.directories(),
      ...[...this.services.sessions.values()].map((s) => s.info.directory),
    ]);
    if (this.services.defaultDirectory !== undefined) dirs.add(this.services.defaultDirectory);
    for (const dir of dirs) {
      this.ensureScanned(dir);
      const hit = this.services.sessions.get(sessionId);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
}
