import { randomUUID } from "node:crypto";
import { PiRpcClient, type PiRpcResponse, UpstreamProtocolError } from "./pi-rpc.js";
import { getAgentName } from "./agent-name.js";
import { contextMessageID, nativePromptInput, parsePromptParts } from "./prompt-parts.js";
import type { OCPromptPart } from "./types.js";
import type { ManagedSession, SessionManager } from "./sessions.js";
import type { TreeEntry } from "./session-tree.js";
import type {
  OCAssistantMessage,
  OCEvent,
  OCMessageWithParts,
  OCToolPart,
  OCTextPart,
  OCUserMessage,
} from "./types.js";
import { errorMessage, isRecord } from "./guards.js";
import { replyShellEnd, replyShellID } from "./v2.js";

type CommandDescriptor = { name: string; description: string; template: "" };
type SlashCommandInput = {
  command: string;
  arguments: string;
  messageID?: string;
  parts?: OCPromptPart[];
  delivery?: "steer" | "queue";
};
type ShellResult = { output: string; exitCode: number | null; cancelled: boolean; truncated: boolean };
export type ShellMessage = OCMessageWithParts & { info: OCAssistantMessage; parts: [OCToolPart] };
type ShellUserMessage = OCMessageWithParts & { info: OCUserMessage; parts: [OCTextPart] };

type ShareNoticeMessage = OCMessageWithParts & { info: OCAssistantMessage; parts: [OCTextPart] };

type ShellExecution = { kind: "completed"; message: ShellMessage } | { kind: "error"; message: string };

interface ShellCommandContext {
  sessions: SessionManager;
  session: ManagedSession;
  command: string;
  emit: (directory: string, event: OCEvent) => void;
  /** The client's id for the shell message (OpenCode 2.4 `session.shell` `id`). */
  messageID?: string;
}

/** Metadata key of the note OpenChamber 2.9 admits before a Run from a reply (lib/opencode/reply-command.ts). */
const REPLY_COMMAND_KEY = "openchamberReplyCommand";

/** Metadata key of OpenChamber 2.9's continuation after a Run (lib/opencode/reply-command.ts). */
const REPLY_CONTINUATION_KEY = "openchamberReplyCommandContinuation";

/** A Run's note: the reply it came from, its command, and the shell message id it reserves. */
export function replyCommandNote(
  metadata: Record<string, unknown> | undefined,
): { replyMessageID: string; command: string; shellMessageID: string } | undefined {
  const note = metadata?.[REPLY_COMMAND_KEY];
  if (!isRecord(note)) return undefined;
  const { replyMessageID, command, shellMessageID, continuationID } = note;
  if (typeof replyMessageID !== "string" || replyMessageID === "") return undefined;
  if (typeof command !== "string" || command === "" || typeof continuationID !== "string" || continuationID === "")
    return undefined;
  return typeof shellMessageID === "string" && shellMessageID !== ""
    ? { replyMessageID, command, shellMessageID }
    : undefined;
}

/** The Run a continuation note continues. */
function continuedRun(metadata: Record<string, unknown> | undefined): string | undefined {
  const note = metadata?.[REPLY_CONTINUATION_KEY];
  return isRecord(note) && typeof note.shellMessageID === "string" ? note.shellMessageID : undefined;
}

/**
 * Whether OmO admitted a note reserving this shell message id for this command: the note is in history and bound to
 * its native entry. The note's route answers only once OmO admitted it, and OpenChamber waits for that answer before
 * it runs the command (sync/reply-commands.ts `runReplyCommand`).
 */
function noteAdmitted(session: ManagedSession, messageID: string, command: string): boolean {
  return (session.messages ?? []).some((message) => {
    const note = message.info.role === "user" ? replyCommandNote(message.info.metadata) : undefined;
    if (note?.shellMessageID !== messageID || note.command !== command) return false;
    return session.tree.messageEntries[message.info.id] !== undefined;
  });
}

/**
 * OmO keeps entry ids when it forks (core/session-manager.js `createBranchedSession`), so a Run the child inherits
 * keeps its note's metadata, its card's binding and its reply's identity, which the block finds it by. A Run still
 * owed its continuation stays the parent's: the child must not continue it as new work.
 */
export function inheritReplyRuns(parent: ManagedSession, child: ManagedSession, entries: readonly TreeEntry[]): void {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const kept = entries.flatMap((entry) => {
    const id = contextMessageID(entry);
    const metadata = id === undefined ? undefined : parent.tree.promptMetadata?.[id];
    return id === undefined || metadata === undefined ? [] : [{ id, metadata }];
  });
  // The continuation notes the child kept, by the Run they continue.
  const continuations = new Map<string, Array<{ id: string; metadata: Record<string, unknown> }>>();
  for (const item of kept) {
    const run = continuedRun(item.metadata);
    if (run !== undefined) continuations.set(run, [...(continuations.get(run) ?? []), item]);
  }
  for (const { id, metadata } of kept) {
    const note = replyCommandNote(metadata);
    const card = note === undefined ? undefined : parent.tree.messageEntries[`${note.shellMessageID}z`];
    const command = card === undefined ? undefined : byId.get(card)?.message;
    if (note === undefined || card === undefined || command?.role !== "bashExecution") continue;
    if (command.command !== note.command) continue;
    const continued = continuations.get(note.shellMessageID) ?? [];
    if (command.cancelled !== true && continued.length === 0) continue;
    const inherited = (child.tree.promptMetadata ??= {});
    inherited[id] = structuredClone(metadata);
    for (const continuation of continued) inherited[continuation.id] = structuredClone(continuation.metadata);
    child.tree.messageEntries[`${note.shellMessageID}u`] = card;
    child.tree.messageEntries[`${note.shellMessageID}z`] = card;
    const reply = parent.tree.messageEntries[note.replyMessageID];
    if (reply !== undefined && byId.has(reply)) child.tree.messageEntries[note.replyMessageID] = reply;
  }
}

interface ShareNoticeContext {
  sessions: SessionManager;
  session: ManagedSession;
  emit: (directory: string, event: OCEvent) => void;
}

type CompactResult = { kind: "compacted" } | { kind: "error"; message: string };

/**
 * Live output kept on a running shell card: the newest part. Every snapshot carries all of it, so it is kept small;
 * the finished card gets OmO's full output.
 */
const LIVE_SHELL_OUTPUT_CHARS = 64 * 1024;
/** Output chunks arriving within this window reach clients as one card snapshot. */
const LIVE_SHELL_OUTPUT_FLUSH_MS = 100;

/** Appends a chunk and keeps the newest `limit` chars, starting at a line boundary when one leaves anything. */
export function appendLiveOutput(previous: string, delta: string, limit = LIVE_SHELL_OUTPUT_CHARS): string {
  const output = previous + delta;
  if (output.length <= limit) return output;
  const tail = output.slice(output.length - limit);
  const lineStart = tail.indexOf("\n") + 1;
  return lineStart > 0 && lineStart < tail.length ? tail.slice(lineStart) : tail;
}

// OpenChamber drops rejected Share actions, so emit a visible session notice too.
export const unsupportedShare = {
  name: "UnsupportedError",
  data: { message: "Sharing is not available with OmO" },
} as const;

function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

const SHELL_TITLE_MAX_CHARS = 60;
const SHELL_TITLE_TRUNCATED_CHARS = 57;

export function shellTitle(command: string): string {
  const short = command.length > SHELL_TITLE_MAX_CHARS ? `${command.slice(0, SHELL_TITLE_TRUNCATED_CHARS)}…` : command;
  return `bash: ${short}`;
}

function assistantMessage(session: ManagedSession): OCAssistantMessage {
  const created = Date.now();
  const messages = session.messages ?? [];
  const boundary = messages.findIndex((message) => message.info.id === session.tree.revert?.messageID);
  const visible = boundary < 0 ? messages : messages.slice(0, boundary);
  const parentID = visible.findLast((message) => message.info.role === "user")?.info.id ?? "";
  return {
    id: id("msg"),
    sessionID: session.info.id,
    role: "assistant",
    time: { created },
    parentID,
    modelID: session.model?.modelID ?? "unknown",
    providerID: session.model?.providerID ?? "unknown",
    mode: getAgentName(),
    path: { cwd: session.info.directory, root: session.info.directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function shellEvent(context: ShellCommandContext, event: OCEvent): void {
  context.emit(context.session.info.directory, event);
}

function setShellStatus(context: ShellCommandContext, type: "busy" | "idle"): void {
  const { session, sessions } = context;
  session.status = { type };
  sessions.lifecycle.touch(session);
  shellEvent(context, {
    type: "session.status",
    properties: { sessionID: session.info.id, status: session.status },
  });
  if (type === "idle") {
    shellEvent(context, { type: "session.idle", properties: { sessionID: session.info.id } });
  }
}

function emitShellMessage(context: ShellCommandContext, message: ShellMessage): void {
  shellEvent(context, { type: "message.updated", properties: { info: message.info } });
  shellEvent(context, { type: "message.part.updated", properties: { part: message.parts[0] } });
}

function mapCommands(data: unknown): CommandDescriptor[] {
  if (!isRecord(data) || !Array.isArray(data.commands)) {
    throw new Error("OmO get_commands returned an invalid command list");
  }
  return data.commands.map((command: unknown) => {
    if (!isRecord(command) || typeof command.name !== "string") {
      throw new Error("OmO get_commands returned a command without a name");
    }
    return {
      name: command.name,
      description: typeof command.description === "string" ? command.description : "",
      template: "",
    };
  });
}

const COMMAND_CACHE_TTL_MS = 5_000;
const commandCache = new Map<string, { expiresAt: number; promise: Promise<CommandDescriptor[]> }>();

export function getCommands(directory: string, client?: PiRpcClient, refresh = false): Promise<CommandDescriptor[]> {
  const now = Date.now();
  for (const [key, entry] of commandCache) {
    if (entry.expiresAt <= now) commandCache.delete(key);
  }
  const existing = commandCache.get(directory);
  if (existing && (!refresh || existing.expiresAt === Infinity)) return existing.promise;
  const entry = {
    expiresAt: Infinity,
    promise: (async () => {
      const pi = client ?? new PiRpcClient({ cwd: directory, args: ["--no-session"] });
      try {
        // A live session's agent may be mid-turn, and a fresh one is disposed below either way.
        const response = await pi.probe<unknown>({ type: "get_commands" });
        if (!response.success) throw new Error(response.error ?? "OmO get_commands failed");
        return mapCommands(response.data);
      } finally {
        if (client === undefined) await pi.dispose();
      }
    })().then(
      (commands) => {
        if (commandCache.get(directory) === entry) entry.expiresAt = Date.now() + COMMAND_CACHE_TTL_MS;
        return commands;
      },
      (error: unknown) => {
        if (commandCache.get(directory) === entry) commandCache.delete(directory);
        throw error;
      },
    ),
  };
  commandCache.set(directory, entry);
  return entry.promise;
}

export function parseSlashCommand(value: unknown): SlashCommandInput | undefined {
  if (!isRecord(value) || typeof value.command !== "string" || value.command.trim() === "") return undefined;
  if (typeof value.arguments !== "string") return undefined;
  // OpenChamber inserts the command's user message optimistically under this id.
  const messageID = typeof value.messageID === "string" && value.messageID !== "" ? value.messageID : undefined;
  const parts = parsePromptParts(value.parts);
  nativePromptInput("", parts);
  if (value.delivery !== undefined && value.delivery !== "steer" && value.delivery !== "queue") return undefined;
  return {
    command: value.command,
    arguments: value.arguments,
    ...(messageID ? { messageID } : {}),
    ...(parts.length > 0 ? { parts } : {}),
    ...(value.delivery !== undefined ? { delivery: value.delivery } : {}),
  };
}

/**
 * OmO never auto-titles a first prompt that starts with "/", so a session opened
 * with `/skill:plan Build the importer` kept its first-message title. Title from
 * the command's arguments instead; a bare command has nothing to title from.
 */
export function slashTitlePrompt(text: string): { sessionTitlePrompt?: string } {
  const match = /^\s*\/\S+\s+([\s\S]*\S)/.exec(text);
  return match?.[1] !== undefined && !match[1].startsWith("/") ? { sessionTitlePrompt: match[1] } : {};
}

/**
 * OpenCode clients invoke skills as `/<name>`, but OmO only knows them as `/skill:<name>` and rejects
 * the bare form with `unknown_command`. Return the rewritten prompt when OmO suggests that exact skill.
 */
export function skillCommandText(
  text: string,
  failure: { errorCode?: string; errorData?: unknown },
): string | undefined {
  if (failure.errorCode !== "unknown_command" || !isRecord(failure.errorData)) return undefined;
  const { command, suggestions } = failure.errorData;
  if (typeof command !== "string" || !Array.isArray(suggestions) || !suggestions.includes(`skill:${command}`)) {
    return undefined;
  }
  const match = /^\/(\S+)([\s\S]*)$/.exec(text);
  return match?.[1] === command ? `/skill:${command}${match[2]}` : undefined;
}

function slashCommandPrompt(input: SlashCommandInput): string {
  return input.arguments === "" ? `/${input.command}` : `/${input.command} ${input.arguments}`;
}

export async function runSlashCommand(
  sessions: SessionManager,
  sessionId: string,
  input: SlashCommandInput,
): Promise<OCMessageWithParts | undefined> {
  const text = slashCommandPrompt(input);
  await sessions.prompt(
    sessionId,
    text,
    undefined,
    false,
    input.messageID,
    input.delivery ?? "steer",
    input.parts ? [{ type: "text", text }, ...input.parts] : undefined,
  );
  await sessions.reloadMessages(sessionId);
  const messages = sessions.messages(sessionId) ?? [];
  return messages.findLast((message) => message.info.role === "assistant") ?? messages[messages.length - 1];
}

export function parseShellCommand(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.command !== "string" || value.command.trim() === "") return undefined;
  return value.command;
}

function parseShellResult(value: unknown): ShellResult {
  if (
    !isRecord(value) ||
    typeof value.output !== "string" ||
    // An OmO `user_bash` extension may leave the exit code unknown (core/extensions/runner.js), which JSONL drops.
    (typeof value.exitCode !== "number" && value.exitCode !== null && value.exitCode !== undefined) ||
    typeof value.cancelled !== "boolean" ||
    typeof value.truncated !== "boolean"
  ) {
    throw new UpstreamProtocolError("OmO bash returned an invalid result");
  }
  return {
    output: value.output,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : null,
    cancelled: value.cancelled,
    truncated: value.truncated,
  };
}

/** `stem` names the pair after a client's shell message id, so a restart rebinds it under that id. */
export function createShellMessage(session: ManagedSession, command: string, stem?: string): ShellMessage {
  const info = assistantMessage(session);
  const base = stem ?? info.id;
  info.parentID = `${base}u`;
  info.id = `${base}z`;
  const created = info.time.created;
  const part: OCToolPart = {
    id: id("prt"),
    sessionID: session.info.id,
    messageID: info.id,
    type: "tool",
    callID: id("call"),
    tool: "bash",
    state: {
      status: "running",
      input: { command, description: command },
      title: shellTitle(command),
      metadata: {},
      time: { start: created },
    },
  };
  return { info, parts: [part] };
}

export function shellUserMessage(message: ShellMessage): ShellUserMessage {
  const { info } = message;
  return {
    info: {
      id: info.parentID,
      sessionID: info.sessionID,
      role: "user",
      time: { created: info.time.created },
      agent: info.mode,
      model: { providerID: info.providerID, modelID: info.modelID },
    },
    parts: [
      {
        id: `${message.parts[0].id}u`,
        sessionID: info.sessionID,
        messageID: info.parentID,
        type: "text",
        text: "The following tool was executed by the user",
        synthetic: true,
        time: { start: info.time.created, end: info.time.created },
      },
    ],
  };
}

/** An adapter-authored notice card; `created` places a replayed notice at its original time. */
export function noticeMessage(
  session: ManagedSession,
  messageText: string,
  error?: OCAssistantMessage["error"],
  created?: number,
): ShareNoticeMessage {
  const info = assistantMessage(session);
  if (created !== undefined) info.time.created = created;
  info.time.completed = info.time.created;
  if (error) info.error = error;
  const part: OCTextPart = {
    id: id("prt"),
    sessionID: session.info.id,
    messageID: info.id,
    type: "text",
    text: messageText,
    time: { start: info.time.created, end: info.time.created },
  };
  return { info, parts: [part] };
}

export function announceSessionNotice(
  context: ShareNoticeContext,
  messageText: string,
  error?: OCAssistantMessage["error"],
  created?: number,
): void {
  const { session, sessions, emit } = context;
  if (!sessions.messages(session.info.id)) return;
  const message = noticeMessage(session, messageText, error, created);
  const [part] = message.parts;
  const { info } = message;
  sessions.appendMessage(session.info.id, message);
  emit(session.info.directory, { type: "message.updated", properties: { info } });
  emit(session.info.directory, { type: "message.part.updated", properties: { part } });
}

export function announceSessionError(context: ShareNoticeContext, errorName: string, messageText: string): void {
  announceSessionNotice(context, messageText, { name: errorName, data: { message: messageText } });
  context.emit(context.session.info.directory, {
    type: "session.error",
    properties: { sessionID: context.session.info.id, error: { name: errorName, data: { message: messageText } } },
  });
}

export function completeShellMessage(message: ShellMessage, command: string, result: ShellResult): void {
  const [part] = message.parts;
  const started = part.state.status === "pending" ? Date.now() : part.state.time.start;
  part.state = {
    status: "completed",
    input: { command, description: command },
    output: result.output,
    title: shellTitle(command),
    metadata: { exitCode: result.exitCode, cancelled: result.cancelled, truncated: result.truncated },
    time: { start: started, end: Date.now() },
  };
  message.info.time.completed = Date.now();
}

export function failShellMessage(
  message: ShellMessage,
  command: string,
  error: string,
  metadata?: Record<string, unknown>,
): void {
  const [part] = message.parts;
  const started = part.state.status === "pending" ? Date.now() : part.state.time.start;
  part.state = {
    status: "error",
    input: { command, description: command },
    error,
    ...(metadata !== undefined ? { metadata } : {}),
    time: { start: started, end: Date.now() },
  };
  message.info.time.completed = Date.now();
}

export async function compactSession(sessions: SessionManager, sessionId: string): Promise<CompactResult> {
  const response = await sessions.sessionRpc(sessionId, { type: "compact" });
  if (!response.success) return { kind: "error", message: response.error ?? "OmO compact failed" };
  return { kind: "compacted" };
}

/**
 * A Run from a reply: OpenChamber 2.9 links its block to OpenCode 2.4's shell records, not to a bash card
 * (sync/reply-commands.ts `applyReplyCommandEvents`), and reads its live output and stops it through `/api/shell`
 * (components/chat/markdown/useReplyCommand.ts). The bash card stays in history for binding and the v1 projection.
 */
function startReplyShell(context: ShellCommandContext, messageID: string, message: ShellMessage): void {
  const { session, sessions, command } = context;
  const id = replyShellID(messageID);
  session.replyShell = { id, command, startedAtMs: message.info.time.created };
  sessions.shells.sync(session);
  const shell = sessions.shells.get(id);
  if (shell !== undefined) shellEvent(context, { type: "session.shell.started", properties: { messageID, shell } });
}

function endReplyShell(context: ShellCommandContext, messageID: string, message: ShellMessage): void {
  const { session, sessions } = context;
  const id = replyShellID(messageID);
  if (session.replyShell?.id === id) delete session.replyShell;
  const end = replyShellEnd(message);
  if (end === undefined) return;
  const how = { status: end.status, ...(end.exit !== undefined ? { exit: end.exit } : {}) };
  const shell = sessions.shells.finishUser(id, how, end.output, end.at);
  if (shell !== undefined)
    shellEvent(context, { type: "session.shell.ended", properties: { messageID, shell, message } });
}

export async function runShellCommand(context: ShellCommandContext): Promise<ShellExecution> {
  const { session, sessions, command, messageID } = context;
  sessions.messages(session.info.id);
  // A Run from a reply: an admitted note reserved the client's shell message id for this command. An id that another
  // shell or card already holds stays an ordinary shell. The test and the Run's claim on `/api/shell` (startReplyShell)
  // run before this function first yields, so two requests cannot both take one id.
  const reply =
    messageID !== undefined &&
    noteAdmitted(session, messageID, command) &&
    sessions.shells.get(replyShellID(messageID)) === undefined &&
    !session.messages?.some((item) => item.info.id === `${messageID}u` || item.info.id === `${messageID}z`)
      ? messageID
      : undefined;
  const message = createShellMessage(session, command, reply);
  const user = shellUserMessage(message);
  const dispatch = (session.tree.shellDispatch ??= {});
  dispatch[message.info.id] = false;
  const afterEntryId = session.tree.leafId ?? null;
  const controller = new AbortController();
  let interrupted = false;
  // OmO streams user bash output as `bash_execution_update {id: executionId, delta}` frames before its reply
  // (agent-session.js `executeBash`; real RPC probe on 2026-10-28). Showing them live lets the user act on
  // output while the command waits, such as a login link.
  let streaming: PiRpcClient | undefined;
  let liveOutput = "";
  // Whether `liveOutput` lost its head to the tail limit.
  let clipped = false;
  let flush: NodeJS.Timeout | undefined;
  const onOutput = (event: Record<string, unknown>): void => {
    const [part] = message.parts;
    if (event.type !== "bash_execution_update" || event.id !== part.callID || typeof event.delta !== "string") return;
    if (part.state.status !== "running") return;
    clipped ||= liveOutput.length + event.delta.length > LIVE_SHELL_OUTPUT_CHARS;
    liveOutput = appendLiveOutput(liveOutput, event.delta);
    part.state.metadata = { ...part.state.metadata, output: liveOutput };
    // A Run's block reads its output from `/api/shell` (OmoShells), so its card sends none.
    if (reply !== undefined) {
      sessions.shells.appendUser(replyShellID(reply), event.delta);
      return;
    }
    flush ??= setTimeout(() => {
      flush = undefined;
      if (part.state.status === "running") shellEvent(context, { type: "message.part.updated", properties: { part } });
    }, LIVE_SHELL_OUTPUT_FLUSH_MS);
  };
  // A stopped card keeps what the command printed, such as a link the user still needs.
  const streamed = (): { output?: string; truncated?: true } => ({
    ...(liveOutput === "" ? {} : { output: liveOutput }),
    ...(clipped ? { truncated: true } : {}),
  });
  session.cancelShell = (byRestart = false) => {
    interrupted = byRestart;
    delete session.cancelShell;
    // Agent abort does not stop user bash. Dispatch the dedicated RPC first,
    // then release our waiter; a correlated late response is discarded.
    if (dispatch[message.info.id]) session.pi?.abortBash();
    controller.abort();
  };
  sessions.appendMessage(session.info.id, user);
  sessions.appendMessage(session.info.id, message);
  setShellStatus(context, "busy");
  // A Run is on `/api/shell` from here, so the block's Stop works before OmO runs it: it then never runs.
  if (reply !== undefined) startReplyShell(context, reply, message);
  else {
    shellEvent(context, { type: "message.updated", properties: { info: user.info } });
    shellEvent(context, { type: "message.part.updated", properties: { part: user.parts[0] } });
    // The `bash` card above is the shell's only card. No `session.shell.started`/`ended`: OpenChamber 2.5 draws
    // those as a second shell row, one that cannot show output while the command runs.
    emitShellMessage(context, message);
  }
  const settle = (): void =>
    reply === undefined ? emitShellMessage(context, message) : endReplyShell(context, reply, message);
  // What the command printed before an error ended it stays on its card.
  const printed = (): { output?: string; truncated?: true } | undefined => (liveOutput === "" ? undefined : streamed());
  // OmO's answer, once it came. A Stop during the history refresh that follows still releases the waiter, but the
  // card keeps the command's real outcome: a finished command is not a cancelled one.
  let answer: PiRpcResponse<unknown> | undefined;
  const finish = (response: PiRpcResponse<unknown>): ShellExecution => {
    if (!response.success) {
      const error = response.error ?? "OmO bash failed";
      failShellMessage(message, command, error, printed());
      settle();
      return { kind: "error", message: error };
    }
    let result: ShellResult;
    try {
      result = parseShellResult(response.data);
    } catch (error) {
      // An answer that cannot be read still ends the shell, as a failed one.
      failShellMessage(message, command, errorMessage(error), printed());
      settle();
      throw error;
    }
    if (result.cancelled) {
      // OmO's own record of what the stopped command printed, when it kept one.
      const kept =
        result.output === "" ? streamed() : { output: result.output, ...(result.truncated ? { truncated: true } : {}) };
      failShellMessage(message, command, "Command cancelled", { ...kept, cancelled: true, exitCode: result.exitCode });
    } else {
      completeShellMessage(message, command, result);
    }
    settle();
    return { kind: "completed", message };
  };
  // No answer from OmO: the command was stopped, or never ran.
  const unanswered = (error: unknown): ShellExecution => {
    if (controller.signal.aborted) {
      failShellMessage(message, command, interrupted ? "Interrupted by restart" : "Command cancelled", {
        ...streamed(),
        ...(interrupted ? { interrupted: true } : { cancelled: true }),
      });
      settle();
      return { kind: "completed", message };
    }
    failShellMessage(message, command, errorMessage(error), printed());
    settle();
    throw error;
  };
  try {
    let response: PiRpcResponse<unknown>;
    try {
      await sessions.update(session.info.id, {});
      response = await sessions.sessionRpc<unknown>(
        session.info.id,
        { type: "bash", command, executionId: message.parts[0].callID },
        controller.signal,
        () => {
          dispatch[message.info.id] = true;
          streaming = session.pi;
          streaming?.onEvent(onOutput);
          // Only actual dispatch admissions are durable; queued attempts stay in the live cache.
          (session.tree.localShellTurns ??= []).push({ afterEntryId, messages: [user, message] });
          // A native result can land beyond the last synchronized leaf.
          if (!session.tree.revert) delete session.tree.leafId;
          void sessions.update(session.info.id, {}).catch((error: unknown) => controller.abort(error));
        },
        (reply) => {
          answer = reply;
          // Nothing is left to stop: `/api/shell` no longer offers it (OmoShells `stoppable`).
          if (session.replyShell !== undefined) session.replyShell.answered = true;
        },
      );
      if (controller.signal.aborted) throw controller.signal.reason;
    } catch (error) {
      if (answer === undefined) return unanswered(error);
      // OmO's answer is the command's outcome; a Stop or a history refresh failure after it does not change it.
      if (!controller.signal.aborted) console.error(`[shell] history refresh after bash failed:`, error);
      response = answer;
    }
    return finish(response);
  } finally {
    streaming?.off("event", onOutput);
    clearTimeout(flush);
    delete session.cancelShell;
    setShellStatus(context, "idle");
    await sessions.update(session.info.id, {});
  }
}
