import type { IncomingMessage, ServerResponse } from "node:http";
import { errorBody, json } from "./http.js";
import type { SessionManager } from "./sessions.js";

const SESSION_ID = /^ses_[0-9A-Za-z]+$/;
const CELL_ID = /^[\w.:-]{1,128}$/;
const DEFAULT_PEEK_BYTES = 8 * 1024;

/**
 * `/antechamber/work-status/<session>` and its actions. These are antechamber's own routes, not
 * OpenCode's: the OmO Work extension service authenticates with the run-record token.
 */
export async function handleWorkStatus(
  sessions: Pick<SessionManager, "get" | "workStatus">,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  const [sessionID, kind, target, action] = url.pathname
    .slice("/antechamber/work-status/".length)
    .split("/")
    .map((part) => decodeURIComponent(part));
  if (sessionID === undefined || !SESSION_ID.test(sessionID)) {
    json(res, 400, errorBody("BadRequestError", "Expected /antechamber/work-status/<session id>"));
    return;
  }
  const s = sessions.get(sessionID);
  if (s === undefined) {
    json(res, 404, errorBody("NotFoundError", `Session not found: ${sessionID}`));
    return;
  }
  if (kind === undefined && method === "GET") {
    json(res, 200, await sessions.workStatus.snapshot(s));
    return;
  }
  if (kind === "eval" && target !== undefined && CELL_ID.test(target)) {
    if (action === undefined && method === "GET") {
      const tail = Number(url.searchParams.get("tailBytes") ?? DEFAULT_PEEK_BYTES);
      json(
        res,
        200,
        await sessions.workStatus.peekEvalCell(s, target, Number.isFinite(tail) ? tail : DEFAULT_PEEK_BYTES),
      );
      return;
    }
    if (action === "stop" && method === "POST") {
      req.resume();
      json(res, 200, await sessions.workStatus.stopEvalCell(s, target));
      return;
    }
  }
  if (kind === "goal" && target === "fire" && action === undefined && method === "POST") {
    req.resume();
    await sessions.workStatus.fireGoalContinuation(s);
    res.writeHead(204).end();
    return;
  }
  json(res, 404, errorBody("NotFoundError", `Unknown work-status route: ${method} ${url.pathname}`));
}
