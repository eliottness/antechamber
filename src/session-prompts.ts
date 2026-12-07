import { getAgentName } from "./agent-name.js";
import { errorMessage, isRecord } from "./guards.js";
import { deliveredInstructions, INSTRUCTIONS_CUSTOM_TYPE, instructionDelivery } from "./instructions.js";
import type { EventSink, ManagedSession } from "./managed-session.js";
import { id, type PiEventTranslator } from "./pi-event-translation.js";
import type { PiRpcClient } from "./pi-rpc.js";
import { CONTEXT_MESSAGE_TYPE, nativePromptInput, v2PromptAttachments } from "./prompt-parts.js";
import { skillCommandText, slashTitlePrompt } from "./session-commands.js";
import { resolvePiFile } from "./session-discovery.js";
import type { SessionModels } from "./session-models.js";
import { branchEntries, getEntries } from "./session-tree.js";
import type { SessionTreeOperations } from "./session-tree-operations.js";
import { userMessageModel, type ModelSelection } from "./thinking-levels.js";
import type { OCMessageWithParts, OCPart, OCPromptPart, OCUserMessage } from "./types.js";

const SESSION_TITLE_MAX_CHARS = 60;

interface SessionPromptsServices {
  readonly persistMeta: (s: ManagedSession) => void;
  readonly emit: EventSink;
  readonly revive: (s: ManagedSession) => Promise<void>;
  readonly touch: (s: ManagedSession) => void;
  readonly ensureMessages: (s: ManagedSession) => OCMessageWithParts[];
  readonly tree: Pick<SessionTreeOperations, "commitRevertLive" | "syncTree">;
  readonly models: Pick<SessionModels, "setModelLive">;
  readonly events: Pick<PiEventTranslator, "emitPart" | "setStatus" | "deliverInput">;
  readonly emitUnknownError: (s: ManagedSession, message: string) => void;
  readonly announceNotice: (s: ManagedSession, message: string, created: number) => void;
}

export class SessionPrompts {
  constructor(private readonly services: SessionPromptsServices) {}

  async promptLive(
    s: ManagedSession,
    text: string,
    model?: ModelSelection,
    noReply = false,
    messageID?: string,
    delivery: "steer" | "queue" = "steer",
    parts?: readonly OCPromptPart[],
    metadata?: Record<string, unknown>,
    resume = false,
  ): Promise<void> {
    const pi = await this.preparePrompt(s, model);
    // The route accepts an empty prompt while quotes are pending, but a quote's admission can still fail after that:
    // an empty prompt with no context ahead of it would send OmO nothing.
    if (!noReply && text.trim() === "" && !parts?.some((part) => part.type === "file" || part.type === "agent")) {
      const messages = this.services.ensureMessages(s);
      const boundary = messages.findIndex((message) => message.info.id === s.tree.revert?.messageID);
      const visible = boundary < 0 ? messages : messages.slice(0, boundary);
      const user = visible.findLast((message) => message.info.role === "user")?.info;
      if (user?.role !== "user" || user.synthetic !== true) {
        throw new Error("prompt requires non-whitespace text, files, or agents");
      }
    }
    const native = nativePromptInput(text, parts ?? []);
    // OpenChamber treats instruction writes as best effort, so a rejected delivery must not fail the prompt;
    // the entries stay undelivered and are offered again before the next prompt.
    if (!noReply || resume)
      await this.deliverInstructions(s, pi).catch((error: unknown) =>
        console.error(`[instructions] delivery to ${s.info.id} failed:`, error),
      );
    const userMsg = this.publishPrompt(s, text, model, messageID, parts, metadata, noReply);

    if (noReply) {
      await this.admitContext(s, pi, userMsg, native.message, resume);
      return;
    }

    if (!(await this.dispatchPrompt(s, pi, userMsg, text, delivery, native, parts ?? []))) return;
    await this.bindPromptState(s);
  }

  private async preparePrompt(s: ManagedSession, model: ModelSelection | undefined): Promise<PiRpcClient> {
    const sessionId = s.info.id;
    if (s.pi === undefined) await this.services.revive(s);
    const pi = s.pi;
    if (pi === undefined) throw new Error(`session cannot be resumed: ${sessionId}`);
    this.services.touch(s);
    this.services.ensureMessages(s);

    await this.services.tree.commitRevertLive(s, pi);

    if (model !== undefined) {
      try {
        // This prompt already owns the operation queue; do not enqueue recursively.
        await this.services.models.setModelLive(s, model);
      } catch (error) {
        this.services.emitUnknownError(s, errorMessage(error));
        throw error;
      }
    }
    return pi;
  }

  private publishPrompt(
    s: ManagedSession,
    text: string,
    model: ModelSelection | undefined,
    messageID: string | undefined,
    inputParts?: readonly OCPromptPart[],
    metadata?: Record<string, unknown>,
    context = false,
  ): OCUserMessage {
    // OpenChamber sends a client-generated messageID with its optimistic
    // insert; the server MUST reuse it so the echoed message.part.updated /
    // message.updated events reconcile the optimistic entry in place instead
    // of rendering the user's message twice (event-reducer matches by id).
    const userMsg: OCUserMessage = {
      id: typeof messageID === "string" && messageID !== "" ? messageID : id("msg"),
      sessionID: s.info.id,
      role: "user",
      // A synthetic keeps the time its request was answered with, so a retry gets the same record.
      time: { created: s.admittingSynthetics?.get(messageID ?? "")?.record.time.created ?? Date.now() },
      agent: getAgentName(),
      model: userMessageModel(s.model ?? model ?? { providerID: "unknown", modelID: "unknown" }, s.thinkingLevel),
      ...(context ? { synthetic: true } : {}),
      ...(context && s.tree.promptDescriptions?.[messageID ?? ""] !== undefined
        ? { description: s.tree.promptDescriptions[messageID ?? ""] }
        : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
    if (metadata !== undefined) (s.tree.promptMetadata ??= {})[userMsg.id] = metadata;
    // The user moved on: the stop notice stays in this adapter's memory but is not replayed after a restart.
    if (!context) delete s.lastStop;
    const parts: OCPart[] = (inputParts ?? [{ type: "text", text }]).map((part) => ({
      ...part,
      id: part.id ?? id("prt"),
      sessionID: s.info.id,
      messageID: userMsg.id,
    }));
    if (inputParts?.some((part) => part.type !== "text")) (s.tree.promptParts ??= {})[userMsg.id] = [...inputParts];
    s.messages?.push({ info: userMsg, parts });
    s.info.time.updated = Date.now();
    const previousTitle = s.info.title;
    if (!context && s.info.title === "New session" && s.titleSource !== "user" && s.titleSource !== "native") {
      s.info.title = text.trim().replace(/\s+/g, " ").slice(0, SESSION_TITLE_MAX_CHARS) || "New session";
      s.titleSource = "fallback";
    }
    this.services.persistMeta(s);
    this.services.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    if (s.info.title !== previousTitle)
      this.services.emit(s.info.directory, {
        type: "session.renamed",
        properties: { sessionID: s.info.id, title: s.info.title },
      });
    this.services.emit(s.info.directory, { type: "message.updated", properties: { info: userMsg } });
    // Echo the user text part: the reducer replaces the client's sessionID-less
    // optimistic part (same type, new id) in place — without this echo a page
    // fetch merges the optimistic part back in and the text shows twice.
    for (const part of parts) this.services.events.emitPart(s, part);
    return userMsg;
  }

  /**
   * What the model has is read from the active native branch, not stored beside it: each delivery carries the
   * full delivered map in `details`, so after a revert, unrevert, fork or compaction the last delivery still in
   * context says exactly what to send again. Deliveries before a compaction's kept range are no longer in context
   * (OpenCode rewinds its instruction state the same way, core/session/projector.ts).
   */
  private async deliverInstructions(s: ManagedSession, pi: PiRpcClient): Promise<void> {
    const instructions = s.instructions ?? {};
    if (Object.keys(instructions).length === 0) return;
    const delivery = instructionDelivery(instructions, deliveredInstructions(branchEntries(await getEntries(pi))));
    if (delivery === undefined) return;
    const result = await pi.command({
      type: "send_custom_message",
      customType: INSTRUCTIONS_CUSTOM_TYPE,
      content: [{ type: "text", text: delivery.text }],
      display: false,
      details: { instructions: delivery.snapshot },
      triggerTurn: false,
    });
    if (!result.success) throw new Error(result.error ?? "instruction delivery rejected");
    await this.bindPromptState(s);
  }

  /**
   * No-reply context (v2 synthetic, v1 noReply) joins the native conversation without a turn:
   * OmO appends it now when idle, or after the running turn, so the next prompt carries it.
   * A v2 synthetic with `resume: true` (OpenChamber 2.9's continuation after a Run from a reply) also starts a turn
   * (core/agent-session.js `sendCustomMessage` `triggerTurn`). Idle OmO runs a turn on it and answers when that turn
   * ends; busy OmO steers it into the running turn and answers at once. Either way it is delivered when a turn takes
   * it: the loop announces its input messages, ours with its `details`, and OmO stores it at that `message_end`
   * (pi-agent-core agent-loop.js `runAgentLoop`). The queue is free for a steer or a Stop meanwhile.
   */
  private async admitContext(
    s: ManagedSession,
    pi: PiRpcClient,
    userMsg: OCUserMessage,
    text: string,
    resume: boolean,
  ): Promise<void> {
    let take = (): void => {};
    const taken = new Promise<void>((resolve) => (take = resolve));
    let delivered = false;
    const onTurn = (event: Record<string, unknown>): void => {
      if (event.type !== "message_end" || !isRecord(event.message) || event.message.role !== "custom") return;
      if (isRecord(event.message.details) && event.message.details.messageID === userMsg.id) {
        delivered = true;
        take();
      }
    };
    if (resume) pi.onEvent(onTurn);
    const reply = pi.command({
      type: "send_custom_message",
      customType: CONTEXT_MESSAGE_TYPE,
      content: [{ type: "text", text }],
      display: true,
      details: { messageID: userMsg.id },
      triggerTurn: resume,
    });
    let res: Awaited<typeof reply> | undefined;
    try {
      res = await (resume ? Promise.race([reply, taken.then(() => undefined)]) : reply);
      if (res !== undefined && !res.success) throw new Error(res.error ?? "context admission rejected");
    } catch (error) {
      pi.off("event", onTurn);
      this.withdrawUserMessage(s, userMsg.id);
      throw error;
    }
    // Once a turn took it, that turn reports its own failures as events.
    if (resume) reply.catch(() => undefined);
    const enqueued = (): void =>
      this.services.emit(s.info.directory, {
        type: "session.inbox.enqueued",
        properties: {
          sessionID: s.info.id,
          inboxID: userMsg.id,
          item: { type: "synthetic", payload: { text, ...(userMsg.metadata ? { metadata: userMsg.metadata } : {}) } },
        },
      });
    if (!resume || delivered) {
      pi.off("event", onTurn);
      // Bind the appended entry and persist the new leaf before announcing delivery, or a restart
      // restores the old branch without the context.
      await this.bindPromptState(s);
      enqueued();
      this.services.events.deliverInput(s, userMsg.id);
      return;
    }
    // Steered into the running turn: OmO keeps it queued, past that turn's end and past a Stop, until a turn takes it
    // (pi-agent-core agent.js drains queued steers after `agent_end`). Only this agent process holds it, unstored, so
    // it is gone if the process exits first.
    enqueued();
    const settle = (): void => {
      pi.off("event", onQueued);
      pi.off("exit", onExit);
    };
    const onQueued = (event: Record<string, unknown>): void => {
      onTurn(event);
      if (!delivered) return;
      settle();
      this.services.events.deliverInput(s, userMsg.id);
    };
    const onExit = (): void => {
      settle();
      this.withdrawUserMessage(s, userMsg.id);
    };
    pi.off("event", onTurn);
    pi.onEvent(onQueued);
    pi.onExit(onExit);
  }

  private async dispatchPrompt(
    s: ManagedSession,
    pi: PiRpcClient,
    userMsg: OCUserMessage,
    text: string,
    delivery: "steer" | "queue",
    native: ReturnType<typeof nativePromptInput>,
    parts: readonly OCPromptPart[],
  ): Promise<boolean> {
    const wasIdle = s.status.type === "idle";
    if (wasIdle) {
      s.toolByCallId = new Map();
      this.services.events.setStatus(s, { type: "busy" });
    }
    const input = { text: native.message, delivery, accepted: false, delivered: false };
    (s.inputs ??= new Map()).set(userMsg.id, input);
    const rejectInput = (): void => {
      s.inputs?.delete(userMsg.id);
      this.withdrawUserMessage(s, userMsg.id);
      if (wasIdle) this.services.events.setStatus(s, { type: "idle" });
    };
    const onNotification = (request: Record<string, unknown>): void => {
      if (request.method === "notify" && typeof request.message === "string") {
        // OpenChamber 2.x orders by creation time and breaks a same-millisecond tie on the (random) id, so the
        // command's output must be created after the command itself.
        const created = Math.max(Date.now(), userMsg.time.created + 1);
        this.services.announceNotice(s, request.message, created);
      }
    };
    if (text.startsWith("/")) pi.onExtensionUI(onNotification);
    const send = (message: string) =>
      pi.command({
        type: "prompt",
        ...native,
        message,
        streamingBehavior: delivery === "queue" ? "followUp" : "steer",
        clientMessageId: userMsg.id,
        ...slashTitlePrompt(text),
      });
    const res = await (async () => {
      const first = await send(native.message);
      // OmO rejects unknown commands before admission, so the same clientMessageId can be resent.
      const skill = first.success ? undefined : skillCommandText(native.message, first);
      if (skill === undefined) return first;
      input.text = skill;
      return send(skill);
    })()
      .catch((error: unknown) => {
        rejectInput();
        throw error;
      })
      .finally(() => {
        pi.off("extension_ui_request", onNotification);
      });
    if (!res.success) {
      rejectInput();
      this.services.emitUnknownError(s, res.error ?? "prompt rejected");
      return false;
    }
    input.accepted = true;
    this.services.emit(s.info.directory, {
      type: "session.inbox.enqueued",
      properties: {
        sessionID: s.info.id,
        inboxID: userMsg.id,
        // Admission time, not now: a print-only command's output was already announced during the prompt RPC.
        created: userMsg.time.created,
        item: {
          type: "user",
          delivery,
          payload: {
            text,
            ...v2PromptAttachments(parts),
            ...(userMsg.metadata ? { metadata: userMsg.metadata } : {}),
          },
        },
      },
    });
    if (input.delivered) this.services.events.deliverInput(s, userMsg.id);
    // Extension commands can finish without starting an agent turn.
    if (isRecord(res.data) && res.data.disposition === "handled") {
      // OmO handled the command on admission, ahead of the output it printed.
      if (!input.delivered) this.services.events.deliverInput(s, userMsg.id, userMsg.time.created);
      if (wasIdle) this.services.events.setStatus(s, { type: "idle" });
    }
    return true;
  }

  /** Take back a user message OmO did not admit: drop its stored parts and metadata and remove its card. */
  private withdrawUserMessage(s: ManagedSession, messageID: string): void {
    if (s.tree.promptParts) delete s.tree.promptParts[messageID];
    if (s.tree.promptMetadata) delete s.tree.promptMetadata[messageID];
    if (s.tree.promptDescriptions) delete s.tree.promptDescriptions[messageID];
    s.messages = s.messages?.filter((message) => message.info.id !== messageID);
    this.services.emit(s.info.directory, { type: "message.removed", properties: { sessionID: s.info.id, messageID } });
  }

  private async bindPromptState(s: ManagedSession): Promise<void> {
    // First message makes pi write the session file — bind it now so the
    // session (and its current title) survives an adapter restart.
    if (s.piPath === undefined && s.piSessionId !== undefined) {
      const piPath = await resolvePiFile(s.info.directory, s.piSessionId);
      if (piPath !== undefined) {
        s.piPath = piPath;
        this.services.persistMeta(s);
      }
    }
    await this.services.tree.syncTree(s);
  }
}
