import { errorBody, json } from "./http.js";
import { v2PromptAttachments } from "./prompt-parts.js";
import { sessionRoute } from "./route-context.js";
import { numberParam } from "./route-services.js";
import type { ManagedSession } from "./sessions.js";
import type { OCMessageWithParts } from "./types.js";
import { replyCommandNote } from "./session-commands.js";
import { replyShellRecords, subagentReportMessage, toV2Message, type V2Message } from "./v2.js";

/**
 * Runs from a reply, by the shell message id their note reserved, each mapped to its bash card. They list as
 * OpenCode 2.4's shell records (`replyShellRecords`): the card and its user turn are not listed. The card must run the
 * note's command, the same test the shell route applies at dispatch (session-commands.ts `runShellCommand`).
 */
function replyRuns(history: readonly OCMessageWithParts[]): Map<string, OCMessageWithParts> {
  const notes = new Map(
    history.flatMap((message) => {
      const note = message.info.role === "user" ? replyCommandNote(message.info.metadata) : undefined;
      return note === undefined ? [] : [[note.shellMessageID, note.command] as const];
    }),
  );
  const runs = new Map<string, OCMessageWithParts>();
  for (const message of history) {
    const id = message.info.id.slice(0, -1);
    const part = message.parts[0];
    if (message.info.role !== "assistant" || !message.info.id.endsWith("z") || notes.get(id) === undefined) continue;
    if (part?.type === "tool" && part.state.input.command === notes.get(id)) runs.set(id, message);
  }
  return runs;
}

function messageTimeline(
  history: readonly OCMessageWithParts[],
  managed: ManagedSession,
  compaction: (id: string) => V2Message | undefined,
): V2Message[] {
  const runs = replyRuns(history);
  const messagesWithTurns = history.flatMap<V2Message>((message) => {
    if (message.parts.some((part) => part.type === "compaction")) {
      const item = compaction(message.info.id);
      return item === undefined ? [] : [item];
    }
    if (message.info.role === "assistant" && message.info.summary === true) return [];
    // A Run's card (`<id>z`) lists as its records and its user turn (`<id>u`) not at all.
    const run = /[uz]$/.test(message.info.id) ? runs.get(message.info.id.slice(0, -1)) : undefined;
    const items =
      run === undefined
        ? [toV2Message(message)]
        : message === run
          ? replyShellRecords(message, run.info.id.slice(0, -1))
          : [];
    const boundary = managed.tree.idleBoundaries?.[message.info.id];
    if (boundary === undefined) return items;
    return [
      ...items,
      {
        id: `msg_idle_${message.info.id.replace(/^msg_/, "")}`,
        type: "idle" as const,
        time: { created: boundary.at },
        outcome: boundary.outcome,
        ...(boundary.error !== undefined ? { error: boundary.error } : {}),
      },
    ];
  });
  if (managed.compactionID && !messagesWithTurns.some((message) => message.id === managed.compactionID)) {
    const item = compaction(managed.compactionID);
    if (item !== undefined) messagesWithTurns.push(item);
  }
  // Each finished background subagent's report, where its child ended (see `subagentReportMessage`).
  for (const message of history)
    for (const part of message.parts) {
      const report = part.type === "tool" ? subagentReportMessage(part) : undefined;
      if (report === undefined) continue;
      const before = messagesWithTurns.findLastIndex((item) => item.time.created <= report.time.created);
      messagesWithTurns.splice(before + 1, 0, report);
    }
  return messagesWithTurns;
}

function messagePage(timeline: V2Message[], url: URL) {
  const order = url.searchParams.get("order");
  const limit = numberParam(url.searchParams.get("limit"));
  let messages = timeline;
  if (order !== "asc") messages.reverse(); // v2 default is newest-first; the timeline is this request's own array
  const cursor = url.searchParams.get("cursor");
  if (cursor !== null) {
    const boundary = messages.findIndex((message) => message.id === cursor);
    if (boundary >= 0) messages = messages.slice(boundary + 1);
  }
  const page = limit === undefined ? messages : messages.slice(0, limit);
  const last = page.at(-1);
  return { data: page, cursor: { previous: null, next: last && page.length < messages.length ? last.id : null } };
}

function inbox(managed: ManagedSession, messages: readonly OCMessageWithParts[]) {
  return [...(managed.inputs ?? [])].flatMap(([id, input]) => {
    if (!input.accepted || input.delivered) return [];
    const message = messages.find((item) => item.info.id === id);
    if (message?.info.role !== "user") return [];
    return [
      {
        id,
        sessionID: managed.info.id,
        time: { created: message.info.time.created },
        type: "user",
        delivery: input.delivery,
        payload: {
          text: message.parts
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
          ...v2PromptAttachments(message.parts.filter((part) => part.type === "file" || part.type === "agent")),
          ...(message.info.metadata !== undefined ? { metadata: message.info.metadata } : {}),
        },
      },
    ];
  });
}

export const messageRoutes = [
  sessionRoute("GET", "/message/:messageId", ({ services, sessionId, res }, { messageId }) => {
    const history = services.sessions.messages(sessionId) ?? [];
    const runs = replyRuns(history);
    // A Run answers by its records' ids: its own id and `<id>_done`. Its card and user turn are not listed.
    const run = runs.get(messageId) ?? (messageId.endsWith("_done") ? runs.get(messageId.slice(0, -5)) : undefined);
    const internal = /[uz]$/.test(messageId) && runs.has(messageId.slice(0, -1));
    const found = internal ? undefined : history.find((m) => m.info.id === messageId);
    const item =
      found !== undefined
        ? toV2Message(found)
        : run === undefined
          ? undefined
          : replyShellRecords(run, run.info.id.slice(0, -1)).find((message) => message.id === messageId);
    if (item === undefined) {
      json(res, 404, errorBody("MessageNotFoundError", `message not found: ${messageId}`));
      return;
    }
    json(res, 200, { data: item });
  }),
  sessionRoute("GET", "/message", ({ services, managed, sessionId, res, url }) => {
    const history = services.sessions.messages(sessionId) ?? [];
    const timeline = messageTimeline(history, managed, (id) => services.sessions.compaction(sessionId, id));
    json(res, 200, messagePage(timeline, url));
  }),
  sessionRoute("GET", "/inbox", ({ services, managed, sessionId, res }) => {
    json(res, 200, { data: inbox(managed, services.sessions.messages(sessionId) ?? []) });
  }),
];
