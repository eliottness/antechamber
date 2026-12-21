import { getAgentName } from "./agent-name.js";
import { errorBody, HttpError, json, RequestBodyError, withHttpPolicy } from "./http.js";
import { debugLog } from "./misc-routes.js";
import { archiveTimestamp, optionalRecord, optionalString, readDelivery } from "./request-body.js";
import { route, sessionRoute, type SessionContext } from "./route-context.js";
import { modelRefFromBody, numberParam, sessionDirectory, type RouteServices } from "./route-services.js";
import type { OCSession } from "./types.js";
import { toV2Session, type V2Session } from "./v2.js";

function v2Session(services: RouteServices, info: OCSession, managed = services.sessions.get(info.id)): V2Session {
  return toV2Session(info, { model: managed?.model, agent: info.agent ?? getAgentName() });
}

type V2SessionCursor = { updated: number; id: string };

function encodeSessionCursor(session: V2Session): string {
  return Buffer.from(JSON.stringify({ updated: session.time.updated, id: session.id })).toString("base64url");
}

function decodeSessionCursor(value: string | null): V2SessionCursor | undefined {
  if (value === null || value === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "updated" in parsed &&
      "id" in parsed &&
      typeof parsed.updated === "number" &&
      Number.isFinite(parsed.updated) &&
      typeof parsed.id === "string"
    ) {
      return { updated: parsed.updated, id: parsed.id };
    }
  } catch {
    // A malformed continuation cursor starts a fresh listing, as OpenCode's
    // clients may retain a cursor across a restarted local server.
  }
  return undefined;
}

function compareSessions(left: V2Session, right: V2Session, order: "asc" | "desc"): number {
  const comparison = left.time.updated - right.time.updated || left.id.localeCompare(right.id);
  return order === "asc" ? comparison : -comparison;
}

function followsCursor(session: V2Session, cursor: V2SessionCursor, order: "asc" | "desc"): boolean {
  const comparison = session.time.updated - cursor.updated || session.id.localeCompare(cursor.id);
  return order === "asc" ? comparison > 0 : comparison < 0;
}

/** Sorts `infos` in place: callers pass the list they just built for this request. */
function sessionPage(infos: V2Session[], query: URLSearchParams) {
  const order = query.get("order") === "asc" ? "asc" : "desc";
  const limit = numberParam(query.get("limit"));
  let sessions = infos.sort((left, right) => compareSessions(left, right, order));
  const cursor = decodeSessionCursor(query.get("cursor"));
  if (cursor !== undefined) sessions = sessions.filter((session) => followsCursor(session, cursor, order));
  const page = limit !== undefined ? sessions.slice(0, limit) : sessions;
  // The 2.0.4 UI reads `cursor.previous` unconditionally — a list body
  // without a cursor throws "Cannot read properties of undefined".
  const next =
    limit !== undefined && page.length < sessions.length && page.at(-1) !== undefined
      ? encodeSessionCursor(page.at(-1)!)
      : null;
  return { data: page, cursor: { previous: null, next } };
}

async function stageRevert({ services, req, res, sessionId }: SessionContext) {
  const body = await services.body(req);
  const target = "before" in body ? body.before : body.messageID;
  if (typeof target !== "string" || target === "")
    throw new HttpError(400, "InvalidRequestError", "messageID is required");
  const info = await withHttpPolicy("session-tree", () => services.sessions.revert(sessionId, target));
  json(res, 200, { data: info.revert });
}

export const sessionCollectionRoutes = [
  route("GET", "/api/session", ({ services, res, url }) => {
    const dir = url.searchParams.get("directory") ?? url.searchParams.get("location");
    const search = url.searchParams.get("search");
    const parentID = url.searchParams.get("parentID");
    const archived = url.searchParams.get("archived");
    let infos = (dir !== null && dir !== "" ? services.sessions.list(dir) : services.sessions.listAll()).filter(
      // Synthetic monitor sessions stay internal; 2.x shows them in the OmO Work section.
      (session) => !services.sessions.monitors.owns(session.id),
    );
    if (search) infos = infos.filter((s) => s.title.toLowerCase().includes(search.toLowerCase()));
    if (parentID !== null)
      infos = infos.filter((session) => session.parentID === (parentID === "null" ? undefined : parentID));
    if (archived === "true" || archived === "false")
      infos = infos.filter((session) => (session.time.archived !== undefined) === (archived === "true"));
    const sessions = infos.map((info) => v2Session(services, info, services.sessions.peek(info.id)));
    json(res, 200, sessionPage(sessions, url.searchParams));
  }),
  route("POST", "/api/session", async ({ services, req, res, directory }) => {
    const body = await services.body(req);
    const id = optionalString(body, "id");
    const agent = optionalString(body, "agent");
    const title = optionalString(body, "title");
    const parentID = optionalString(body, "parentID");
    const dir = sessionDirectory(optionalRecord(body, "location")?.directory ?? directory);
    const metadata = optionalRecord(body, "metadata");
    const model = modelRefFromBody(body.model);
    if (body.model !== undefined && model === undefined)
      throw new RequestBodyError(400, "model requires providerID and id or modelID");
    const info = await services.sessions.create(dir, title, parentID, {
      ...(id !== undefined ? { id } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
    json(res, 200, { data: v2Session(services, info) });
  }),
  route("GET", "/api/session/active", ({ services, res }) => {
    const data: Record<string, { type: "running" }> = {};
    for (const [id, status] of Object.entries(services.sessions.statuses())) {
      if (status.type !== "idle" && !services.sessions.monitors.owns(id)) data[id] = { type: "running" };
    }
    json(res, 200, { data });
  }),
  route(
    ["PUT", "DELETE"],
    "/api/experimental/session/:sessionId/instructions/entries/:key",
    async ({ services, method, req, res }, { sessionId, key }) => {
      if (services.sessions.get(sessionId) === undefined) {
        json(res, 404, errorBody("NotFoundError", `session not found: ${sessionId}`));
        return;
      }
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
        json(res, 400, errorBody("InvalidRequestError", "instruction entry key is invalid"));
        return;
      }
      if (method === "PUT") {
        const body = await services.body(req);
        if (!("value" in body)) {
          json(res, 400, errorBody("InvalidRequestError", "instruction entry requires a JSON value"));
          return;
        }
        if (Buffer.byteLength(JSON.stringify(body.value), "utf8") > 256 * 1024) {
          json(res, 413, errorBody("InstructionEntryValueTooLargeError", "instruction entry exceeds 256 KiB"));
          return;
        }
        services.sessions.putInstruction(sessionId, key, body.value);
      } else {
        services.sessions.removeInstruction(sessionId, key);
      }
      res.writeHead(204).end();
    },
  ),
];

export const sessionRoutes = [
  ...["generate", "background"].map((action) =>
    sessionRoute("POST", `/${action}`, () => {
      throw new HttpError(400, "UnsupportedError", `Session ${action} is not available with OmO`);
    }),
  ),
  sessionRoute("POST", "/move", async ({ services, managed, req, res }) => {
    const body = await services.body(req);
    const directory = optionalString(body, "directory");
    if (!directory) throw new RequestBodyError(400, "directory is required");
    readDelivery(body);
    await services.sessions.move(managed, directory);
    res.writeHead(204).end();
  }),
  sessionRoute("GET", "/todo", ({ services, sessionId, res }) => {
    json(res, 200, { data: services.sessions.todos(sessionId) });
  }),
  sessionRoute("GET", "", ({ services, managed, res }) => {
    json(res, 200, { data: v2Session(services, managed.info) });
  }),
  sessionRoute("POST", "/view", async ({ services, req, res, sessionId }) => {
    const body = await services.body(req);
    if (typeof body.idle !== "number" || !Number.isFinite(body.idle)) {
      json(res, 400, errorBody("InvalidRequestError", "idle must be a finite epoch-millisecond number"));
      return;
    }
    services.sessions.view(sessionId, body.idle);
    res.writeHead(204).end();
  }),
  sessionRoute("PATCH", "", async ({ services, req, res, sessionId, managed }) => {
    const body = await services.body(req);
    await services.sessions.update(sessionId, {
      title: optionalString(body, "title"),
      archived: archiveTimestamp(body, managed.info.time.archived),
      metadata: optionalRecord(body, "metadata"),
    });
    res.writeHead(204).end();
  }),
  sessionRoute("DELETE", "", async ({ services, res, sessionId }) => {
    await services.sessions.remove(sessionId);
    res.writeHead(204).end();
  }),
  sessionRoute("POST", "/fork", async ({ services, req, res, sessionId }) => {
    const body = await services.body(req);
    const target = "before" in body ? body.before : body.messageID;
    await withHttpPolicy("session-tree", async () => {
      if (target !== undefined && (typeof target !== "string" || target === ""))
        throw new Error("before must be a nonempty message id");
      const info = await services.sessions.fork(sessionId, target);
      json(res, 200, { data: v2Session(services, info) });
    });
  }),
  sessionRoute("POST", "/revert", stageRevert),
  sessionRoute("POST", "/revert/stage", stageRevert),
  sessionRoute("POST", "/revert/commit", async ({ services, req, res, sessionId }) => {
    await services.body(req);
    await withHttpPolicy("session-tree", () => services.sessions.commitRevert(sessionId));
    res.writeHead(204).end();
  }),
  sessionRoute("DELETE", "/revert", async ({ services, res, sessionId }) => {
    await withHttpPolicy("session-tree", () => services.sessions.unrevert(sessionId));
    res.writeHead(204).end();
  }),
  sessionRoute("POST", "/agent", async ({ services, req, res, sessionId }) => {
    const body = await services.body(req);
    if (typeof body.agent !== "string") {
      json(res, 400, errorBody("InvalidRequestError", "agent must be a string"));
      return;
    }
    await services.sessions.update(sessionId, { agent: body.agent });
    res.writeHead(204).end();
  }),
  sessionRoute("POST", "/model", async ({ services, req, res, sessionId }) => {
    // The UI awaits this before every prompt (applySendSelection →
    // switchModel), so it is the only route from the bottom-right picker
    // to pi. Dropping the body used to leave the UI showing a model pi
    // never ran. 204 empty is the contract; 400/404 are the statuses the
    // client declares, and a loud failure beats a silent drift.
    const body = await services.body(req);
    const ref = modelRefFromBody(body.model, body.variant);
    if (ref === undefined) {
      json(res, 400, errorBody("BadRequestError", "model is required: {providerID, modelID}"));
      return;
    }
    const resolved = await withHttpPolicy(
      { modelSelection: `session ${sessionId} → ${ref.providerID}/${ref.modelID}` },
      () => services.sessions.setModel(sessionId, ref),
    );
    if (resolved.modelID !== ref.modelID || resolved.providerID !== ref.providerID) {
      // pi resolved the request to a different concrete model (alias or
      // provider-reported id). Not an error, but the reason the UI ends
      // up showing something other than what was picked.
      debugLog(
        `[model] session ${sessionId}: pi resolved ${ref.providerID}/${ref.modelID} -> ${resolved.providerID}/${resolved.modelID}`,
      );
    }
    res.writeHead(204).end();
  }),
  sessionRoute("GET", "/diff", async ({ services, url, res, sessionId }) => {
    json(res, 200, {
      data: await services.sessions.diff(sessionId, {
        from: url.searchParams.get("from") ?? undefined,
        to: url.searchParams.get("to") ?? undefined,
        context: numberParam(url.searchParams.get("context")),
      }),
    });
  }),
  sessionRoute("GET", "/context", ({ method, path, res }) => {
    json(res, 501, errorBody("NotImplemented", `${method} ${path} is not implemented by this connector`));
  }),
];
