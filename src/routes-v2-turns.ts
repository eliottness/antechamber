import { randomUUID } from "node:crypto";
import { errorMessage } from "./guards.js";
import { HttpError, errorBody, json, RequestBodyError } from "./http.js";
import { SHELL_CANCELLATION_KEY } from "./omo-shells.js";
import { nativePromptInput, parsePromptParts, v2PromptAttachments, v2PromptParts } from "./prompt-parts.js";
import { optionalBoolean, optionalRecord, optionalString, readDelivery } from "./request-body.js";
import type { SyntheticAdmission } from "./managed-session.js";
import { sessionRoute, type SessionContext } from "./route-context.js";
import { modelRefFromBody, promptAsync, runSessionShell, runSessionSlash } from "./route-services.js";
import { announceSessionError, compactSession, replyCommandNote, unsupportedShare } from "./session-commands.js";

/** OpenChamber's subagent stop note (subagent-run.ts `subagentCancellationNote`). */
const SUBAGENT_CANCELLATION_KEY = "openchamberSubagentCancellation";

/** Shell ids named by OpenChamber's stop note (background-shell.ts `shellCancellationNote`). */
function cancelledShells(metadata: Record<string, unknown> | undefined): string[] {
  const note = metadata?.[SHELL_CANCELLATION_KEY];
  if (note === null || typeof note !== "object") return [];
  const ids = "shellIDs" in note ? note.shellIDs : "shellID" in note ? [note.shellID] : [];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

async function compact({ services, req, res, sessionId, managed }: SessionContext) {
  const body = await services.body(req);
  readDelivery(body);
  if (body.id !== undefined && (typeof body.id !== "string" || !body.id.startsWith("msg_")))
    throw new RequestBodyError(400, "id must be a message ID");
  const inputID = body.id ?? `msg_${randomUUID().replaceAll("-", "")}`;
  const admission = services.sessions.admitCompaction(sessionId, inputID);
  if (admission.kind === "conflict") {
    json(res, 409, errorBody("ConflictError", "Message ID already in use"));
    return;
  }
  if (admission.kind === "existing") {
    json(res, 200, { data: admission.item });
    return;
  }
  // The agent can stop before compaction_end: if the compaction is still this request's, no event closed it,
  // so the client's card would stay "running" unless it is failed here.
  const fail = (message: string) => {
    if (managed.compactionID !== inputID) return;
    delete managed.compactionID;
    delete managed.compactionReason;
    services.broadcast(managed.info.directory, {
      type: "session.compaction.failed",
      properties: {
        sessionID: sessionId,
        inputID,
        reason: "manual",
        error: { name: "CompactionError", data: { message } },
      },
    });
  };
  void compactSession(services.sessions, sessionId)
    .then((result) => {
      if (result.kind === "error") {
        fail(result.message);
        announceSessionError(
          { sessions: services.sessions, session: managed, emit: services.broadcast },
          "BadRequestError",
          result.message,
        );
      }
      if (managed.compactionID === inputID) delete managed.compactionID;
    })
    .catch((error: unknown) => {
      fail(errorMessage(error));
      announceSessionError(
        { sessions: services.sessions, session: managed, emit: services.broadcast },
        error instanceof Error ? error.name : "UnknownError",
        errorMessage(error),
      );
    });
  json(res, 200, { data: admission.item });
}

/**
 * The admission a repeated synthetic id answers with, as OpenCode does (core/session/inbox.ts `reconcile`): the one
 * being admitted, with the outcome a Run note's answer waits for, or the admitted synthetic on the conversation. An id
 * another kind of message holds is a conflict.
 */
function existingSynthetic(
  services: SessionContext["services"],
  managed: SessionContext["managed"],
  id: string,
): { record: SyntheticAdmission; outcome?: Promise<unknown> } | "conflict" | undefined {
  const admitting = managed.admittingSynthetics?.get(id);
  if (admitting !== undefined) return admitting;
  const held = services.sessions.messages(managed.info.id)?.find((message) => message.info.id === id);
  if (held === undefined) return undefined;
  if (held.info.role !== "user" || held.info.synthetic !== true) return "conflict";
  const text = held.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
  return {
    record: {
      id,
      sessionID: managed.info.id,
      time: { created: held.info.time.created },
      type: "synthetic",
      payload: { text },
      ...(held.info.description !== undefined ? { description: held.info.description } : {}),
    },
  };
}

/** A Run's note is answered once OmO admitted it, so a retry gets the same answer as the first request. */
function answerAdmission(res: SessionContext["res"], record: SyntheticAdmission, failure: unknown): void {
  if (failure === undefined) json(res, 200, { data: record });
  else json(res, 500, errorBody("UnknownError", `OmO did not admit the note: ${errorMessage(failure)}`));
}

async function synthetic({ services, req, res, sessionId, managed }: SessionContext) {
  const body = await services.body(req);
  if (typeof body.text !== "string" || body.text.trim() === "") {
    json(res, 400, { _tag: "InvalidRequestError", message: "text must be a non-whitespace string" });
    return;
  }
  const delivery = readDelivery(body, "BadRequestError") ?? "steer";
  const metadata = optionalRecord(body, "metadata");
  // OpenChamber 2.9 continues the agent after a Run from a reply with `resume: true` (sync/reply-commands.ts
  // `continueFromReplyCommand`). OpenCode wakes the session unless `resume` is false; only an explicit true starts a
  // turn here, since older clients sent notes and quotes without the field.
  const resume = optionalBoolean(body, "resume", "BadRequestError") === true;
  const unstoppable = cancelledShells(metadata).filter((id) => !services.sessions.shells.stoppable(id));
  if (unstoppable.length > 0) {
    // OpenChamber sends this note before it removes the shells and stops nothing when the note fails:
    // refuse it rather than tell the agent about a stop that cannot happen.
    json(
      res,
      400,
      errorBody(
        "UnsupportedError",
        `OmO cannot stop ${unstoppable.join(", ")}: only eval cells and a command run from a reply can be stopped`,
      ),
    );
    return;
  }
  // OpenChamber's subagent stop sends this note, then interrupts the child (client.ts `stopSubagent`,
  // 2.5.3). An OmO task child has no RPC to stop it, so refuse the note: the agent is never told of a stop.
  if (metadata?.[SUBAGENT_CANCELLATION_KEY] !== undefined) {
    json(res, 400, errorBody("UnsupportedError", "OmO cannot stop a subagent from OpenChamber"));
    return;
  }
  if (body.description !== undefined && typeof body.description !== "string")
    throw new RequestBodyError(400, "description must be a string");
  const requested = typeof body.id === "string" && body.id !== "" ? body.id : undefined;
  // A second client continuing the same Run must not start a second turn.
  const existing = requested === undefined ? undefined : existingSynthetic(services, managed, requested);
  if (existing === "conflict") {
    json(res, 409, errorBody("ConflictError", "Message ID already in use"));
    return;
  }
  if (existing !== undefined) {
    answerAdmission(res, existing.record, await existing.outcome);
    return;
  }
  const messageID = requested ?? `msg_${randomUUID().replaceAll("-", "")}`;
  const admission: SyntheticAdmission = {
    id: messageID,
    sessionID: sessionId,
    time: { created: Date.now() },
    type: "synthetic",
    payload: { text: body.text },
    ...(body.description !== undefined ? { description: body.description } : {}),
  };
  const admitting = (managed.admittingSynthetics ??= new Map());
  const pending: { record: SyntheticAdmission; outcome?: Promise<unknown> } = { record: admission };
  admitting.set(messageID, pending);
  if (body.description !== undefined) (managed.tree.promptDescriptions ??= {})[messageID] = body.description;
  // A continuation is its own turn's input, not context waiting for the next prompt.
  if (!resume) (managed.pendingContext ??= new Set()).add(messageID);
  const admitted = promptAsync(
    services,
    managed,
    body.text,
    undefined,
    true,
    messageID,
    delivery,
    undefined,
    metadata,
    resume,
  );
  void admitted.then(() => admitting.delete(messageID));
  // A Run's note is answered once OmO admitted it: OpenChamber runs the command only after a successful note, and the
  // command is a Run only if its note is on the conversation (session-commands.ts `runShellCommand`).
  if (replyCommandNote(metadata) !== undefined) {
    pending.outcome = admitted;
    answerAdmission(res, admission, await admitted);
    return;
  }
  // OpenChamber 2.3.2 treats anything but 200 + the admitted record as a failed send (captured OpenCode shape).
  json(res, 200, { data: admission });
}

export const turnRoutes = [
  sessionRoute("POST", "/compact", compact),
  sessionRoute("POST", "/summarize", compact),
  sessionRoute("POST", "/shell", async ({ services, managed, req, res }) => {
    const result = await runSessionShell(services, managed, await services.body(req));
    if (result.kind === "input") {
      json(res, 400, errorBody("BadRequestError", "command is required"));
      return;
    }
    if (result.kind === "busy") {
      json(res, 409, errorBody("SessionBusyError", "session is busy"));
      return;
    }
    if (result.kind === "error") {
      json(res, 400, errorBody("BadRequestError", result.message));
      return;
    }
    res.writeHead(204).end();
  }),
  sessionRoute("POST", "/command", async ({ services, req, res, sessionId, managed }) => {
    const body = await services.body(req);
    const delivery = readDelivery(body);
    // Attachments are adapted before the name is checked, so their errors keep precedence over a missing name.
    const parts = [...parsePromptParts(body.parts), ...v2PromptParts("", body.files, body.agents)];
    // Preserve the legacy input-error response from parseSlashCommand.
    if (typeof body.name !== "string" || (body.text !== undefined && typeof body.text !== "string"))
      throw new HttpError(400, "BadRequestError", "command is required");
    const messageID = optionalString(body, "id", "BadRequestError");
    // The command carries the quotes sent before it; ones sent while it runs wait for the next prompt.
    const quotes = [...(managed.pendingContext ?? [])];
    const result = await runSessionSlash(services, sessionId, {
      command: body.name,
      arguments: body.text ?? "",
      messageID,
      parts,
      delivery,
    });
    if (result.kind === "input") {
      json(res, 400, errorBody("BadRequestError", "command is required"));
      return;
    }
    for (const quote of quotes) managed.pendingContext?.delete(quote);
    res.writeHead(204).end();
  }),
  sessionRoute(["POST", "DELETE"], "/share", ({ services, managed, res }) => {
    announceSessionError(
      { sessions: services.sessions, session: managed, emit: services.broadcast },
      unsupportedShare.name,
      unsupportedShare.data.message,
    );
    json(res, 400, errorBody(unsupportedShare.name, unsupportedShare.data.message));
  }),
  sessionRoute("POST", "/prompt", async ({ services, req, res, sessionId, managed }) => {
    const body = await services.body(req);
    if (typeof body.text !== "string") {
      json(res, 400, { _tag: "InvalidRequestError", message: "text must be a string" });
      return;
    }
    const explicit = parsePromptParts(body.parts);
    const text = body.text;
    const parts =
      explicit.length > 0
        ? [...explicit, ...v2PromptParts("", body.files, body.agents)]
        : v2PromptParts(text, body.files, body.agents);
    // OpenChamber sends chat quotes as context ahead of the prompt, so a prompt of quotes alone has no text;
    // OmO runs it as an empty user message after the quotes (RPC probe 2026-11-19).
    if (
      text.trim() === "" &&
      !parts.some((part) => part.type === "file" || part.type === "agent") &&
      !managed.pendingContext?.size
    ) {
      json(res, 400, {
        _tag: "InvalidRequestError",
        message: "prompt requires non-whitespace text, files, or agents",
      });
      return;
    }
    const metadata = optionalRecord(body, "metadata");
    if (body.skills !== undefined) {
      if (!Array.isArray(body.skills)) throw new RequestBodyError(400, "skills must be an array");
      const skill: unknown = body.skills[0];
      if (skill !== undefined) {
        if (typeof skill !== "object" || skill === null || !("id" in skill) || typeof skill.id !== "string")
          throw new RequestBodyError(400, "skills must contain {id} references");
        // GET /api/skill lists none, so any reference is unknown. OpenChamber retries without
        // the attachment on exactly this tagged OpenCode error.
        json(res, 400, { _tag: "InvalidRequestError", message: `Skill not found: ${skill.id}` });
        return;
      }
    }
    // Reject an attachment the native RPC cannot carry before acknowledging the prompt.
    nativePromptInput(text, parts);
    const messageID =
      typeof body.id === "string" && body.id !== "" ? body.id : `msg_${randomUUID().replaceAll("-", "")}`;
    const model = modelRefFromBody(
      body.model ?? (body.variant !== undefined ? managed.model : undefined),
      body.variant,
    );
    const delivery = readDelivery(body, "BadRequestError") ?? "steer";
    managed.pendingContext?.clear();
    void promptAsync(
      services,
      managed,
      text,
      model,
      false,
      messageID,
      delivery,
      parts.length > 0 ? parts : undefined,
      metadata,
    );
    json(res, 200, {
      data: {
        id: messageID,
        sessionID: sessionId,
        time: { created: Date.now() },
        type: "user",
        text,
        payload: { text, ...v2PromptAttachments(parts) },
        delivery,
        ...(metadata !== undefined ? { metadata } : {}),
      },
    });
  }),
  sessionRoute("POST", "/synthetic", synthetic),
  sessionRoute("POST", "/context", synthetic),
  sessionRoute("POST", "/interrupt", async ({ services, sessionId, res }) => {
    const interrupted = await services.sessions.abort(sessionId);
    // Bare body, as captured from OpenCode 2.x: OpenChamber reads `result.interrupted` directly.
    json(res, 200, { interrupted });
  }),
];
