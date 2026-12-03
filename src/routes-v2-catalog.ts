import { tmpdir } from "node:os";
import { getAgentName } from "./agent-name.js";
import { HttpError, errorBody, json } from "./http.js";
import { mcpRouteV2 } from "./mcp.js";
import { route, type RouteContext } from "./route-context.js";
import { agentDescriptors, OPENCODE_COMPAT_VERSION, type RouteServices } from "./route-services.js";
import { defaultV2Model, flattenModels } from "./v2.js";
import { OPENCODE_API_VERSION } from "./version.js";

async function v2Agents(services: RouteServices): Promise<
  Array<{
    id: string;
    name: string;
    description: string;
    mode: string;
    hidden: boolean;
    options: Record<string, unknown>;
    model?: { id: string; providerID: string; variant?: string };
  }>
> {
  return (await agentDescriptors(services)).map(({ model, variant, ...agent }) => ({
    id: agent.name,
    ...agent,
    // v2 nests the effort in the agent's ModelRef; OpenChamber 2.x preselects only `model.id` + `model.variant`.
    ...(model !== undefined
      ? { model: { id: model.modelID, providerID: model.providerID, ...(variant !== undefined ? { variant } : {}) } }
      : {}),
    request: { settings: {}, headers: {}, body: {} },
    permissions: agent.permission.map((rule) => ({
      action: rule.permission,
      resource: rule.pattern,
      effect: rule.action,
    })),
    system: agent.prompt,
  }));
}

async function mcp({ services, method, path, directory, req, res }: RouteContext): Promise<undefined | false> {
  const result = await mcpRouteV2(services, method, path, directory, () => services.body(req));
  if (!result) return false;
  if (result.status === 204) res.writeHead(204).end();
  else json(res, result.status, result.body);
}

async function unsupportedCredential({ services, req }: RouteContext) {
  await services.body(req);
  throw new HttpError(400, "UnsupportedError", "Credential management is not available; configure providers in OmO");
}

function unsupportedIntegration() {
  throw new HttpError(400, "UnsupportedError", "Integration connections are not available; configure providers in OmO");
}

function unsupportedMcp() {
  throw new HttpError(400, "UnsupportedError", "MCP is not available with OmO");
}

// OpenCode 2.4 lists its builtin plugins once a location has activated, and OpenChamber 2.8 reads an empty list as
// "still activating": it polls every 25 ms for 5 s and keeps an empty model catalog (location-plugins.ts
// `waitForLocationPlugins`, `plugins.length > 0`; OpenChamber 2.8.1). antechamber's catalog is ready at once, so it
// lists itself as the one active builtin. The Plugins settings page only matches configured package and local
// plugins (pluginLoadState.ts), so this entry shows nowhere.
async function plugins({ method, services, req, res, withLocation }: RouteContext) {
  if (method === "POST") await services.body(req);
  json(
    res,
    200,
    withLocation([{ id: "antechamber", source: { type: "builtin" }, features: {}, state: { status: "active" } }]),
  );
}

export const catalogRoutes = [
  route("GET", "/api/info", ({ res, services }) => {
    json(res, 200, {
      version: OPENCODE_COMPAT_VERSION ?? OPENCODE_API_VERSION,
      pid: process.pid,
      urls: [services.url],
      paths: { tmp: tmpdir() },
    });
  }),
  route("GET", "/api/location", ({ res, directory }) => {
    json(res, 200, { directory, project: { id: directory, directory, canonical: directory } });
  }),
  route("GET", "/api/config", ({ res }) => {
    // OpenCode 2.x returns a bare ConfigEntry[]; OpenChamber folds each document's `info` into one config.
    json(res, 200, [{ type: "document", path: "antechamber", info: { default_agent: getAgentName() } }]);
  }),
  route("GET", "/api/provider", async ({ res, services, directory, withLocation }) => {
    const cat = await services.catalog(directory, true);
    json(res, 200, withLocation(cat.providers.map((p) => ({ ...p, activation: "enabled" }))));
  }),
  route("GET", "/api/model", async ({ res, services, directory, url, withLocation }) => {
    const cat = await services.catalog(directory, true);
    const requested = url.searchParams.getAll("types");
    const types = requested.length === 0 ? ["chat"] : requested;
    json(
      res,
      200,
      withLocation(
        flattenModels(cat).filter((model) =>
          types.some((type) => model.capabilities.output.includes(type === "chat" ? "text" : type)),
        ),
      ),
    );
  }),
  route("GET", "/api/model/default", async ({ res, services, directory, withLocation }) => {
    const cat = await services.catalog(directory);
    json(res, 200, withLocation(defaultV2Model(cat) ?? null));
  }),
  route("GET", "/api/agent", async ({ res, services, withLocation }) => {
    json(res, 200, withLocation(await v2Agents(services)));
  }),
  route("GET", "/api/agent/:agentId", async ({ res, services, withLocation }, { agentId }) => {
    const agent = (await v2Agents(services)).find((a) => a.id === agentId);
    if (!agent) json(res, 404, errorBody("NotFoundError", `agent not found: ${agentId}`));
    else json(res, 200, withLocation(agent));
  }),
  route("GET", "/api/command", async ({ res, services, directory, withLocation }) => {
    json(
      res,
      200,
      withLocation(
        (await services.commands(directory)).map((command) => ({
          ...command,
          source: "command",
          hints: [],
          subtask: false,
        })),
      ),
    );
  }),
  route("GET", "/api/skill", ({ res, withLocation }) => {
    json(res, 200, withLocation([]));
  }),
  route("GET", "/api/debug/location", ({ res }) => {
    json(res, 200, []);
  }),
  route("DELETE", "/api/debug/location", ({ res }) => {
    // OpenChamber evicts a location after git worktree changes so OpenCode re-reads it. antechamber
    // keeps no per-location instance (project and VCS reads are fresh per request): nothing to evict.
    res.writeHead(204).end();
  }),
  route("GET", "/api/credential", ({ res, withLocation }) => {
    json(res, 200, withLocation([]));
  }),
  route("POST", "/api/credential", unsupportedCredential),
  route("PATCH", "/api/credential/?", unsupportedCredential),
  route("POST", "/api/credential/?/activate", unsupportedCredential),
  route("DELETE", "/api/credential/?", ({ res }) => {
    res.writeHead(204).end();
  }),
  route("GET", "/api/mcp", mcp),
  route("GET", "/api/integration", mcp),
  route("*", "/api/integration/*", mcp),
  route("GET", "/api/integration/:id", ({ res }, { id }) => {
    json(res, 404, errorBody("NotFoundError", `integration not found: ${id}`));
  }),
  ...["key", "external", "oauth", "command"].map((kind) =>
    route("POST", `/api/integration/?/connect/${kind}`, unsupportedIntegration),
  ),
  ...["oauth", "command"].map((kind) =>
    route(["GET", "DELETE"], `/api/integration/?/connect/${kind}/?`, unsupportedIntegration),
  ),
  route("POST", "/api/integration/?/connect/oauth/?/complete", unsupportedIntegration),
  route("GET", "/api/plugin", plugins),
  route("POST", "/api/plugin/check", plugins),
  route("POST", "/api/plugin/update", ({ res }) => {
    json(res, 400, errorBody("UnsupportedError", "Plugin updates are not available with OmO"));
  }),
  route("GET", "/api/websearch/provider", ({ res, withLocation }) => {
    json(res, 200, withLocation([]));
  }),
  route("GET", "/api/experimental/session/stats", ({ res }) => {
    json(res, 400, errorBody("UnsupportedError", "Session statistics are not available with OmO"));
  }),
  route("GET", "/api/experimental/usage/limits", ({ res, withLocation }) => {
    json(res, 200, withLocation(null));
  }),
  ...["/api/mcp", "/api/mcp/*", "/api/experimental/mcp/*"].map((pattern) => route("*", pattern, unsupportedMcp)),
];
