/**
 * opencode v2 API translation layer.
 *
 * NOTE: this file used to be kept byte-identical with openchamber-mcode's
 * v2.ts and no longer is — `model.changed` → `session.model.selected` and the
 * honest /api/model/default resolution are pi-side additions. Mirror them to
 * mcode only together with an equivalent `Catalog.default`; without it mcode
 * would lose its default-model resolution entirely.
 *
 * The connectors implement the v1 API natively (types.ts / sessions.ts). This
 * module reshapes that same data into the v2 wire contract that the OpenChamber
 * 2.0.4 web UI speaks:
 *
 *   - HTTP resources: v2 Session / Message (content blocks), the flattened
 *     model catalog served by /api/model, and the bootstrap Location/Info.
 *   - SSE: a stateful translator from the connector's internal OCEvent stream
 *     to the granular `session.*` envelope events (useAppFontEffects switch).
 *
 * The UI derives text/reasoning part ids from (assistantMessageID, ordinal) and
 * tool parts from the tool-call id. Ordinals are numbered per type within one
 * assistant message — exactly how the UI rebuilds a fetched message's `content`
 * array (index-CgR5rJq_ `Zh`).
 */

import { randomUUID } from "node:crypto";
import { getAgentName } from "./agent-name.js";
import { toV2Permission } from "./approvals.js";
import { isRecord } from "./guards.js";
import { questionFormID, toQuestionForm } from "./question-forms.js";
import { v2PromptAttachments } from "./prompt-parts.js";
import type {
  OCAssistantMessage,
  OCMessageWithParts,
  OCUserMessage,
  OCModelRef,
  OCPart,
  OCSession,
  OCSessionStatus,
  OCEvent,
  OCShellStatus,
  OCToolPart,
} from "./types.js";

function genId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function subpathOf(directory: string): string {
  return directory.replace(/^\/+/, "");
}

function zeroTokens(): V2Tokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

// ---------------------------------------------------------------------
// v2 HTTP resource shapes
// ---------------------------------------------------------------------

interface V2Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

interface V2Model {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[] };
  variants: Array<{ id: string; settings: Record<string, unknown> }>;
  time: { released: number };
  cost: Array<{ input: number; output: number; cache: { read: number; write: number } }>;
  status: string;
  enabled: boolean;
  limit: { context: number; output: number };
}

/**
 * Structural subset of each connector's Catalog (catalog.ts). Keeping it local
 * lets this file stay byte-identical between the mcode and pi repos.
 */
interface CatalogModelLike {
  id: string;
  providerID: string;
  name: string;
  capabilities: { input: Record<string, boolean> };
  cost: { input: number; output: number; cache: { read: number; write: number } };
  limit: { context: number; output: number };
  /** Thinking levels keyed by id, the v1 shape. */
  variants?: Record<string, Record<string, unknown>>;
}

interface CatalogProviderLike {
  id: string;
  name: string;
  models: Record<string, CatalogModelLike>;
}

interface CatalogLike {
  providers: CatalogProviderLike[];
  defaults: Record<string, string>;
  /** The model the agent reported as active (see catalog.ts). */
  default?: { providerID: string; modelID: string };
}

function toV2Model(m: CatalogModelLike): V2Model {
  const inputs = Object.entries(m.capabilities.input)
    .filter(([, on]) => on === true)
    .map(([name]) => name);
  return {
    id: m.id,
    modelID: m.id,
    providerID: m.providerID,
    name: m.name,
    capabilities: { tools: true, input: inputs.length > 0 ? inputs : ["text"], output: ["text"] },
    // OpenChamber 2.x reads a model's efforts only from this array; empty hides the picker.
    variants: Object.entries(m.variants ?? {}).map(([id, settings]) => ({ id, settings })),
    time: { released: 0 },
    cost: [
      { input: m.cost.input, output: m.cost.output, cache: { read: m.cost.cache.read, write: m.cost.cache.write } },
    ],
    status: "active",
    enabled: true,
    limit: { context: m.limit.context, output: m.limit.output },
  };
}

/** Flatten the per-provider model records into the v2 `/api/model` list. */
export function flattenModels(cat: CatalogLike): V2Model[] {
  const out: V2Model[] = [];
  for (const p of cat.providers) {
    for (const m of Object.values(p.models)) out.push(toV2Model(m));
  }
  return out;
}

/** The v2 `/api/model/default` model object — the model actually in use. */
export function defaultV2Model(cat: CatalogLike): V2Model | undefined {
  const lookup = (providerID: string, modelID: string): V2Model | undefined => {
    const provider = cat.providers.find((p) => p.id === providerID);
    const model = provider?.models[modelID];
    return model ? toV2Model(model) : undefined;
  };
  if (cat.default !== undefined) {
    const active = lookup(cat.default.providerID, cat.default.modelID);
    if (active !== undefined) return active;
  }
  for (const [providerID, modelID] of Object.entries(cat.defaults)) {
    const found = lookup(providerID, modelID);
    if (found !== undefined) return found;
  }
  // Deliberately no "first provider, first model" fallback: advertising a model
  // the agent is not running makes the client pin its picker to a lie, and
  // every prompt then re-asserts it. null is honest; the client copes.
  return undefined;
}

export interface V2Session {
  id: string;
  parentID?: string;
  parentMessageID?: string;
  projectID: string;
  agent: string;
  model?: { id: string; providerID: string; variant?: string };
  cost: number;
  tokens: V2Tokens;
  time: { created: number; updated: number; idle?: number; viewed?: number; archived?: number };
  title: string;
  subpath: string;
  location: { directory: string };
  directory: string;
  metadata?: Record<string, unknown>;
  outcome?: OCSession["outcome"];
  revert?: { messageID: string };
}

export function toV2Session(
  info: OCSession,
  opts: { model?: OCModelRef | undefined; agent?: string | undefined } = {},
): V2Session {
  const session: V2Session = {
    id: info.id,
    projectID: info.projectID,
    agent: opts.agent ?? getAgentName(),
    cost: info.cost ?? 0,
    tokens: info.tokens ?? zeroTokens(),
    time: {
      created: info.time.created,
      updated: info.time.updated,
      ...(info.time.idle !== undefined ? { idle: info.time.idle } : {}),
      ...(info.time.viewed !== undefined ? { viewed: info.time.viewed } : {}),
      ...(info.time.archived !== undefined ? { archived: info.time.archived } : {}),
    },
    title: info.title,
    subpath: subpathOf(info.directory),
    location: { directory: info.directory },
    directory: info.directory,
    ...(info.metadata !== undefined ? { metadata: info.metadata } : {}),
    ...(info.outcome !== undefined ? { outcome: info.outcome } : {}),
    ...(info.revert !== undefined ? { revert: info.revert } : {}),
  };
  if (info.parentID !== undefined) session.parentID = info.parentID;
  if (info.parentMessageID !== undefined) session.parentMessageID = info.parentMessageID;
  if (opts.model !== undefined) {
    session.model = {
      id: opts.model.modelID,
      providerID: opts.model.providerID,
      variant: info.model?.variant ?? "default",
    };
  }
  return session;
}

export interface V2Message {
  id: string;
  time: { created: number; completed?: number; streamed?: number };
  type: "user" | "assistant" | "synthetic" | "idle" | "compaction" | "shell";
  status?: "running" | "completed" | "failed" | OCShellStatus;
  shellID?: string;
  command?: string;
  exit?: number;
  output?: { output: string; cursor: number; size: number; truncated: boolean };
  reason?: string;
  summary?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  description?: string;
  text?: string;
  files?: Array<Record<string, unknown>>;
  agents?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  content?: Array<Record<string, unknown>>;
  finish?: string;
  cost?: number;
  tokens?: V2Tokens;
  error?: OCAssistantMessage["error"];
}

/** OpenCode 2.4 `Shell.ID` (schema shell.ts): a Run's shell is named after the shell message OpenChamber minted. */
export function replyShellID(messageID: string): string {
  return `sh_${messageID.replace(/^msg_/, "")}`;
}

/**
 * OpenCode 2.4's records for a Run from a reply's command block (core/session/session.ts `shell`): the `shell`
 * message under the id OpenChamber minted for it, and, once the command ended, the user notification
 * (core/shell/result.ts `userNotification`). OpenChamber 2.9 finds the Run from them, shows its output in the block
 * and continues the agent after the notification (lib/opencode/reply-command.ts, sync/reply-commands.ts).
 */
export function replyShellRecords(message: OCMessageWithParts, messageID: string): V2Message[] {
  const part = message.parts.find((item): item is OCToolPart => item.type === "tool");
  if (part === undefined) return [];
  const shellID = replyShellID(messageID);
  const command = typeof part.state.input.command === "string" ? part.state.input.command : "";
  const created = message.info.time.created;
  const end = replyShellEnd(message);
  if (end === undefined)
    return [{ id: messageID, time: { created }, type: "shell", shellID, command, status: "running" }];
  const { status, exit, output, truncated, outcome, at } = end;
  const size = Buffer.byteLength(output);
  let notice: string | undefined;
  if (outcome === "cancelled") notice = "Cancelled";
  else if (part.state.status === "error") notice = part.state.error;
  else if (exit !== 0) notice = `Exit code: ${exit ?? "unknown"}`;
  const body = [output, notice].filter((item) => item !== undefined && item !== "").join("\n\n");
  const exited = exit !== undefined ? { exit } : {};
  return [
    {
      id: messageID,
      time: { created, completed: at },
      type: "shell",
      shellID,
      command,
      status,
      ...exited,
      output: { output, cursor: size, size, truncated },
    },
    {
      id: `${messageID}_done`,
      time: { created: at },
      type: "synthetic",
      text: `The following shell command was executed by the user:\n<background-result kind="shell" id="${shellID}" state="${outcome}" command="${command}">\n${body}\n</background-result>`,
      metadata: { source: "shell", shellID, state: outcome, truncated, ...exited },
    },
  ];
}

/** How a Run's command ended, read from its bash card; undefined while it runs. */
export function replyShellEnd(message: OCMessageWithParts):
  | {
      status: "exited" | "killed";
      exit?: number;
      output: string;
      truncated: boolean;
      outcome: "completed" | "cancelled" | "error";
      at: number;
    }
  | undefined {
  const state = message.parts.find((item): item is OCToolPart => item.type === "tool")?.state;
  if (state === undefined || state.status === "pending" || state.status === "running") return undefined;
  const truncated = state.metadata?.truncated === true;
  if (state.status === "completed") {
    const exit = typeof state.metadata?.exitCode === "number" ? { exit: state.metadata.exitCode } : {};
    return { status: "exited", ...exit, output: state.output, truncated, outcome: "completed", at: state.time.end };
  }
  const stopped = state.metadata?.cancelled === true || state.metadata?.interrupted === true;
  const output = typeof state.metadata?.output === "string" ? state.metadata.output : "";
  if (!stopped) return { status: "exited", output, truncated, outcome: "error", at: state.time.end };
  return { status: "killed", output, truncated, outcome: "cancelled", at: state.time.end };
}

/** v2 user message (list + prompt response): the UI reads `.text`. */
function toV2UserMessage(info: OCMessageWithParts): V2Message {
  const text = info.parts.map((p) => (p.type === "text" ? p.text : p.type === "compaction" ? "/compact" : "")).join("");
  const user = info.info as OCUserMessage;
  const metadata = user.metadata !== undefined ? { metadata: user.metadata } : {};
  // Admitted no-reply context lists as OpenCode's synthetic item, not as a user turn.
  if (user.synthetic)
    return {
      id: user.id,
      time: { created: user.time.created },
      type: "synthetic",
      text,
      ...(user.description !== undefined ? { description: user.description } : {}),
      ...metadata,
    };
  const inputs = info.parts.flatMap((part) => (part.type === "file" || part.type === "agent" ? [part] : []));
  return {
    id: user.id,
    time: { created: user.time.created },
    type: "user",
    text,
    ...v2PromptAttachments(inputs),
    ...metadata,
  };
}

type V2AssistantModel = { id: string; providerID: string; variant: string };

/**
 * A reply's model and the thinking level it ran at. OpenChamber 2.x shows `variant` as the turn's effort, and as a
 * subagent's effort from the child's last reply (sync/event-reducer.ts, work-status/useSubagentRows.ts). Like
 * OpenCode (test/fixtures/mitm-v232), a reply whose level is unknown says "default".
 */
function v2AssistantModel(info: OCAssistantMessage): V2AssistantModel {
  return { id: info.modelID, providerID: info.providerID, variant: info.variant ?? "default" };
}

/**
 * v2 assistant message: parts become `content` blocks. The UI rebuilds
 * text/reasoning part ids from per-type indices into this array.
 */
function toV2AssistantMessage(info: OCMessageWithParts): V2Message {
  const i = info.info as OCAssistantMessage;
  const model = v2AssistantModel(i);
  const content: Array<Record<string, unknown>> = [];
  for (const part of info.parts) {
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "reasoning") {
      content.push({
        type: "reasoning",
        text: part.text,
        time: {
          ...(part.time?.start !== undefined ? { created: part.time.start } : {}),
          ...(part.time?.end !== undefined ? { completed: part.time.end } : {}),
        },
      });
    } else if (part.type === "tool") {
      content.push(toolContent(part));
    }
  }
  const msg: V2Message = { id: i.id, time: { created: i.time.created }, type: "assistant", content };
  if (i.time.completed !== undefined) msg.time.completed = i.time.completed;
  const streamed = info.parts.flatMap((part) =>
    part.type === "text" || part.type === "reasoning" ? (part.time?.start === undefined ? [] : [part.time.start]) : [],
  );
  if (streamed.length > 0) msg.time.streamed = Math.min(...streamed);
  msg.agent = i.mode;
  msg.model = model;
  if (i.finish !== undefined) msg.finish = i.finish;
  msg.cost = i.cost;
  msg.tokens = i.tokens;
  if (i.error !== undefined) msg.error = i.error;
  return msg;
}

/**
 * OpenCode 2.x renamed `bash` to `shell`; OpenChamber 2.x draws a shell card (command, live output) only for `shell`.
 * It also dropped `multiedit`: OpenChamber 2.x draws an unknown tool as its input, so the `edits` array showed as
 * JSON. As `edit`, the card hides the input and draws the call's combined `metadata.patch` as a diff.
 * A background `task` is OpenCode's background `subagent` call, the only call OpenChamber 2.x follows past its step.
 */
function v2ToolName(part: Extract<OCPart, { type: "tool" }>): string {
  if (part.tool === "task" && part.state.status !== "pending" && part.state.input.background === true)
    return "subagent";
  if (part.tool === "multiedit") return "edit";
  return part.tool === "bash" ? "shell" : part.tool;
}

/**
 * OpenCode 2.x reports an edit's diff per file in `metadata.files` (FileDiff.Info). From the top-level patch alone,
 * OpenChamber 2.x's Open file and Open diff buttons guess the file from the patch header, which drops a leading `a/`
 * or `b/`, and target a file named "Diff" for a patch too long to preview. Given a `files` entry it takes the card's
 * +/- counts from it, so they are counted here. The patch moves into the entry rather than being sent twice: every
 * top-level reader falls back to it, and one SSE frame carries the whole call (`MAX_SSE_PENDING_BYTES`).
 */
function completedMetadata(name: string, metadata: Record<string, unknown> = {}): Record<string, unknown> {
  const { patch, ...rest } = metadata;
  const file = isRecord(rest.filediff) ? rest.filediff.file : undefined;
  if (name !== "edit" || typeof file !== "string" || typeof patch !== "string") return metadata;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { ...rest, files: [{ file, patch, additions, deletions, status: "modified" }] };
}

/**
 * A background task whose call returned while the child still runs. pi completes the step before the child ends, and
 * OpenChamber 2.x marks a running tool under a completed message "Interrupted". OpenCode 2.x settles such a call at
 * once with `{status: "running", sessionID}` in its metadata, and OpenChamber 2.x draws the row from the child
 * session's status, then from its report (`session.synthetic`, see `subagentReport`).
 */
function backgroundTask(
  part: Extract<OCPart, { type: "tool" }>,
): { output: string; metadata: Record<string, unknown> } | undefined {
  const st = part.state;
  if (part.tool !== "task" || st.status !== "running" || st.input.background !== true) return undefined;
  const sessionID = st.metadata?.sessionID;
  if (typeof sessionID !== "string") return undefined;
  return { output: "", metadata: { ...st.metadata, status: "running", sessionID } };
}

/** A background `task` call: its child is reported by `subagentReport` once it ends. */
function isBackgroundTask(part: Extract<OCPart, { type: "tool" }>): boolean {
  return part.tool === "task" && part.state.status !== "pending" && part.state.input.background === true;
}

/**
 * The report's id without its prefix: the live frame is `evt_<id>`, and OpenChamber 2.x files it as the message
 * `msg_<id>` (events.ts `session.synthetic`), which is the id the message list gives it.
 */
const subagentReportID = (part: Extract<OCPart, { type: "tool" }>) => `subagent_${part.id}`;

/** OpenCode 2.x's report of a finished background subagent, which OpenChamber 2.x puts on the call's row. */
function subagentReport(part: Extract<OCPart, { type: "tool" }>): Record<string, unknown> | undefined {
  const st = part.state;
  if (part.tool !== "task" || st.input.background !== true) return undefined;
  if (st.status !== "completed" && st.status !== "error") return undefined;
  const childID = st.metadata?.sessionID;
  if (typeof childID !== "string") return undefined;
  const task = st.metadata?.task;
  const cancelled =
    task !== null && typeof task === "object" && "status" in task && /^cancel/.test(String(task.status));
  const state = st.status === "completed" ? "completed" : cancelled ? "cancelled" : "error";
  const text = st.status === "completed" ? st.output : st.error;
  const description = st.input.description;
  const agent = st.input.subagent_type;
  return {
    sessionID: part.sessionID,
    text: `<subagent sessionID="${childID}" state="${state}">\n${text}\n</subagent>`,
    ...(typeof description === "string" ? { description } : {}),
    metadata: { source: "subagent", childID, state, ...(typeof agent === "string" ? { agent } : {}) },
  };
}

/**
 * The report as the message list holds it: OpenCode 2.x keeps a finished background subagent's report in history as
 * a synthetic message at the time the child ended. OpenChamber 2.8 adds a live report it does not hold yet at the end
 * of the conversation, whatever its `created` (message-ordering.ts `insertMessageInEventOrder`), so a report missing
 * from the list lands below the last reply.
 */
export function subagentReportMessage(part: Extract<OCPart, { type: "tool" }>): V2Message | undefined {
  const report = subagentReport(part);
  if (report === undefined || part.state.status === "pending" || part.state.status === "running") return undefined;
  const { text, description, metadata } = report;
  return {
    id: `msg_${subagentReportID(part)}`,
    time: { created: part.state.time.end },
    type: "synthetic",
    text: String(text),
    ...(typeof description === "string" ? { description } : {}),
    metadata: metadata as Record<string, unknown>,
  };
}

/**
 * A card whose call left OmO work running (background-results.ts `backgroundShellID`), as OpenCode 2.x settles a
 * call it moved to the background: completed at once with `{status: "running", shellID}` in its metadata, so
 * OpenChamber 2.x draws the row from the shell (background-shell.ts `readBackgroundShellID`) and lists the shell
 * as a background command. A card still waiting on that work is running here, with its result already known.
 */
function backgroundShell(
  part: Extract<OCPart, { type: "tool" }>,
): { output: string; metadata: Record<string, unknown> } | undefined {
  const st = part.state;
  if (st.status !== "running" && st.status !== "completed") return undefined;
  const { backgroundShellID: shellID, backgroundWaits, backgroundFailed, output, ...metadata } = st.metadata ?? {};
  if (typeof shellID !== "string") return undefined;
  if (st.status === "completed") return { output: st.output, metadata: { ...metadata, status: "running", shellID } };
  if (backgroundFailed !== false || !Array.isArray(backgroundWaits)) return undefined;
  return { output: typeof output === "string" ? output : "", metadata: { ...metadata, status: "running", shellID } };
}

/**
 * OpenChamber 2.x keys a tool part by this id alone, but one `task` call with `tasks` expands into a card per item
 * (`taskParts`), all sharing the call id. Items after the first get their own id, or the cards merge into one and
 * the leftovers are marked "Interrupted" when the message completes.
 */
function v2ToolId(part: Extract<OCPart, { type: "tool" }>): string {
  const prefix = `prt_task_${part.callID}_`;
  const index = part.id.startsWith(prefix) ? part.id.slice(prefix.length) : "0";
  return index === "0" ? part.callID : `${part.callID}#${index}`;
}

function toolContent(part: Extract<OCPart, { type: "tool" }>): Record<string, unknown> {
  const st = part.state;
  const name = v2ToolName(part);
  const start = st.status === "pending" ? undefined : st.time.start;
  const end = st.status === "pending" || st.status === "running" ? undefined : st.time.end;
  const id = v2ToolId(part);
  const base: Record<string, unknown> = {
    type: "tool",
    id,
    name,
    // keep the SDK v1 spellings too — harmless and tolerates older readers
    callID: id,
    tool: name,
    executed: false,
    time: {
      ...(start !== undefined ? { created: start, ran: start } : {}),
      ...(end !== undefined ? { completed: end } : {}),
    },
  };
  const background = st.status === "running" ? (backgroundShell(part) ?? backgroundTask(part)) : undefined;
  if (st.status === "pending") {
    base.state = { status: "streaming", input: st.raw ?? "", metadata: {} };
  } else if (background !== undefined) {
    base.time = { created: st.time.start, ran: st.time.start, completed: st.time.start };
    base.state = {
      status: "completed",
      input: st.input,
      content: background.output !== "" ? [{ type: "text", text: background.output }] : [],
      output: background.output,
      title: st.status === "running" ? (st.title ?? part.tool) : part.tool,
      metadata: background.metadata,
    };
  } else if (st.status === "running") {
    base.state = {
      status: "running",
      input: st.input,
      ...(st.title !== undefined ? { title: st.title } : {}),
      metadata: st.metadata ?? {},
    };
  } else if (st.status === "completed") {
    base.state = {
      status: "completed",
      input: st.input,
      content: st.output !== "" ? [{ type: "text", text: st.output }] : [],
      output: st.output,
      title: st.title,
      metadata: backgroundShell(part)?.metadata ?? completedMetadata(name, st.metadata),
    };
  } else {
    base.state = {
      status: "error",
      input: st.input,
      error: { message: st.error, type: "error" },
      metadata: st.metadata ?? {},
    };
  }
  return base;
}

export function toV2Message(info: OCMessageWithParts): V2Message {
  return info.info.role === "user" ? toV2UserMessage(info) : toV2AssistantMessage(info);
}

// ---------------------------------------------------------------------
// SSE event translation: OCEvent (v1) → v2 envelopes
// ---------------------------------------------------------------------

export interface V2Envelope {
  durable?: { aggregateID: string; seq: number; version: number };
  id: string;
  created: number;
  type: string;
  location: { directory: string };
  data: Record<string, unknown>;
}

interface StepState {
  sessionID: string;
  messageID: string;
  agent: string;
  model: V2AssistantModel;
  finish?: string;
  error?: OCAssistantMessage["error"];
  cost: number;
  tokens: V2Tokens;
  ended: boolean;
  streamed: boolean;
}

interface PartState {
  kind: "text" | "reasoning";
  ordinal: number;
  ended: boolean;
}

interface ToolState {
  callID: string;
  name: string;
  started: boolean;
  inputEnded: boolean;
  called: boolean;
  ended: boolean;
  raw: string;
  /** Metadata last sent on `session.tool.progress`, as JSON. */
  metadata: string;
}

interface SessionState {
  executionStarted: boolean;
  executionEnded?: boolean;
  step?: StepState;
  parts: Map<string, PartState>;
  counters: Map<string, { text: number; reasoning: number }>;
  tools: Map<string, ToolState>;
}

/**
 * Stateful v1→v2 event translator. One instance per server; translate() is
 * called once per emitted OCEvent and the resulting frames are fanned out to
 * v2 SSE subscribers only.
 */
export class V2EventTranslator {
  private sessions = new Map<string, SessionState>();
  private sequences = new Map<string, number>();
  /**
   * Per session, the background tasks this translator saw running, with the report last sent for each (its data and
   * end time, as JSON; undefined until one is sent). Unlike `sessions` it outlives the turn: a history reload
   * re-emits every old card, and a report sent again for a task that ended earlier is a new row at the end of the
   * conversation in OpenChamber 2.8 (see `subagentReportMessage`).
   */
  private reports = new Map<string, Map<string, string | undefined>>();
  /**
   * Compaction summary replies (`summary: true`), whose parts are not forwarded. v2 shows a compaction as one
   * `compaction` record (the `session.compaction.*` frames and the list item), and the list omits the v1 `/compact`
   * turn and its reply. OpenChamber 2.8 keeps a message it learned from events but cannot find in the list beside the
   * listed ones, so forwarding them drew an extra summary reply that could stay below newer messages.
   */
  private summaries = new Map<string, Set<string>>();

  translate(directory: string, ev: OCEvent): V2Envelope[] {
    switch (ev.type) {
      case "session.inbox.enqueued":
      case "session.inbox.delivered":
      case "session.compaction.started":
      case "session.compaction.ended": {
        const { created, ...data } = ev.properties;
        return [this.frame(directory, ev.type, data, created)];
      }
      case "session.moved":
        return [this.frame(directory, ev.type, { ...ev.properties, subpath: subpathOf(directory) })];
      case "session.renamed":
      case "session.agent.selected":
      case "session.archived":
      case "session.unarchived":
      case "session.viewed":
      case "session.revert.staged":
      case "session.revert.cleared":
      case "session.revert.committed":
      case "session.compaction.delta":
      case "session.compaction.failed":
      case "shell.created":
      case "shell.exited":
      case "filesystem.changed":
      case "project.updated":
      case "provider.updated":
      case "model.updated":
      case "command.updated":
      case "vcs.branch.updated":
        return [this.frame(directory, ev.type, ev.properties)];
      case "session.shell.started": {
        const { messageID, shell } = ev.properties;
        const data = { sessionID: shell.metadata.sessionID, shell };
        return [this.frame(directory, ev.type, data, shell.time.started, messageID.replace(/^msg_/, "evt_"))];
      }
      case "session.shell.ended": {
        const { messageID, shell, message } = ev.properties;
        const sessionID = shell.metadata.sessionID;
        const at = shell.time.completed ?? Date.now();
        const [record, completion] = replyShellRecords(message, messageID);
        return [
          this.frame(directory, ev.type, { sessionID, shell, output: record?.output }, at),
          ...(completion === undefined
            ? []
            : [
                this.frame(
                  directory,
                  "session.synthetic",
                  { sessionID, text: completion.text, metadata: completion.metadata },
                  at,
                  completion.id.replace(/^msg_/, "evt_"),
                ),
              ]),
        ];
      }
      case "message.removed":
        return [
          this.frame(directory, "session.inbox.cancelled", {
            sessionID: ev.properties.sessionID,
            inboxID: ev.properties.messageID,
          }),
        ];
      case "session.created": {
        const info = ev.properties.info;
        return [
          this.frame(directory, "session.created", {
            sessionID: info.id,
            projectID: info.projectID,
            location: { directory: info.directory },
            subpath: subpathOf(info.directory),
            title: info.title,
            agent: info.agent ?? getAgentName(),
            ...(info.model !== undefined ? { model: info.model } : {}),
            ...(info.parentID !== undefined ? { parentID: info.parentID } : {}),
            ...(info.parentMessageID !== undefined ? { parentMessageID: info.parentMessageID } : {}),
            ...(info.metadata !== undefined ? { metadata: info.metadata } : {}),
          }),
          ...this.usageFrames(directory, info),
        ];
      }
      case "session.updated": {
        const info = ev.properties.info;
        return [
          ...(info.metadata !== undefined
            ? [this.frame(directory, "session.metadata.updated", { sessionID: info.id, metadata: info.metadata })]
            : []),
          ...this.usageFrames(directory, info),
        ];
      }
      case "session.diff":
        return [this.frame(directory, "session.diff", ev.properties)];
      case "session.deleted": {
        const info = ev.properties.info;
        this.sessions.delete(info.id);
        this.reports.delete(info.id);
        this.summaries.delete(info.id);
        return [this.frame(directory, "session.deleted", { sessionID: info.id })];
      }
      case "session.status":
        return this.onStatus(directory, ev.properties.sessionID, ev.properties.status);
      case "session.idle": {
        const sessionID = ev.properties.sessionID;
        const st = this.sessions.get(sessionID);
        const frames: V2Envelope[] = [];
        if (st?.step && !st.step.ended) frames.push(...this.finalizeStep(directory, st.step));
        if (st?.executionEnded) {
          // session.error already published the execution's terminal frame.
        } else if (st?.step?.error?.name === "MessageAbortedError") {
          frames.push(this.frame(directory, "session.execution.interrupted", { sessionID, reason: "user" }));
        } else if (st?.step?.finish === "error") {
          frames.push(
            this.frame(directory, "session.execution.failed", {
              sessionID,
              error: st.step.error ?? { name: "UnknownError", data: { message: "Provider error" } },
            }),
          );
        } else {
          frames.push(this.frame(directory, "session.execution.succeeded", { sessionID }));
        }
        frames.push(this.frame(directory, "session.idle", { sessionID }));
        this.sessions.delete(sessionID);
        return frames;
      }
      case "session.error": {
        const { sessionID, error } = ev.properties;
        const frames: V2Envelope[] = [];
        const st = sessionID !== undefined ? this.state(sessionID) : undefined;
        if (sessionID !== undefined && st?.step && !st.step.ended) {
          st.step.finish = "error";
          st.step.error = error ?? { name: "UnknownError", data: { message: "session error" } };
          frames.push(...this.finalizeStep(directory, st.step));
        }
        if (sessionID !== undefined && st !== undefined && !st.executionEnded) {
          st.executionEnded = true;
          frames.push(
            error?.name === "MessageAbortedError"
              ? this.frame(directory, "session.execution.interrupted", { sessionID, reason: "user" })
              : this.frame(directory, "session.execution.failed", {
                  sessionID,
                  error: error ?? { name: "UnknownError", data: { message: "session error" } },
                }),
          );
        }
        return frames;
      }
      case "message.updated":
        return this.onMessageUpdated(directory, ev.properties.info);
      case "message.part.updated":
        return this.onPartUpdated(directory, ev.properties.part, ev.properties.delta);
      case "message.part.delta": {
        const { sessionID, messageID, partID, delta } = ev.properties;
        const part = this.state(sessionID).parts.get(partID);
        if (part === undefined || delta === "") return [];
        return [
          this.frame(directory, `session.${part.kind}.delta`, {
            sessionID,
            assistantMessageID: messageID,
            ordinal: part.ordinal,
            delta,
          }),
        ];
      }
      case "model.changed": {
        const { sessionID, model, previous } = ev.properties;
        return [
          this.frame(directory, "session.model.selected", {
            sessionID,
            model: { id: model.modelID, providerID: model.providerID },
            ...(previous !== undefined ? { previous: { id: previous.modelID, providerID: previous.providerID } } : {}),
          }),
        ];
      }
      case "permission.asked": {
        const p = ev.properties;
        return [this.frame(directory, "permission.asked", toV2Permission(p))];
      }
      case "permission.replied":
        return [this.frame(directory, "permission.replied", ev.properties)];
      case "question.asked":
        return [this.frame(directory, "form.created", { form: toQuestionForm(ev.properties) })];
      case "question.replied":
        return [
          this.frame(directory, "form.replied", {
            id: questionFormID(ev.properties.requestID),
            sessionID: ev.properties.sessionID,
            answer:
              ev.properties.formAnswer ??
              Object.fromEntries(ev.properties.answers.map((a, i) => [`q${i + 1}`, a.length === 1 ? a[0] : a])),
          }),
        ];
      case "question.rejected":
        return [
          this.frame(directory, "form.cancelled", {
            id: questionFormID(ev.properties.requestID),
            sessionID: ev.properties.sessionID,
          }),
        ];
      case "mcp.tools.changed":
        return [this.frame(directory, "mcp.status.changed", { server: ev.properties.server })];
      default:
        return [];
    }
  }

  private onStatus(directory: string, sessionID: string, status: OCSessionStatus): V2Envelope[] {
    const frames: V2Envelope[] = [this.frame(directory, "session.status", { sessionID, status })];
    const st = this.state(sessionID);
    if (status.type === "busy" && !st.executionStarted) {
      st.executionStarted = true;
      // A history reload while idle re-announces finished replies; the last one must not decide this outcome.
      if (st.step?.ended) delete st.step;
      frames.push(this.frame(directory, "session.execution.started", { sessionID }));
    }
    return frames;
  }

  private onMessageUpdated(directory: string, info: OCMessageWithParts["info"]): V2Envelope[] {
    if (info.role === "user") return []; // the UI inserts user messages optimistically
    if (info.summary === true) {
      let summaries = this.summaries.get(info.sessionID);
      if (summaries === undefined) this.summaries.set(info.sessionID, (summaries = new Set()));
      summaries.add(info.id);
      return [];
    }
    const st = this.state(info.sessionID);
    const frames: V2Envelope[] = [];
    const isNew = st.step === undefined || st.step.messageID !== info.id;
    if (isNew) {
      if (st.step && !st.step.ended) frames.push(...this.finalizeStep(directory, st.step));
      const step: StepState = {
        sessionID: info.sessionID,
        messageID: info.id,
        agent: info.mode !== "" ? info.mode : getAgentName(),
        model: v2AssistantModel(info),
        cost: info.cost,
        tokens: info.tokens,
        ended: false,
        streamed: false,
      };
      if (info.finish !== undefined) step.finish = info.finish;
      if (info.finish === "error") {
        step.error = info.error ?? { name: "UnknownError", data: { message: "Provider error" } };
      }
      st.step = step;
      // OpenChamber dates the reply from this frame and moves a known message whose date changes to the end of the
      // list (sync/event-reducer.ts `message.updated`). 2.8 and earlier read the envelope's `created`; 2.9 reads
      // `data.started`, the field OpenCode 2.4 defines (schema session-event.ts `Step.Started`), and without it
      // dropped every reply's date.
      frames.push(
        this.frame(
          directory,
          "session.step.started",
          {
            sessionID: info.sessionID,
            assistantMessageID: info.id,
            agent: step.agent,
            model: step.model,
            started: info.time.created,
          },
          info.time.created,
        ),
      );
    } else if (st.step) {
      st.step.cost = info.cost;
      st.step.tokens = info.tokens;
      if (info.finish !== undefined) st.step.finish = info.finish;
      if (info.finish === "error") {
        st.step.error = info.error ?? { name: "UnknownError", data: { message: "Provider error" } };
      }
      if (!st.step.streamed) {
        st.step.streamed = true;
        frames.push(
          this.frame(directory, "session.step.streamed", { sessionID: info.sessionID, assistantMessageID: info.id }),
        );
      }
    }
    if (st.step && !st.step.ended && info.time.completed !== undefined) {
      if (info.finish !== undefined) st.step.finish = info.finish;
      frames.push(...this.finalizeStep(directory, st.step, info.time.completed));
    }
    return frames;
  }

  private finalizeStep(directory: string, st: StepState, completed?: number): V2Envelope[] {
    if (st.ended) return [];
    st.ended = true;
    return [
      st.finish === "error"
        ? this.frame(
            directory,
            "session.step.failed",
            {
              sessionID: st.sessionID,
              assistantMessageID: st.messageID,
              rawFinish: st.finish,
              error: st.error ?? { name: "UnknownError", data: { message: "Provider error" } },
              cost: st.cost,
              tokens: st.tokens,
            },
            completed,
          )
        : this.frame(
            directory,
            "session.step.ended",
            {
              sessionID: st.sessionID,
              assistantMessageID: st.messageID,
              ...(st.finish !== undefined ? { finish: st.finish } : {}),
              cost: st.cost,
              tokens: st.tokens,
            },
            completed,
          ),
    ];
  }

  private onPartUpdated(directory: string, part: OCPart, delta?: string): V2Envelope[] {
    if (
      part.type === "file" ||
      part.type === "agent" ||
      part.type === "compaction" ||
      this.summaries.get(part.sessionID)?.has(part.messageID)
    )
      return [];
    return part.type === "tool" ? this.onToolPart(directory, part) : this.onTextPart(directory, part, delta);
  }

  private onTextPart(
    directory: string,
    part: Extract<OCPart, { type: "text" | "reasoning" }>,
    delta?: string,
  ): V2Envelope[] {
    // Shell creates this user turn on the server; there is no optimistic prompt. OpenChamber 2.5 maps no
    // `session.prompted` (packages/ui/src/lib/opencode/events.ts), so it learns of the turn from the inbox events;
    // without them the shell card joins the previous turn. Both keep the message's own time, ahead of its card.
    if (part.type === "text" && part.synthetic) {
      const created = part.time?.start ?? Date.now();
      return [
        this.frame(
          directory,
          "session.inbox.enqueued",
          {
            sessionID: part.sessionID,
            inboxID: part.messageID,
            item: { type: "user", delivery: "queue", payload: { text: part.text } },
          },
          created,
        ),
        this.frame(
          directory,
          "session.inbox.delivered",
          { sessionID: part.sessionID, inboxID: part.messageID },
          created,
        ),
      ];
    }
    const kind = part.type;
    const st = this.state(part.sessionID);
    const mid = part.messageID;
    const frames: V2Envelope[] = [];
    let ps = st.parts.get(part.id);
    if (!ps) {
      const counters = st.counters.get(mid) ?? { text: 0, reasoning: 0 };
      const ordinal = kind === "text" ? counters.text++ : counters.reasoning++;
      st.counters.set(mid, counters);
      ps = { kind, ordinal, ended: false };
      st.parts.set(part.id, ps);
      frames.push(
        this.frame(directory, `session.${kind}.started`, {
          sessionID: part.sessionID,
          assistantMessageID: mid,
          ordinal,
        }),
      );
    }
    if (typeof delta === "string" && delta !== "") {
      frames.push(
        this.frame(directory, `session.${kind}.delta`, {
          sessionID: part.sessionID,
          assistantMessageID: mid,
          ordinal: ps.ordinal,
          delta,
        }),
      );
    }
    if (!ps.ended && part.time?.end !== undefined) {
      ps.ended = true;
      frames.push(
        this.frame(directory, `session.${kind}.ended`, {
          sessionID: part.sessionID,
          assistantMessageID: mid,
          ordinal: ps.ordinal,
          text: part.text,
        }),
      );
    }
    return frames;
  }

  private onToolPart(directory: string, part: Extract<OCPart, { type: "tool" }>): V2Envelope[] {
    const st = this.state(part.sessionID);
    const name = v2ToolName(part);
    let ts = st.tools.get(part.id);
    if (!ts) {
      ts = {
        callID: part.callID,
        name,
        started: false,
        inputEnded: false,
        called: false,
        ended: false,
        raw: "",
        metadata: "",
      };
      st.tools.set(part.id, ts);
    }
    ts.callID = part.callID;
    const frames: V2Envelope[] = [];
    const base = { sessionID: part.sessionID, assistantMessageID: part.messageID, id: v2ToolId(part) };
    const state = part.state;

    if (state.status === "pending") {
      if (!ts.started) {
        ts.started = true;
        frames.push(this.frame(directory, "session.tool.input.started", { ...base, name }));
      }
      const raw = state.raw ?? "";
      if (raw.length > ts.raw.length) {
        const chunk = raw.slice(ts.raw.length);
        ts.raw = raw;
        frames.push(this.frame(directory, "session.tool.input.delta", { ...base, delta: chunk }));
      }
      return frames;
    }

    // mapTool renames a call when it leaves pending (eval -> shell). OpenChamber 2.x takes the tool name only from
    // input.started, so announce the card again under its new name before its input ends.
    if (!ts.started || (ts.name !== name && !ts.inputEnded)) {
      ts.started = true;
      frames.push(this.frame(directory, "session.tool.input.started", { ...base, name }));
    }
    ts.name = name;
    if (!ts.inputEnded) {
      ts.inputEnded = true;
      frames.push(
        this.frame(directory, "session.tool.input.ended", {
          ...base,
          text: ts.raw !== "" ? ts.raw : safeJson(state.input),
        }),
      );
    }
    if (!ts.called) {
      ts.called = true;
      frames.push(this.frame(directory, "session.tool.called", { ...base, input: state.input, executed: false }));
    }
    let reports = this.reports.get(part.sessionID);
    if (isBackgroundTask(part) && state.status === "running" && !reports?.has(part.id)) {
      if (reports === undefined) this.reports.set(part.sessionID, (reports = new Map()));
      reports.set(part.id, undefined);
    }
    const task = backgroundTask(part);
    if (task !== undefined) {
      if (!ts.ended) {
        ts.ended = true;
        frames.push(
          this.frame(directory, "session.tool.success", {
            ...base,
            content: [],
            metadata: task.metadata,
            executed: false,
          }),
        );
      }
      return frames;
    }
    // A background task this translator saw running reports when it ends, and again when its outcome changes (a
    // revived task ends anew): OpenChamber 2.x finishes the row from the last report it holds (subagent-run.ts
    // `findSubagentRun`). A card first seen finished (a history reload, an adapter restart) does not: its report is
    // in the message list (`subagentReportMessage`), which OpenChamber 2.x reads again after a reconnect
    // (event-reducer.ts `server.connected`). The frame keeps the task's end time and the list's id, so a report sent
    // again replaces itself where the task ended.
    const report = subagentReport(part);
    if (report !== undefined && state.status !== "running" && reports?.has(part.id)) {
      const reported = safeJson([report, state.time.end]);
      if (reported !== reports.get(part.id)) {
        reports.set(part.id, reported);
        frames.push(
          this.frame(directory, "session.synthetic", report, state.time.end, `evt_${subagentReportID(part)}`),
        );
      }
    }
    const background = backgroundShell(part);
    if (background !== undefined) {
      if (!ts.ended) {
        ts.ended = true;
        frames.push(
          this.frame(directory, "session.tool.success", {
            ...base,
            content: background.output !== "" ? [{ type: "text", text: background.output }] : [],
            metadata: background.metadata,
            executed: false,
          }),
        );
      }
      return frames;
    }
    // `called` carries no metadata (eval card headers, live output); 2.x reads it while running only from progress.
    if (state.status === "running" && state.metadata !== undefined) {
      const metadata = safeJson(state.metadata);
      if (metadata !== ts.metadata) {
        ts.metadata = metadata;
        frames.push(this.frame(directory, "session.tool.progress", { ...base, metadata: state.metadata }));
      }
    }

    if (!ts.ended && state.status === "completed") {
      ts.ended = true;
      frames.push(
        this.frame(directory, "session.tool.success", {
          ...base,
          content: state.output !== "" ? [{ type: "text", text: state.output }] : [],
          metadata: completedMetadata(name, state.metadata),
          executed: false,
        }),
      );
    } else if (!ts.ended && state.status === "error") {
      ts.ended = true;
      frames.push(
        this.frame(directory, "session.tool.failed", {
          ...base,
          error: { message: state.error, type: "error" },
          content: [],
          metadata: state.metadata ?? {},
          executed: false,
        }),
      );
    }
    return frames;
  }

  private state(sessionID: string): SessionState {
    let st = this.sessions.get(sessionID);
    if (!st) {
      st = { executionStarted: false, parts: new Map(), counters: new Map(), tools: new Map() };
      this.sessions.set(sessionID, st);
    }
    return st;
  }

  private usageFrames(directory: string, info: OCSession): V2Envelope[] {
    if (info.cost === undefined) return [];
    return [
      this.frame(directory, "session.usage.updated", {
        sessionID: info.id,
        cost: info.cost,
        tokens: info.tokens ?? zeroTokens(),
      }),
    ];
  }

  private frame(
    directory: string,
    type: string,
    data: Record<string, unknown>,
    created = Date.now(),
    id = genId("evt"),
  ): V2Envelope {
    const aggregateID = typeof data.sessionID === "string" ? data.sessionID : undefined;
    const seq = aggregateID === undefined ? undefined : (this.sequences.get(aggregateID) ?? 0) + 1;
    if (aggregateID !== undefined && seq !== undefined) this.sequences.set(aggregateID, seq);
    return {
      id,
      created,
      type,
      location: { directory },
      data,
      ...(aggregateID !== undefined && seq !== undefined ? { durable: { aggregateID, seq, version: 1 } } : {}),
    };
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "";
  }
}
