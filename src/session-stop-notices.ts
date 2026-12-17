import type { EventSink, ManagedSession } from "./managed-session.js";
import { describeStop, PiStoppedError, type PiRpcClient } from "./pi-rpc.js";
import { noticeMessage } from "./session-commands.js";
import type { OCMessageWithParts, OCPart } from "./types.js";

/**
 * The stop notice card. Its id derives from the stop time, so the live card and every replay after a
 * history re-parse are one message, never duplicates.
 */
function stopNotice(
  s: ManagedSession,
  stop: NonNullable<ManagedSession["lastStop"]>,
  before: readonly OCMessageWithParts[],
): ReturnType<typeof noticeMessage> {
  const notice = noticeMessage(
    s,
    stop.message,
    { name: "AgentStoppedError", data: { message: stop.message } },
    stop.at,
  );
  notice.info.id = `msg_agentstop_${stop.at}`;
  // OpenChamber 2.x shows a turn ending on an error row with that row's effort: the one of the reply it interrupted.
  const reply = before.findLast((message) => message.info.role === "assistant" && message.info.variant !== undefined);
  if (reply?.info.role === "assistant" && reply.info.variant !== undefined) notice.info.variant = reply.info.variant;
  for (const part of notice.parts) {
    part.id = `prt_agentstop_${stop.at}`;
    part.messageID = notice.info.id;
  }
  return notice;
}

/** Show the last unexplained stop again after a history re-parse or adapter restart, where it happened. */
export function replayStop(
  s: ManagedSession,
  messages: OCMessageWithParts[],
  stop: NonNullable<ManagedSession["lastStop"]>,
): void {
  if (messages.some((message) => message.info.id === `msg_agentstop_${stop.at}`)) return;
  // Like appendMessage: never inside the hidden redo branch while reverted.
  const boundary = messages.findIndex((message) => message.info.id === s.tree.revert?.messageID);
  const later = messages.findIndex((message) => message.info.time.created > stop.at);
  const at = Math.min(later < 0 ? messages.length : later, boundary < 0 ? messages.length : boundary);
  const notice = stopNotice(s, stop, messages.slice(0, at));
  notice.info.parentID = messages.slice(0, at).findLast((message) => message.info.role === "user")?.info.id ?? "";
  (s.localMessageIds ??= new Set()).add(notice.info.id);
  messages.splice(at, 0, notice);
}

interface SessionStopNoticesServices {
  readonly persistMeta: (s: ManagedSession) => void;
  readonly emit: EventSink;
  readonly reportPersistenceError: (s: ManagedSession, error: unknown) => void;
  readonly ensureMessages: (s: ManagedSession) => OCMessageWithParts[];
  readonly appendMessage: (sessionId: string, message: OCMessageWithParts) => void;
  readonly emitPart: (s: ManagedSession, part: OCPart) => void;
}

export class SessionStopNotices {
  private readonly stopShown = new WeakSet<PiRpcClient>();

  constructor(private readonly services: SessionStopNoticesServices) {}

  showExit(s: ManagedSession, pi: PiRpcClient, stop: NonNullable<ManagedSession["lastStop"]>): void {
    this.stopShown.add(pi);
    this.showStop(s, stop);
  }

  /** A failed revival unwires before disposing; only report a stop the exit handler did not already show. */
  reportRevivalStop(s: ManagedSession, pi: PiRpcClient, error: unknown): void {
    if (!(error instanceof PiStoppedError) || this.stopShown.has(pi)) return;
    const message = describeStop(pi.stopReason ?? error.reason);
    s.lastStop = { message, at: Date.now() };
    try {
      this.services.persistMeta(s);
    } catch (error) {
      this.services.reportPersistenceError(s, error);
    }
    this.showStop(s, s.lastStop);
    this.services.emit(s.info.directory, {
      type: "session.error",
      properties: { sessionID: s.info.id, error: { name: "AgentStoppedError", data: { message } } },
    });
  }

  private showStop(s: ManagedSession, stop: NonNullable<ManagedSession["lastStop"]>): void {
    const messages = this.services.ensureMessages(s);
    let notice = messages.find((message) => message.info.id === `msg_agentstop_${stop.at}`);
    if (notice === undefined) {
      notice = stopNotice(s, stop, messages);
      this.services.appendMessage(s.info.id, notice);
    }
    this.services.emit(s.info.directory, { type: "message.updated", properties: { info: notice.info } });
    for (const part of notice.parts) this.services.emitPart(s, part);
  }
}
