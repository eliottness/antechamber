import { errorBody, json } from "./http.js";
import { v2PromptAttachments } from "./prompt-parts.js";
import { sessionRoute } from "./route-context.js";
import { numberParam } from "./route-services.js";
import type { ManagedSession } from "./sessions.js";
import type { OCMessageWithParts } from "./types.js";
import { subagentReportMessage, toV2Message, type V2Message } from "./v2.js";

function messageTimeline(
  history: readonly OCMessageWithParts[],
  managed: ManagedSession,
  compaction: (id: string) => V2Message | undefined,
): V2Message[] {
  const messagesWithTurns = history.flatMap<V2Message>((message) => {
    if (message.parts.some((part) => part.type === "compaction")) {
      const item = compaction(message.info.id);
      return item === undefined ? [] : [item];
    }
    if (message.info.role === "assistant" && message.info.summary === true) return [];
    const item = toV2Message(message);
    const boundary = managed.tree.idleBoundaries?.[message.info.id];
    if (boundary === undefined) return [item];
    return [
      item,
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
    const found = (services.sessions.messages(sessionId) ?? []).find((m) => m.info.id === messageId);
    if (!found) {
      json(res, 404, errorBody("MessageNotFoundError", `message not found: ${messageId}`));
      return;
    }
    json(res, 200, { data: toV2Message(found) });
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
