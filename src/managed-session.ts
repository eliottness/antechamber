import type { ApprovalBridge } from "./approvals.js";
import type { PiRpcClient } from "./pi-rpc.js";
import type { InstructionEntryState, TitleSource } from "./session-store.js";
import type { SessionTreeState } from "./session-tree.js";
import type { ThinkingState } from "./thinking-levels.js";
import type { TodoBridge, TodoUpdated } from "./todo-bridge.js";
import type {
  OCAssistantMessage,
  OCEvent,
  OCMessageWithParts,
  OCModelRef,
  OCPart,
  OCSession,
  OCSessionStatus,
  OCToolPart,
} from "./types.js";

interface StreamingState {
  message: OCAssistantMessage;
  /** contentIndex → part; pi addresses streaming content by index. */
  parts: Map<number, OCPart>;
}

/** The record `POST /synthetic` answers with (OpenCode 2.x `SessionInbox.Info` for a synthetic). */
export interface SyntheticAdmission {
  id: string;
  sessionID: string;
  time: { created: number };
  type: "synthetic";
  payload: { text: string };
  description?: string;
}

export interface ManagedSession extends ThinkingState {
  info: OCSession;
  titleSource?: TitleSource;
  status: OCSessionStatus;
  /** undefined while dormant; resolved via get_state on create/revive. */
  model: OCModelRef | undefined;
  /** Suppress model-selection events until the session creation record has its final model. */
  initializing?: boolean;
  tree: SessionTreeState;

  /** undefined while dormant (restored from disk, no pi process spawned yet). */
  pi: PiRpcClient | undefined;
  /** Remove only this session's subscriptions when its client is transferred. */
  unwirePi?: () => void;
  /** pi's own session id + file — the bridge to persistence/restore. */
  piSessionId?: string;
  piPath?: string;
  /** Set while dormant: revive() spawns pi with `--session <piPath>`. */
  restored?: { piSessionId: string; piPath: string };
  /** Why the agent last stopped on its own; persisted and replayed as a notice until the next prompt. */
  lastStop?: { message: string; at: number };

  /** undefined for dormant sessions until history is parsed from the JSONL. */
  messages: OCMessageWithParts[] | undefined;
  historyFileSize?: number;
  /** Adapter-authored notices/errors remain local; persisted shell cards can be bound. */
  localMessageIds?: Set<string>;
  streaming: StreamingState | undefined;
  /**
   * toolCallId → tool part for the current agent run. pi streams tool calls
   * (toolcall_start/delta/end) inside one assistant message but delivers the
   * *result* later, in turn_end.toolResults — matched by toolCallId.
   */
  toolByCallId: Map<string, OCToolPart>;
  approvals?: ApprovalBridge;
  todoBridge?: TodoBridge;

  interruptRequested?: boolean;
  /** Counts abort requests, so a compaction cancelled by the user is not retried. */
  abortRequests?: number;
  activeUserMessageID?: string;
  deliveredInputCompactions?: Map<string, string>;
  inputs?: Map<string, { text: string; delivery: "steer" | "queue"; accepted: boolean; delivered: boolean }>;
  /**
   * Context (v2 synthetic) admitted since the last prompt or command: OpenChamber sends chat quotes this way, ahead of
   * a prompt that may have no text of its own. Recorded when the route accepts it, before its queued admission runs.
   */
  pendingContext?: Set<string>;
  instructions?: Record<string, InstructionEntryState>;

  /** A manual compaction started while idle; its end returns the session to idle. */
  compactingFromIdle?: boolean;
  compactionID?: string;
  /** The native reason of the running compaction, for its failure event. */
  compactionReason?: string;
  /** Retries sessionRpc still owes a `compact` command that OmO cancels on its own. */
  compactRetry?: { left: number; aborts: number };
  /** A cancelled compaction_end held back while its retry may continue the same compaction. */
  heldCompactionEnd?: Record<string, unknown>;
  /** Cancels the adapter-owned user bash waiter and its OmO execution. */
  cancelShell?: (interrupted?: boolean) => void;
  /** The reply's command while it runs, listed on `/api/shell` for the block's live output and Stop. */
  replyShell?: { id: string; command: string; startedAtMs: number; answered?: boolean };
  /** Synthetics being admitted, by id, with the record their request was answered with; OpenCode answers a repeated id
   * with the existing admission. An admitted one is found in history instead. */
  admittingSynthetics?: Map<string, { record: SyntheticAdmission; outcome?: Promise<unknown> }>;
  /**
   * Continuations OmO queued that no turn has taken yet, delivered when one does (PiEventTranslator). OmO stores
   * queued input and delivers it after an agent restart (core/lifecycle-session-binding.js), so this outlives the
   * agent process.
   */
  queuedInputs?: Set<string>;
  /** Messages a history read put in the cache without announcing them; the next refresh announces them. */
  unannounced?: Set<string>;

  /** Hooks wired by the approvals and child-task bridges. */
  hasPendingInteraction: () => boolean;
  hasRunningChildren: () => boolean;
  /** Live OmO background work (monitors) that keeps the agent process from idle eviction. */
  hasBackgroundWork?: () => boolean;
  /** Live wake sources OmO publishes over RPC (detached eval cells), which also block idle eviction. */
  hasWakeSources?: () => boolean;
  /** antechamber stopped the agent process itself (lifecycle `dormant`): its in-process work died with it. */
  onDormant?: () => void;
}

export type EventSink = (directory: string, event: OCEvent | TodoUpdated) => void;
