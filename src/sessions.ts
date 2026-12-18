/**
 * Session registry: one OpenCode session maps to one `pi --mode rpc` process.
 * Composes the live event bridge and restored-session history reconstruction.
 */

import { unlinkSync } from "node:fs";
import { getAgentName, getExposedAgentNames } from "./agent-name.js";
import { ApprovalBridge, extensionUiRequestFrom, type PendingPermission, type PendingQuestion } from "./approvals.js";
import { ConversationQueue } from "./conversation-queue.js";
import { errorMessage } from "./guards.js";
import { HttpError, RequestBodyError } from "./http.js";
import { SessionLifecycle, type LifecycleOptions } from "./lifecycle.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import { MonitorSessions } from "./monitor-sessions.js";
import { OmoShells } from "./omo-shells.js";
import { id, PiEventTranslator } from "./pi-event-translation.js";
import { describeStop, PiRpcClient, type PiRpcCommand, type PiRpcResponse } from "./pi-rpc.js";
import { announceSessionNotice } from "./session-commands.js";
import { sessionDiff } from "./session-diff.js";
import { resolvePiFile, SessionDiscovery } from "./session-discovery.js";
import { parsePiSessionText } from "./session-history.js";
import { stopSessionHosts } from "./session-hosts.js";
import { SessionMessageCache } from "./session-message-cache.js";
import { SessionMetadata, type SessionPatch } from "./session-metadata.js";
import { SessionModels } from "./session-models.js";
import { moveSession } from "./session-move.js";
import { SessionPrompts } from "./session-prompts.js";
import { SessionRevival, type PiState } from "./session-revival.js";
import { SessionRpcOperations } from "./session-rpc-operations.js";
import { SessionStopNotices } from "./session-stop-notices.js";
import { ocIdFor, SessionStore } from "./session-store.js";
import { recordTurn } from "./session-tree.js";
import { SessionTreeOperations } from "./session-tree-operations.js";
import { SubagentBridge } from "./subagents.js";
import type { ModelSelection } from "./thinking-levels.js";
import type { Todo } from "./todo-bridge.js";
import type { OCMessageWithParts, OCModelRef, OCPromptPart, OCSession, OCSessionStatus } from "./types.js";
import { ADAPTER_VERSION } from "./version.js";
import { WorkStatusBridge } from "./work-status.js";

export type { ManagedSession } from "./managed-session.js";

export class SessionManager {
  private readonly events: PiEventTranslator;
  private disposed = false;
  private readonly operations: ConversationQueue;
  private readonly discovery: SessionDiscovery;
  private readonly cache: SessionMessageCache;
  private readonly metadata: SessionMetadata;
  private readonly models: SessionModels;
  private readonly prompts: SessionPrompts;
  private readonly tree: SessionTreeOperations;
  private readonly rpc: SessionRpcOperations;
  private readonly revival: SessionRevival;
  private readonly stops: SessionStopNotices;
  /** Connector-created session trees, including persisted ownership after restart. */
  private createdSessions = new Map<string, string>();
  private hostShutdown: Promise<void> | undefined;
  private sessions = new Map<string, ManagedSession>();
  private dirtyDiffs = new Set<string>();
  private diffEmissions = new Map<string, Promise<void>>();
  private readonly store: SessionStore;
  readonly lifecycle: SessionLifecycle;
  readonly subagents: SubagentBridge;
  readonly monitors: MonitorSessions;
  readonly workStatus: WorkStatusBridge;
  readonly shells: OmoShells;

  /** Called when an agent starts, stops or reports a change to its MCP servers. */
  onMcpSurfacesChanged: (() => void) | undefined;

  constructor(
    private emit: EventSink,
    store?: SessionStore,
    defaultDirectory?: string | undefined,
    lifecycleOptions: LifecycleOptions = {},
  ) {
    this.store = store ?? new SessionStore();
    this.lifecycle = new SessionLifecycle(() => this.sessions.values(), lifecycleOptions);
    this.subagents = new SubagentBridge(
      this.store,
      this.sessions,
      this.emit,
      (session, raw) => parsePiSessionText(session, getAgentName(), raw),
      (directory) => this.discovery.ensureScanned(directory),
    );
    this.monitors = new MonitorSessions(this.sessions, this.emit);
    this.workStatus = new WorkStatusBridge(this.monitors);
    this.shells = new OmoShells(this.sessions, this.monitors, this.workStatus, this.emit);
    const get = (sessionId: string) => this.get(sessionId);
    const publish: EventSink = (directory, event) => this.emit(directory, event);
    const revive = (s: ManagedSession) => this.revival.revive(s);
    const touch = (s: ManagedSession) => this.lifecycle.touch(s);
    const persistMeta = (s: ManagedSession) => this.metadata.persistMeta(s);
    const ensureMessages = (s: ManagedSession) => this.ensureMessages(s);
    const applyNativeTitle = (s: ManagedSession, value: unknown) => this.applyNativeTitle(s, value);
    const markOwned = (piSessionId: string, directory: string) => this.createdSessions.set(piSessionId, directory);
    this.operations = new ConversationQueue(this.lifecycle);
    this.metadata = new SessionMetadata({
      get,
      emit: publish,
      isOwned: (id) => this.createdSessions.has(id),
      writeRecord: (id, record) => this.store.set(id, record),
      saveChild: (id) => this.subagents.save(id),
    });
    this.discovery = new SessionDiscovery({
      sessions: this.sessions,
      store: this.store,
      defaultDirectory,
      markOwned,
      applyNativeTitle,
      wireSession: (s) => this.wireSession(s),
      restoreChildren: () => this.subagents.restoreAll(),
    });
    this.cache = new SessionMessageCache({
      subagents: this.subagents,
      monitors: this.monitors,
      store: this.store,
      persistMeta,
      emit: publish,
    });
    this.models = new SessionModels({ revive, persistMeta, emit: publish });
    this.events = new PiEventTranslator({
      emit: publish,
      subagents: this.subagents,
      monitors: this.monitors,
      workStatus: this.workStatus,
      shells: this.shells,
      store: this.store,
      dirtyDiffs: this.dirtyDiffs,
      ensureMessages,
      applyNativeTitle,
      persistMeta,
      applyPiModel: (s, provider, modelId) => this.models.applyPiModel(s, provider, modelId),
      emitDiff: (s) => this.emitDiff(s),
    });
    this.tree = new SessionTreeOperations({
      get,
      operations: this.operations,
      lifecycle: this.lifecycle,
      cache: this.cache,
      revive,
      persistMeta,
      emit: publish,
      markOwned,
      adopt: (sc) => this.discovery.adopt(sc),
      wirePi: (s, pi) => this.wirePi(s, pi),
    });
    this.stops = new SessionStopNotices({
      persistMeta,
      emit: publish,
      ensureMessages,
      appendMessage: (id, message) => this.appendMessage(id, message),
      emitPart: (s, part) => this.events.emitPart(s, part),
      reportPersistenceError: (s, error) => this.reportPersistenceError(s, error),
    });
    this.revival = new SessionRevival({
      lifecycle: this.lifecycle,
      isRegistered: (s) => this.sessions.get(s.info.id) === s,
      refreshMessageCache: (s) => this.cache.refreshMessageCache(s),
      approvalsFor: (s) => this.approvalsFor(s),
      wirePi: (s, pi) => this.wirePi(s, pi),
      applyNativeTitle,
      models: this.models,
      persistMeta,
      stops: this.stops,
    });
    this.prompts = new SessionPrompts({
      revive,
      touch,
      ensureMessages,
      persistMeta,
      emit: publish,
      models: this.models,
      tree: this.tree,
      events: this.events,
      emitUnknownError: (s, message) => this.emitUnknownError(s, message),
      announceNotice: (session, message, created) =>
        announceSessionNotice({ sessions: this, session, emit: this.emit }, message, undefined, created),
    });
    this.rpc = new SessionRpcOperations({
      get,
      operations: this.operations,
      cache: this.cache,
      revive,
      touch,
      events: this.events,
      emit: publish,
      publishUpdate: (sessionId) => this.update(sessionId, {}),
    });
  }

  async create(
    directory: string,
    title?: string,
    parentID?: string,
    options: { id?: string; agent?: string; model?: ModelSelection; metadata?: Record<string, unknown> } = {},
  ): Promise<OCSession> {
    if (options.agent !== undefined && !getExposedAgentNames().includes(options.agent))
      throw new RequestBodyError(400, `unknown agent: ${options.agent}`);
    return this.lifecycle.run(() => this.createLive(directory, title, parentID, options));
  }

  private async createLive(
    directory: string,
    title?: string,
    parentID?: string,
    options: { id?: string; agent?: string; model?: ModelSelection; metadata?: Record<string, unknown> } = {},
  ): Promise<OCSession> {
    if (options.id !== undefined && (options.id === "" || this.get(options.id) !== undefined))
      throw new RequestBodyError(400, "session id must be nonempty and unused");
    await this.lifecycle.makeRoom();
    const pi = new PiRpcClient({ cwd: directory, clock: this.lifecycle.clock });
    const state = await pi.command<PiState>({ type: "get_state" }).catch(async (error: unknown) => {
      await pi.dispose();
      throw error;
    });
    if (!state.success || !state.data) {
      await pi.dispose();
      throw new Error(`pi get_state failed: ${state.error ?? "no data"}`);
    }

    const now = Date.now();
    // Deterministic id derived from pi's session id, so a session keeps the
    // same OpenChamber id across adapter restarts (create once, restore later).
    const piSessionId =
      typeof state.data.sessionId === "string" && state.data.sessionId !== "" ? state.data.sessionId : undefined;
    if (piSessionId !== undefined) this.createdSessions.set(piSessionId, directory);
    const info: OCSession = {
      id: options.id ?? (piSessionId !== undefined ? ocIdFor(piSessionId) : id("ses")),
      projectID: directory,
      directory,
      title: title?.trim() || "New session",
      version: ADAPTER_VERSION,
      time: { created: now, updated: now },
      agent: options.agent ?? getAgentName(),
      slug: piSessionId ?? id("session"),
      path: "",
      summary: { additions: 0, deletions: 0, files: 0 },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(parentID !== undefined ? { parentID } : {}),
    };

    // OmO writes its session file before it answers get_state, so a session list in that window can adopt the file
    // as a dormant session under the md5 id. Child tasks would then attach to that twin, not to this session.
    if (piSessionId !== undefined) {
      for (const [key, twin] of this.sessions) {
        if (twin.pi !== undefined || twin.restored?.piSessionId !== piSessionId) continue;
        this.sessions.delete(key);
        if (this.store.get(key) !== undefined) this.store.remove(key);
        if (key !== info.id)
          this.emit(twin.info.directory, { type: "session.deleted", properties: { info: twin.info } });
      }
    }

    const managed: ManagedSession = {
      tree: { messageEntries: {} },
      titleSource: title?.trim() ? "user" : "fallback",
      info,
      pi,
      messages: [],
      status: { type: "idle" },
      model: undefined,
      initializing: true,
      streaming: undefined,
      toolByCallId: new Map(),
      hasPendingInteraction: () => false,
      hasRunningChildren: () => false,
      ...(piSessionId !== undefined ? { piSessionId } : {}),
      ...(state.data.thinkingLevel !== undefined ? { thinkingLevel: state.data.thinkingLevel } : {}),
    };
    let published = false;
    try {
      managed.approvals = this.approvalsFor(managed);
      this.sessions.set(info.id, managed);
      published = true;
      this.wireSession(managed);
      this.lifecycle.touch(managed);
      this.wirePi(managed, pi);

      this.models.applyPiModel(managed, state.data.model?.provider, state.data.model?.id);
      if (options.model !== undefined) await this.setModel(info.id, options.model);
      this.emit(directory, { type: "session.created", properties: { info } });
      delete managed.initializing;

      // Bind pi's session file so the session survives adapter restarts. pi
      // reports the path directly; fall back to a background scan for older pi
      // versions, and re-bind after the first prompt (pi persists lazily).
      if (typeof state.data.sessionFile === "string" && state.data.sessionFile !== "") {
        managed.piPath = state.data.sessionFile;
        this.metadata.persistMeta(managed);
      } else if (piSessionId !== undefined) {
        void resolvePiFile(directory, piSessionId)
          .then((piPath) => {
            if (this.sessions.get(info.id) !== managed || piPath === undefined || managed.piPath !== undefined) return;
            managed.piPath = piPath;
            this.metadata.persistMeta(managed);
          })
          .catch((error: unknown) => {
            if (this.sessions.get(info.id) === managed) this.reportPersistenceError(managed, error);
          });
      }

      if (managed.titleSource === "user") {
        const renamed = await pi.command({ type: "set_session_name", name: info.title });
        if (!renamed.success) throw new Error(renamed.error ?? "session rename rejected");
      } else {
        this.applyNativeTitle(managed, state.data.sessionName);
      }
      const reconciled = await pi.command<PiState>({ type: "get_state" });
      if (reconciled.success) this.applyNativeTitle(managed, reconciled.data?.sessionName);
      return info;
    } catch (error) {
      if (published) await this.rollbackCreate(managed, piSessionId);
      else await pi.dispose();
      throw error;
    }
  }

  private async rollbackCreate(managed: ManagedSession, piSessionId: string | undefined): Promise<void> {
    this.sessions.delete(managed.info.id);
    if (piSessionId !== undefined) this.createdSessions.delete(piSessionId);
    managed.unwirePi?.();
    const pi = managed.pi;
    managed.pi = undefined;
    if (pi !== undefined) await pi.dispose();
    this.store.remove(managed.info.id);
    this.emit(managed.info.directory, { type: "session.deleted", properties: { info: managed.info } });
  }

  private applyNativeTitle(s: ManagedSession, value: unknown): void {
    this.metadata.applyNativeTitle(s, value);
  }

  private wirePi(s: ManagedSession, pi: PiRpcClient): void {
    s.unwirePi?.();
    const onEvent = (payload: Record<string, unknown>): void => {
      if (s.pi !== pi) return;
      if (payload.type === "loaded_surfaces_changed") this.onMcpSurfacesChanged?.();
      this.lifecycle.touch(s);
      s.approvals?.observeQuestion(payload);
      try {
        this.onPiEvent(s, payload);
      } catch (error) {
        this.reportPersistenceError(s, error);
      }
    };
    const onExtensionUI = (request: Record<string, unknown>): void => {
      if (s.pi !== pi) return;
      this.lifecycle.touch(s);
      const extensionRequest = extensionUiRequestFrom(request);
      if (extensionRequest !== undefined) s.approvals?.handle(extensionRequest);
    };
    const onExit = (code: number | null, signal: string | null): void => {
      if (s.pi !== pi) return;
      this.onMcpSurfacesChanged?.();
      // An agent that stopped on its own (timeout, broken pipe, crash) must say why: a notice card in the
      // transcript, the same error on the reply it interrupted, and a replay after an adapter restart.
      // Pending commands reject with the same PiStoppedError; prompt admission leaves it to this handler.
      // Without a stop reason antechamber disposed the process itself and keeps the plain notice.
      const reason = pi.stopReason;
      const message = reason === undefined ? `pi process exited (code=${code} signal=${signal})` : describeStop(reason);
      const error = { name: reason === undefined ? "UnknownError" : "AgentStoppedError", data: { message } };
      this.events.finishInterruptedRun(s, error);
      if (reason !== undefined) s.lastStop = { message, at: Date.now() };
      try {
        recordTurn(s);
        this.metadata.persistMeta(s);
      } catch (error) {
        this.reportPersistenceError(s, error);
      }
      delete s.interruptRequested;
      this.events.settleBackground(s);
      // Its task cards end with the run; the tasks themselves may still run in OmO's shared host.
      this.subagents.finishCalls(s.info.id, true);
      this.monitors.stopParent(s.info.id);
      this.workStatus.stopParent(s.info.id);
      this.shells.stopParent(s.info.id);
      void this.lifecycle
        .dormant(s)
        .catch((error: unknown) => console.error("[lifecycle] exit cleanup failed:", error));
      if (s.lastStop !== undefined && reason !== undefined) {
        this.stops.showExit(s, pi, s.lastStop);
      }
      this.emit(s.info.directory, { type: "session.error", properties: { sessionID: s.info.id, error } });
      this.events.setStatus(s, { type: "idle" });
    };
    pi.onEvent(onEvent);
    pi.onExtensionUI(onExtensionUI);
    pi.onExit(onExit);
    this.onMcpSurfacesChanged?.();
    s.unwirePi = () => {
      pi.off("event", onEvent);
      pi.off("extension_ui_request", onExtensionUI);
      pi.off("exit", onExit);
      delete s.unwirePi;
    };
  }

  /** Sessions with a running agent (in `directory`, if given), most recently used first; never revives a dormant one. */
  liveSessions(directory?: string): ManagedSession[] {
    if (this.disposed) return [];
    return [...this.sessions.values()]
      .filter((s) => s.pi !== undefined && (directory === undefined || s.info.directory === directory))
      .sort((a, b) => this.lifecycle.lastUsed(b) - this.lifecycle.lastUsed(a));
  }

  list(directory?: string): OCSession[] {
    return this.discovery.list(directory);
  }

  listAll(): OCSession[] {
    return this.discovery.listAll();
  }

  /** Reuse an already-running agent for directory-scoped catalog reads. Never revives a dormant session. */
  liveClient(directory: string): PiRpcClient | undefined {
    for (const session of this.sessions.values()) {
      if (session.info.directory === directory && session.pi !== undefined) return session.pi;
    }
    return undefined;
  }

  /** A session `list` already loaded, without reading its history as `get` does. */
  peek(sessionId: string): ManagedSession | undefined {
    return this.disposed ? undefined : this.sessions.get(sessionId);
  }

  get(sessionId: string): ManagedSession | undefined {
    return this.store.batch(() => {
      if (this.disposed) return undefined;
      const live = this.sessions.get(sessionId);
      if (live !== undefined) this.discovery.refreshNativeTitle(live);
      const s = live ?? this.subagents.restore(sessionId) ?? this.discovery.resolveRestored(sessionId);
      if (s?.restored !== undefined) this.ensureMessages(s);
      return s;
    });
  }

  async move(s: ManagedSession, directory: string): Promise<void> {
    const sessionID = s.info.id;
    if (this.operations.get(sessionID) || s.initializing || !this.lifecycle.quiescent(s)) {
      throw new HttpError(409, "SessionBusyError", "Session is busy");
    }
    await this.operations.run(s, () =>
      this.lifecycle.run(async () => {
        if (this.peek(sessionID) !== s) throw new HttpError(404, "NotFoundError", "Session no longer exists");
        const moved = await moveSession(s, directory, {
          lifecycle: this.lifecycle,
          owned: this.createdSessions,
          persistMeta: (session) => this.metadata.persistMeta(session),
        });
        if (!moved) return;
        this.onMcpSurfacesChanged?.();
        this.emit(s.info.directory, {
          type: "session.moved",
          properties: { sessionID, projectID: s.info.projectID, location: { directory: s.info.directory } },
        });
      }),
    );
  }

  async remove(sessionId: string): Promise<boolean> {
    return this.lifecycle.run(() => this.removeLive(sessionId));
  }

  private async removeLive(sessionId: string): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s) return false;
    s.approvals?.cancelAll();
    this.subagents.stopParent(sessionId);
    this.sessions.delete(sessionId);
    this.emit(s.info.directory, { type: "session.deleted", properties: { info: s.info } });
    await this.lifecycle.dormant(s);
    const piPath =
      this.subagents.owns(sessionId) || this.monitors.owns(sessionId) ? undefined : (s.piPath ?? s.restored?.piPath);
    const child = this.subagents.remove(sessionId);
    this.monitors.remove(sessionId);
    this.workStatus.stopParent(sessionId);
    this.shells.stopParent(sessionId);
    if (piPath !== undefined) {
      try {
        unlinkSync(piPath);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    // A deleted child keeps its tombstone; OmO still holds the task record that would list it again.
    if (!child) this.store.remove(sessionId);
    return true;
  }

  update(sessionId: string, patch: SessionPatch): Promise<OCSession | undefined> {
    return this.metadata.update(sessionId, patch);
  }

  view(sessionId: string, idle: number): void {
    this.metadata.view(sessionId, idle);
  }

  putInstruction(sessionId: string, key: string, value: unknown): void {
    this.metadata.putInstruction(sessionId, key, value);
  }

  removeInstruction(sessionId: string, key: string): void {
    this.metadata.removeInstruction(sessionId, key);
  }

  messages(sessionId: string): OCMessageWithParts[] | undefined {
    const s = this.get(sessionId);
    if (!s) return undefined;
    const messages = s.tree.localShellTurns?.length ? this.cache.refreshMessageCache(s) : this.ensureMessages(s);
    // OpenChamber also hydrates the panel through SSE when reopening history.
    if (s.todoBridge !== undefined) {
      this.emit(s.info.directory, {
        type: "todo.updated",
        properties: { sessionID: s.info.id, todos: s.todoBridge.todos },
      });
    }
    return messages;
  }

  compaction(sessionId: string, messageID: string) {
    return this.rpc.compaction(sessionId, messageID);
  }

  admitCompaction(sessionId: string, messageID: string) {
    return this.rpc.admitCompaction(sessionId, messageID);
  }

  /** Append to canonical history, before the hidden redo branch while reverted. */
  appendMessage(sessionId: string, message: OCMessageWithParts): void {
    const s = this.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    const messages = this.ensureMessages(s);
    (s.localMessageIds ??= new Set()).add(message.info.id);
    const boundary = messages.findIndex((item) => item.info.id === s.tree.revert?.messageID);
    messages.splice(boundary < 0 ? messages.length : boundary, 0, message);
  }

  fork(sessionId: string, messageID?: string): Promise<OCSession> {
    return this.tree.fork(sessionId, messageID);
  }

  revert(sessionId: string, messageID: string): Promise<OCSession> {
    return this.tree.revert(sessionId, messageID);
  }

  unrevert(sessionId: string): Promise<OCSession> {
    return this.tree.unrevert(sessionId);
  }

  reloadMessages(sessionId: string, signal?: AbortSignal): Promise<OCMessageWithParts[] | undefined> {
    return this.rpc.reloadMessages(sessionId, signal);
  }

  statuses(): Record<string, OCSessionStatus> {
    const out: Record<string, OCSessionStatus> = {};
    for (const s of this.sessions.values()) out[s.info.id] = s.status; // dormant sessions are idle
    return out;
  }

  todos(sessionId: string): Todo[] | undefined {
    const s = this.get(sessionId);
    if (!s) return undefined;
    this.ensureMessages(s);
    return s.todoBridge?.todos ?? [];
  }

  commitRevert(sessionId: string): Promise<void> {
    return this.tree.commitRevert(sessionId);
  }

  async diff(
    sessionId: string,
    options: { from?: string | undefined; to?: string | undefined; context?: number | undefined } = {},
  ) {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const messages = this.ensureMessages(s);
    const start = options.from === undefined ? 0 : messages.findIndex((message) => message.info.id === options.from);
    const end =
      options.to === undefined ? messages.length : messages.findIndex((message) => message.info.id === options.to);
    if (start < 0 || end < 0 || start > end) throw new RequestBodyError(400, "invalid diff message range");
    return sessionDiff(s.info.directory, messages.slice(start, end), options.context);
  }

  private emitDiff(s: ManagedSession): void {
    if (!this.dirtyDiffs.delete(s.info.id)) return;
    const previous = this.diffEmissions.get(s.info.id) ?? Promise.resolve();
    const pending = previous
      .then(async () => {
        const diff = await this.diff(s.info.id);
        this.emit(s.info.directory, { type: "session.diff", properties: { sessionID: s.info.id, diff } });
      })
      .catch((error: unknown) => {
        this.emitUnknownError(s, errorMessage(error));
      })
      .finally(() => {
        if (this.diffEmissions.get(s.info.id) === pending) this.diffEmissions.delete(s.info.id);
      });
    this.diffEmissions.set(s.info.id, pending);
  }

  async abort(sessionId: string): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s) return false;
    s.abortRequests = (s.abortRequests ?? 0) + 1;
    if (s.pi !== undefined) {
      if (s.status.type !== "idle") s.interruptRequested = true;
      try {
        // OmO answers a plain abort before the turn stops; OpenChamber stages a revert (or forks) as soon as the
        // interrupt answers, so wait for agent_idle (sent ahead of this answer) up to OmO's default grace.
        const response = await s.pi.command({ type: "abort", awaitIdle: true });
        if (!response.success) throw new Error(response.error ?? "pi abort failed");
      } catch (error) {
        delete s.interruptRequested;
        throw error;
      }
    }
    s.cancelShell?.();
    s.approvals?.cancelAll();
    // Background tasks outlive an abort; OmO itself cancels the ones the turn was waiting on.
    this.subagents.finishCalls(sessionId, true);
    return true;
  }

  permissions(sessionId?: string): PendingPermission[] {
    return [...this.sessions.values()].flatMap((session) =>
      sessionId === undefined || session.info.id === sessionId ? (session.approvals?.permissions() ?? []) : [],
    );
  }

  questions(sessionId?: string): PendingQuestion[] {
    return [...this.sessions.values()].flatMap((session) =>
      sessionId === undefined || session.info.id === sessionId ? (session.approvals?.questions() ?? []) : [],
    );
  }

  replyPermission(
    sessionID: string,
    requestID: string,
    reply: "once" | "always" | "reject",
    message?: string,
  ): boolean {
    return this.get(sessionID)?.approvals?.replyPermission(requestID, reply, message) ?? false;
  }

  async replyQuestion(
    sessionID: string,
    requestID: string,
    answers: Array<string[]>,
    comment?: string,
  ): Promise<boolean> {
    const s = this.get(sessionID);
    if (!s) return false;
    if (!s.pi) await this.revival.revive(s);
    return s.approvals?.replyQuestion(requestID, answers, undefined, comment) ?? false;
  }

  async rejectQuestion(sessionID: string, requestID: string): Promise<boolean> {
    const s = this.get(sessionID);
    if (!s) return false;
    if (!s.pi) await this.revival.revive(s);
    return s.approvals?.rejectQuestion(requestID) ?? false;
  }

  private approvalsFor(s: ManagedSession): ApprovalBridge {
    s.hasPendingInteraction = () => s.approvals?.hasPending(s.info.id) ?? false;
    return new ApprovalBridge(
      s.info.id,
      (event) => this.emit(s.info.directory, event),
      (response) => s.pi?.respondExtensionUI(response),
      () => s.streaming?.message.id ?? s.messages?.findLast((m) => m.info.role === "assistant")?.info.id,
      async (response) => {
        if (!s.pi) return false;
        const reply = await s.pi.command({ ...response, type: "extension_ui_response" });
        return reply.success;
      },
    );
  }

  sessionRpc<T = unknown>(
    sessionId: string,
    command: Omit<PiRpcCommand, "id">,
    signal?: AbortSignal,
    onDispatch?: () => void,
    onResponse?: (response: PiRpcResponse<T>) => void,
  ): Promise<PiRpcResponse<T>> {
    return this.rpc.sessionRpc<T>(sessionId, command, signal, onDispatch, onResponse);
  }

  /**
   * POST /api/session/{id}/model — OpenChamber awaits this before every prompt
   * (its `applySendSelection` calls switchModel first), so it is the only path
   * from the bottom-right picker to pi. Errors are deliberately not swallowed:
   * a silent no-op is exactly what let the UI and pi disagree about the model.
   */
  async setModel(sessionId: string, ref: ModelSelection): Promise<OCModelRef> {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    return this.operations.run(s, () => this.models.setModelLive(s, ref));
  }

  async prompt(
    sessionId: string,
    text: string,
    model?: ModelSelection,
    noReply = false,
    messageID?: string,
    delivery: "steer" | "queue" = "steer",
    parts?: readonly OCPromptPart[],
    metadata?: Record<string, unknown>,
    resume = false,
  ): Promise<void> {
    const s = this.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    return this.operations.run(s, () =>
      this.prompts.promptLive(s, text, model, noReply, messageID, delivery, parts, metadata, resume),
    );
  }

  async disposeAll(): Promise<void> {
    for (const s of this.sessions.values()) {
      s.approvals?.cancelAll();
      s.cancelShell?.(true);
    }
    try {
      await this.lifecycle.stop();
      await (this.hostShutdown ??= stopSessionHosts(this.createdSessions));
    } finally {
      // A failed private-host teardown is reported to the caller, but local
      // state is released regardless; the hosts themselves are left alone.
      this.disposed = true;
      this.subagents.dispose();
      await Promise.all(this.diffEmissions.values());
      this.sessions.clear();
    }
  }

  private ensureMessages(s: ManagedSession, reparse = false): OCMessageWithParts[] {
    return this.cache.ensureMessages(s, reparse);
  }

  private emitUnknownError(s: ManagedSession, message: string): void {
    this.emit(s.info.directory, {
      type: "session.error",
      properties: { sessionID: s.info.id, error: { name: "UnknownError", data: { message } } },
    });
  }

  /** Async event callbacks cannot reject an HTTP operation; report save failures through SSE. */
  private reportPersistenceError(s: ManagedSession, error: unknown): void {
    const name = error instanceof Error ? error.name : "UnknownError";
    const message = errorMessage(error);
    this.emit(s.info.directory, {
      type: "session.error",
      properties: { sessionID: s.info.id, error: { name, data: { message } } },
    });
  }

  /** Keep the existing event entry point for RPC wiring and test harnesses. */
  private onPiEvent(s: ManagedSession, ev: Record<string, unknown>): void {
    const interrupted = s.interruptRequested;
    this.events.onPiEvent(s, ev);
    if (ev.type === "agent_idle" && s.info.time.idle !== undefined) {
      recordTurn(s);
      const last = s.messages?.findLast(
        (message) =>
          message.info.role === "assistant" &&
          !message.info.summary &&
          !message.info.id.startsWith("msg_background_") &&
          !s.localMessageIds?.has(message.info.id),
      );
      if (last?.info.role === "assistant") {
        const error = interrupted ? { name: "MessageAbortedError", data: { message: "Cancelled" } } : last.info.error;
        const outcome = interrupted ? "interrupted" : (s.info.outcome ?? "succeeded");
        s.info.outcome = outcome;
        (s.tree.idleBoundaries ??= {})[last.info.id] = {
          at: s.info.time.idle,
          outcome,
          ...(error !== undefined ? { error } : {}),
        };
      }
      this.metadata.persistMeta(s);
    }
  }

  private wireSession(s: ManagedSession): void {
    this.subagents.wire(s);
    this.monitors.wire(s);
    this.workStatus.wire(s);
    s.onDormant = () => {
      this.monitors.stopParent(s.info.id);
      this.workStatus.stopParent(s.info.id);
      this.shells.stopParent(s.info.id);
    };
  }
}
