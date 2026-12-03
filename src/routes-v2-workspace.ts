import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { isRecord } from "./guards.js";
import { errorBody, HttpError, json, withHttpPolicy } from "./http.js";
import { findFiles } from "./misc-routes.js";
import { route, type RouteContext } from "./route-context.js";
import { numberParam, type RouteServices } from "./route-services.js";
import { vcsRead } from "./vcs.js";

const execFileAsync = promisify(execFile);

async function initializeGit(directory: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: directory, timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/** v2 `/api/project` list: the adapter has no project registry, so expose the
 * directories it knows about (the default plus every restorable session). */
function v2Projects(services: RouteServices): Array<Record<string, unknown>> {
  const dirs = new Set<string>([services.defaultDirectory]);
  for (const s of services.sessions.listAll()) dirs.add(s.directory);
  const now = Date.now();
  return [...dirs].map((dir) => ({
    id: dir,
    canonical: dir,
    time: { created: now, updated: now, active: now },
    sandboxes: [],
    vcs: "git",
  }));
}

function requireShell({ services }: RouteContext, id: string) {
  const info = services.sessions.shells.get(id);
  if (info === undefined) throw new HttpError(404, "NotFoundError", `Shell not found: ${id}`);
  return info;
}

function generationModel(model: unknown) {
  if (model === undefined) return undefined;
  if (!isRecord(model) || typeof model.providerID !== "string" || typeof model.id !== "string")
    throw new HttpError(400, "InvalidRequestError", "model must include providerID and id");
  return { providerID: model.providerID, id: model.id };
}

export const workspaceRoutes = [
  route("POST", "/api/experimental/generate", ({ res }) => {
    json(res, 503, {
      _tag: "ServiceUnavailableError",
      message: "No generation model is available through antechamber/OmO",
      service: "opencode",
    });
  }),
  route("POST", "/api/experimental/generate/text", async ({ services, req, res }) => {
    const body = await services.body(req);
    if (typeof body.prompt !== "string" || body.prompt.trim() === "")
      throw new HttpError(400, "InvalidRequestError", "prompt must be a nonempty string");
    const selected = generationModel(body.model);
    const cancellation = new AbortController();
    const disconnected = () => cancellation.abort(new Error("Text generation caller disconnected"));
    res.once("close", disconnected);
    if (res.destroyed) disconnected();
    try {
      json(res, 200, {
        data: {
          text: await services.textGeneration.generate(
            services.defaultDirectory,
            body.prompt,
            selected,
            cancellation.signal,
          ),
        },
      });
    } catch (error) {
      if (res.destroyed) return;
      json(res, 503, {
        _tag: "ServiceUnavailableError",
        message: error instanceof Error ? error.message : "Text generation is unavailable",
        service: "opencode",
      });
    } finally {
      res.off("close", disconnected);
    }
  }),
  route("GET", "/api/shell", ({ res, services, directory, withLocation }) => {
    json(res, 200, withLocation(services.sessions.shells.list(directory)));
  }),
  route("GET", "/api/shell/:id", (ctx, { id }) => {
    json(ctx.res, 200, ctx.withLocation(requireShell(ctx, id)));
  }),
  route("GET", "/api/shell/:id/output", async (ctx, { id }) => {
    requireShell(ctx, id);
    const cursor = numberParam(ctx.url.searchParams.get("cursor"));
    const limit = numberParam(ctx.url.searchParams.get("limit"));
    const data = await withHttpPolicy("shell", () => ctx.services.sessions.shells.output(id, cursor, limit));
    json(ctx.res, 200, ctx.withLocation(data));
  }),
  route("DELETE", "/api/shell/:id", async (ctx, { id }) => {
    requireShell(ctx, id);
    await withHttpPolicy("shell", () => ctx.services.sessions.shells.stop(id));
    ctx.res.writeHead(204).end();
  }),
  route(["POST", "DELETE"], "/api/experimental/fs/watch", async ({ services, req, res, method, directory }) => {
    const { path } = await services.body(req);
    if (typeof path !== "string") throw new HttpError(400, "InvalidRequestError", "path must be a string");
    const file = await services.fileWatches.file(directory, path, method === "POST");
    if (method === "POST") services.fileWatches.watch(directory, file, resolve(directory, path));
    else services.fileWatches.unwatch(directory, file);
    res.writeHead(204).end();
  }),
  route("GET", "/api/fs/find", async ({ url, res, directory, withLocation }) => {
    const files = await findFiles(url, directory);
    json(res, 200, withLocation(files.map((path) => ({ path, type: path.endsWith("/") ? "directory" : "file" }))));
  }),
  route("GET", "/api/project", ({ res, services }) => {
    json(res, 200, v2Projects(services));
  }),
  route("PATCH", "/api/project/?", async ({ services, res, req }) => {
    await services.body(req);
    json(res, 400, errorBody("UnsupportedError", "Project updates are not available with OmO"));
  }),
  route("POST", "/api/vcs/init", async ({ res, directory }) => {
    if (!(await initializeGit(directory))) {
      json(res, 400, errorBody("BadRequestError", "Git initialization failed"));
      return;
    }
    res.writeHead(204).end();
  }),
  route("GET", "/api/vcs", async ({ res, services, directory, withLocation }) => {
    const current = await services.vcsBranch(directory);
    json(res, 200, withLocation({ provider: "git", branch: current === undefined ? {} : { current } }));
  }),
  ...["base", "status", "branch", "diff"].map((resource) =>
    route("GET", `/api/vcs/${resource}`, async ({ res, directory, url, withLocation }) => {
      json(res, 200, withLocation(await vcsRead(directory, resource, url)));
    }),
  ),
];
